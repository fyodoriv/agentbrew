/**
 * Decide which project-memory rows are old versions. Deleting a row removes it
 * from the owner's memory, so every doubt keeps the row.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { MemoryMcpClient } from "./mcp-client.js";

/** The section starts the service's Markdown chunker splits at. */
const SECTION_START = /^(#{1,6}\s+|Chapter\s+\d+|Section\s+\d+|Part\s+\d+|\d+\.\s+)/gim;

export const FORGET_MISSING_WARNING = "The next sync can delete text that was also in the missing folder.";

export const FORGET_ALL_MISSING_COMMAND = "agentbrew memory sync-projects --forget-all-missing";

export const FORGET_OTHER_ROOTS_WARNING =
  "Moved projects of those roots lose protection: the next sync of such a root can delete text they relied on.";

export function forgetMissingCommand(projectFolder: string): string {
  return `agentbrew memory sync-projects --forget-missing='${projectFolder.replaceAll("'", `'\\''`)}'`;
}

/** The doctor's one line while missing folders pause cleanup. */
export function pausedCleanupLine(count: number): string {
  return `cleanup paused, missing project folders: ${count}. Restore them, or if gone for good run ${FORGET_ALL_MISSING_COMMAND} (add --dry-run to list them; ${FORGET_MISSING_WARNING})`;
}

const SHOWN_MISSING_FOLDERS = 3;

/** What `--check`, a quiet run and the doctor say while missing folders pause cleanup. */
export function missingFoldersAdvice(projectFolders: string[]): string {
  const commands = projectFolders.slice(0, SHOWN_MISSING_FOLDERS).map(forgetMissingCommand).join(" ; ");
  const hidden = projectFolders.length - SHOWN_MISSING_FOLDERS;
  const rest = hidden > 0 ? ` ; and ${hidden} more` : "";
  return `missing project folders: ${projectFolders.length}, cleanup is paused. Restore them, or if gone for good run ${commands}${rest}, or all at once ${FORGET_ALL_MISSING_COMMAND} (add --dry-run to list them; ${FORGET_MISSING_WARNING})`;
}

export interface FileRow {
  id: string;
  content: string;
  source: string;
}

export interface StoreRows {
  /** Rows that provably belong to one of the asked files. */
  byFile: Map<string, FileRow[]>;
  /** Rows with a direct, absolute source path whose file has been removed. */
  removed: Map<string, FileRow[]>;
  /** Rows that could belong to one of them but do not record a full path. */
  notSure: number;
}

/** Chunking changes white space only; every other character can change a fact. */
function normalize(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function sections(text: string): string[] {
  const starts = [0, ...[...text.matchAll(SECTION_START)].map((match) => match.index)];
  return starts.map((start, index) => text.slice(start, starts[index + 1]).trim());
}

function directoryAliases(directory: string): Set<string> {
  const resolved = resolve(directory);
  const aliases = new Set([resolved]);
  try {
    aliases.add(realpathSync(resolved));
  } catch {
    // The lexical path is the only available alias.
  }
  return aliases;
}

export function isMissingSource(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** A missing file is evidence only while its parent directory is available. */
export function isRemovedSource(path: string): boolean {
  try {
    return statSync(dirname(path)).isDirectory() && isMissingSource(path);
  } catch {
    return false;
  }
}

function directMarkdownName(source: string, aliases: Set<string>): string | undefined {
  const name = basename(source);
  const parent = dirname(source);
  if (aliases.has(parent) && source === join(parent, name) && name.endsWith(".md")) return name;
  return undefined;
}

export async function listStoreRows(
  client: MemoryMcpClient,
  directory: string,
  requiredTags: string[],
  filenames: string[],
  directoryMissing = false,
): Promise<StoreRows> {
  const aliases = directoryAliases(directory);
  const found: StoreRows = { byFile: new Map(filenames.map((name) => [name, []])), removed: new Map(), notSure: 0 };
  for (const row of await client.tagMatch(requiredTags, true)) {
    // Check the tags here too: a wrong list filter must not widen a delete.
    if (!requiredTags.every((tag) => row.tags.includes(tag))) continue;
    const source = row.metadata?.source;
    if (directoryMissing || typeof source !== "string" || !isAbsolute(source)) {
      found.notSure += 1;
      continue;
    }
    const name = directMarkdownName(source, aliases);
    if (!name) continue;

    const fileRow = { id: row.id, content: row.content, source };
    const current = found.byFile.get(name);
    if (current) {
      current.push(fileRow);
    } else if (isMissingSource(source)) {
      const removed = found.removed.get(name) ?? [];
      removed.push(fileRow);
      found.removed.set(name, removed);
    }
  }
  return found;
}

export function readMemoryFile(directory: string, name: string): string | undefined {
  try {
    return readFileSync(join(directory, name), "utf-8");
  } catch {
    return undefined;
  }
}

function isCovered(section: string, contents: string[]): boolean {
  const spans: Array<[number, number]> = [];
  for (const content of contents) {
    for (let at = section.indexOf(content); at !== -1; at = section.indexOf(content, at + 1)) {
      spans.push([at, at + content.length]);
    }
  }
  let end = 0;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    // Two chunks can meet at white space that neither of them keeps.
    if (from > end && section.slice(end, from).trim() !== "") return false;
    end = Math.max(end, to);
  }
  return section.slice(end).trim() === "";
}

/** The service ignores case and outer whitespace when comparing entire pieces. */
export function memoryPieceKey(text: string): string {
  return text.trim().toLowerCase();
}

/** Only current pieces and newly stored rows can replace this file's previous rows.
 * Another file's copy stays protected by isRowStillUsed at deletion time.
 */
export function safeOldRows(
  pieces: Set<string>,
  before: FileRow[],
  after: FileRow[],
  shared: FileRow[],
  copies: { refused: Set<string>; verified: Set<string> },
): FileRow[] | undefined {
  if (!pieces.size) return before.length || after.length ? undefined : [];
  const stale = before.filter((row) => !pieces.has(memoryPieceKey(row.content)));
  const staleIds = new Set(stale.map((row) => row.id));
  const remaining = [...after, ...shared].filter((row) => !staleIds.has(row.id));
  const keys = new Set(remaining.map((row) => memoryPieceKey(row.content)));
  for (const piece of pieces) {
    if (keys.has(piece)) continue;
    if (copies.refused.has(piece)) {
      if (!copies.verified.has(piece)) return undefined;
      continue;
    }
    // Older services can split the submitted text into smaller sections.
    if (!isCovered(normalize(piece), [...keys].map(normalize).filter(Boolean))) return undefined;
  }
  return stale;
}

/** True when the row's text is still in one of these texts, so deleting it would lose that copy. */
export function isRowStillUsed(row: FileRow, texts: string[]): boolean {
  const content = normalize(memoryPieceKey(row.content));
  return texts.some((text) => normalize(memoryPieceKey(text)).includes(content));
}

/** Dry-run estimate, made before the new text is saved: rows that are not a whole current section. */
export function likelyOldRows(text: string, before: FileRow[]): FileRow[] {
  if (!text.trim()) return [];
  const whole = new Set([text, ...sections(text)].map(memoryPieceKey));
  return before.filter((row) => !whole.has(memoryPieceKey(row.content)));
}

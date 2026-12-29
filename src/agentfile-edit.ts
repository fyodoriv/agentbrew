/**
 * Change one section of an Agentfile and keep every other byte: a person wrote
 * that file, so their comments, quotes and anchors stay (#3108).
 */
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import yaml from "js-yaml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { readAgentfileMapping } from "./agentfile-readable.js";
import { withConfigLock } from "./core/codex-config-lock.js";
import { logSkipped } from "./core/logger.js";
import { matchesYaml } from "./core/yaml-text-edit.js";
import { expandHome } from "./utils.js";

/** One lock for all Agentfiles, so no lock file appears in a person's project. */
const LOCK_TARGET = "~/.config/agentbrew/agentfile";

const DUMP = { lineWidth: 120, quotingType: '"', forceQuotes: false } as const;

/** `next` is the whole new value of the section. `undefined` removes the section. */
export interface AgentfileChange {
  key: string;
  next: unknown;
}

/**
 * Run while no other command changes an Agentfile. The kernel frees the lock of
 * a process that died. Not re-entrant: never nest it. Where no kernel lock can
 * be taken, `update` runs as before.
 */
export function withAgentfileLock<T>(update: () => T): T {
  let entered = false;
  try {
    return withConfigLock(
      expandHome(LOCK_TARGET),
      () => {
        entered = true;
        return update();
      },
      "the Agentfile",
      5000,
    );
  } catch (e) {
    if (entered || (e as Error).cause === "busy") throw e;
    logSkipped("agentfile-edit/lock", e);
    return update();
  }
}

/**
 * Lock, find the file, read it, and write what `change` returns. True when the
 * file was written. `locate` runs under the lock, so it can create the file.
 */
export function editAgentfile(
  locate: () => string | undefined,
  change: (raw: Record<string, unknown>) => AgentfileChange | undefined,
): boolean {
  return withAgentfileLock(() => {
    const path = locate();
    if (!path) return false;
    const raw = readAgentfileMapping(path);
    const wanted = change(raw);
    if (!wanted) return false;
    writeFileAtomicSync(path, changedText(path, raw, wanted), "utf-8");
    return true;
  });
}

/** The new file text. A layout that a line edit cannot follow is written anew, with a warning. */
function changedText(path: string, raw: Record<string, unknown>, { key, next }: AgentfileChange): string {
  const expected = { ...raw, [key]: next };
  if (next === undefined) delete expected[key];
  try {
    const text = editSection(String(readFileSync(path, "utf-8") ?? ""), key, raw[key], next);
    if (text !== undefined && matchesYaml(text, expected)) return text;
  } catch (e) {
    // The message of a parse error quotes lines of the file, which can hold env values.
    logSkipped("agentfile-edit/lines", (e as Error).name);
  }
  console.warn(`  Agentfile: the layout of \`${key}\` needs a rewrite of ${path}, so its comments are gone.`);
  return yaml.dump(expected, DUMP);
}

/** Lines of one block entry: `[start, end)`, without the comments and blank lines after it. */
type Span = [number, number];

interface Block {
  lines: string[];
  eol: string;
  keyAt: number;
  indent: string;
  entries: Span[];
}

function editSection(text: string, key: string, previous: unknown, next: unknown): string | undefined {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/(?<=\n)/);
  const keyLine = new RegExp(`^(["']?)${key}\\1[ \\t]*:(?=\\s|$)`);
  const keyAt = lines.findIndex((line) => keyLine.test(line));
  if (keyAt === -1) {
    if (next === undefined) return undefined;
    const gap = text === "" || text.endsWith("\n") ? "" : eol;
    return text + gap + yaml.dump({ [key]: next }, DUMP).replaceAll("\n", eol);
  }
  const head = keyLine.exec(lines[keyAt])?.[0] ?? "";
  const value = lines[keyAt].slice(head.length).replace(/^[ \t]*(?:[&!]\S*[ \t]*)*/, "");
  if (value.startsWith("[")) {
    const offset = lines.slice(0, keyAt).join("").length;
    return editFlow(text, offset + lines[keyAt].indexOf("[", head.length), previous, next, eol);
  }
  if (/^(?:~|null|Null|NULL)(?=\s|$)/.test(value)) lines[keyAt] = lines[keyAt].replace(/[ \t]*(?:~|null)/i, "");
  else if (!/^(?:#|\r?\n|$)/.test(value)) return undefined;
  return editBlock(readBlock(lines, keyAt, eol, Array.isArray(next ?? previous)), previous, next);
}

function readBlock(lines: string[], keyAt: number, eol: string, isList: boolean): Block {
  const after = lines.findIndex((line, i) => i > keyAt && /^(?![ \t#\r\n]|-(?:\s|$))./.test(line));
  const end = after === -1 ? lines.length : after;
  const marker = isList ? /^([ \t]*)-(?=\s|$)/ : /^([ \t]+)[^\s#]/;
  let indent: string | undefined;
  const starts: number[] = [];
  for (let i = keyAt + 1; i < end; i++) {
    const found = marker.exec(lines[i])?.[1];
    if (found === undefined) continue;
    indent ??= found;
    if (found === indent) starts.push(i);
  }
  const entries = starts.map((start, n): Span => {
    let stop = starts[n + 1] ?? end;
    while (stop > start + 1 && /^\s*(?:#.*)?$/.test(lines[stop - 1].trimEnd())) stop--;
    return [start, stop];
  });
  return { lines, eol, keyAt, indent: indent ?? "  ", entries };
}

/** The YAML lines of `value` at the indent of the section. */
function render({ indent, eol }: Block, value: unknown): string {
  return yaml
    .dump(value, DUMP)
    .trimEnd()
    .split("\n")
    .map((line) => `${indent}${line}${eol}`)
    .join("");
}

function insertAfterEntries(block: Block, added: string): void {
  const at = (block.entries.at(-1)?.[1] ?? block.keyAt + 1) - 1;
  if (!block.lines[at].endsWith("\n")) block.lines[at] += block.eol;
  block.lines[at] += added;
}

function editBlock(block: Block, previous: unknown, next: unknown): string | undefined {
  const { lines, entries, keyAt } = block;
  if (next === undefined) {
    for (const [start, stop] of entries) lines.fill("", start, stop);
    lines[keyAt] = "";
    return lines.join("");
  }
  if (!Array.isArray(next)) return addKeys(block, previous, next);
  return editList(block, Array.isArray(previous) ? previous : [], next);
}

/** Append, replace or remove the entries of a block list. */
function editList(block: Block, old: unknown[], next: unknown[]): string | undefined {
  const { lines, entries } = block;
  if (entries.length !== old.length) return undefined;
  if (next.length > old.length) {
    insertAfterEntries(block, render(block, next.slice(old.length)));
    return lines.join("");
  }
  let kept = 0;
  for (const [i, [start, stop]] of entries.entries()) {
    if (kept < next.length && isDeepStrictEqual(old[i], next[kept])) {
      kept++;
    } else if (next.length === old.length) {
      lines.fill("", start + 1, stop);
      lines[start] = render(block, [next[kept++]]);
    } else {
      lines.fill("", start, stop);
    }
  }
  return lines.join("");
}

/** A mapping section takes new keys at its end. */
function addKeys(block: Block, previous: unknown, next: unknown): string | undefined {
  const old = Object.keys((previous ?? {}) as object);
  const added = Object.entries(next as object).filter(([name]) => !old.includes(name));
  if (added.length === 0) return undefined;
  insertAfterEntries(block, render(block, Object.fromEntries(added)));
  return block.lines.join("");
}

/** The `]` that closes the list at `open`, and the last character before it that is not a comment. */
function flowEnd(text: string, open: number): { close: number; last: number } | undefined {
  // A quoted string or a comment is one token, so a bracket in it does not count.
  const token = /"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|(?<=\s)#[^\n]*|[[\]{}]|\S/g;
  token.lastIndex = open;
  let depth = 0;
  let last = open;
  for (let found = token.exec(text); found; found = token.exec(text)) {
    const [part] = found;
    if (part.startsWith("#")) continue;
    if (part === "[" || part === "{") depth++;
    else if (part === "]" || part === "}") depth--;
    if (depth === 0) return { close: found.index, last };
    last = found.index + part.length - 1;
  }
  return undefined;
}

function flowList(value: unknown[]): string {
  return yaml.dump(value, { ...DUMP, flowLevel: 0, lineWidth: -1 }).trimEnd();
}

/** A list written as `[a, b]`. */
function editFlow(text: string, open: number, previous: unknown, next: unknown, eol: string): string | undefined {
  const found = flowEnd(text, open);
  if (!found || !Array.isArray(previous)) return undefined;
  const { close, last } = found;
  const lineStart = text.lastIndexOf("\n", open) + 1;
  const lineEnd = text.indexOf("\n", close) + 1 || text.length;
  if (next === undefined) return text.slice(0, lineStart) + text.slice(lineEnd);
  if (!Array.isArray(next)) return undefined;
  const inner = text.slice(open + 1, close);
  if (previous.length === 0 && /^[ \t]*$/.test(inner)) {
    // An empty list has no layout to keep: the entries go below, one per line.
    const before = text.slice(0, open).trimEnd();
    const rest = text.slice(close + 1, lineEnd).trimEnd();
    const block: Block = { lines: [], eol, keyAt: 0, indent: "  ", entries: [] };
    return before + rest + eol + render(block, next) + text.slice(lineEnd);
  }
  if (next.length > previous.length) {
    const added = flowList(next.slice(previous.length)).slice(1, -1);
    const comma = text[last] === "," || last === open ? "" : ",";
    return `${text.slice(0, last + 1)}${comma} ${added}${text.slice(last + 1)}`;
  }
  if (inner.includes("#")) return undefined;
  return text.slice(0, open) + flowList(next) + text.slice(close + 1);
}

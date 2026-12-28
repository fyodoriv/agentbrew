import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import yaml from "js-yaml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { findExecutable } from "../core/agent-runtime.js";
import { errorMessage } from "../core/errors.js";
import { type Logger, logSkipped } from "../core/logger.js";
import { CANONICAL_INSTRUCTIONS_PATH } from "../paths.js";
import { offSkillKeys } from "../skills-off.js";
import { loadState } from "../state.js";
import { type AgentBrewState, VENDOR_NEUTRAL_SKILLS_DIR } from "../types.js";
import { expandHome } from "../utils.js";

/** Aider has no global rules file. It loads read-only context from the
 *  `read:` list in `~/.aider.conf.yml`, so sync points that list at the
 *  deployed AGENTS.md and at the skills the Agentfile's `aiderReadSkills:`
 *  names. It only adds entries: it never rewrites or removes the owner's
 *  lines. https://aider.chat/docs/config/aider_conf.html */
export const AIDER_CONFIG_PATH = "~/.aider.conf.yml";

export type AiderReadStatus = "absent" | "no-rules" | "listed" | "created" | "added" | "manual";

export interface AiderReadOptions {
  configPath: string;
  rulesPath: string;
  /** Chosen skill files to list after the rules file. A missing file is skipped and reported. */
  skillPaths?: string[];
  aiderOnPath: boolean;
  dryRun: boolean;
}

export interface AiderReadResult {
  status: AiderReadStatus;
  hint?: string;
  /** Entries this run added, or would add in a dry run. */
  added?: string[];
  /** Chosen skill files that do not exist yet. */
  missing?: string[];
}

type Entries = string[] | "no-key" | "unknown";

function readEntries(text: string): Entries {
  const doc = yaml.load(text);
  if (doc === undefined || doc === null) return "no-key";
  if (typeof doc !== "object" || Array.isArray(doc)) return "unknown";
  const read = (doc as Record<string, unknown>).read;
  if (read === undefined) return "no-key";
  if (typeof read === "string") return [read];
  if (Array.isArray(read) && read.every((entry) => typeof entry === "string")) return read;
  return "unknown";
}

function readBlock(paths: string[]): string {
  return yaml.dump({ read: paths }, { lineWidth: -1 });
}

/** True when `after` parses to `before` with only `read:` changed, and `read:` is exactly `expected`. */
function onlyReadChanged(before: string, after: string, expected: string[]): boolean {
  try {
    const old = yaml.load(before) ?? {};
    const next = yaml.load(after);
    if (typeof old !== "object" || typeof next !== "object" || next === null || Array.isArray(next)) return false;
    const { read: _oldRead, ...oldRest } = old as Record<string, unknown>;
    const { read, ...rest } = next as Record<string, unknown>;
    return isDeepStrictEqual(read, expected) && isDeepStrictEqual(rest, oldRest);
  } catch {
    return false;
  }
}

/**
 * Insert items after the last item of a top-level block list (`read:` on its
 * own line, then `- entry` lines). Returns undefined for any other shape, such
 * as a flow list or a scalar; the caller still checks the result parses.
 */
function insertIntoBlockList(text: string, additions: string[]): string | undefined {
  const lines = text.split("\n");
  const keyIndex = lines.findIndex((line) => /^read:[ \t]*(#.*)?$/.test(line));
  if (keyIndex < 0) return undefined;
  let indent: string | undefined;
  let last = -1;
  for (let i = keyIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[ \t]*(#.*)?$/.test(line)) continue;
    const item = /^([ \t]*)-( |$)/.exec(line);
    if (item && (indent === undefined || item[1] === indent)) {
      indent = item[1];
      last = i;
    } else if (indent !== undefined && line.startsWith(indent) && /^[ \t]/.test(line.slice(indent.length))) {
      last = i;
    } else {
      break;
    }
  }
  if (indent === undefined) return undefined;
  const itemLines = additions.map((entry) => `${indent}- ${yaml.dump(entry, { lineWidth: -1 }).trimEnd()}`);
  return [...lines.slice(0, last + 1), ...itemLines, ...lines.slice(last + 1)].join("\n");
}

function manualHint(configPath: string, paths: string[]): string {
  return `add ${paths.map((path) => `"  - ${path}"`).join(", ")} under read: in ${configPath}`;
}

/** Add the wanted entries to an existing config, or say why that is not safe. */
function updateExistingConfig(configPath: string, wanted: string[], dryRun: boolean): AiderReadResult {
  let text: string;
  let entries: Entries;
  try {
    text = readFileSync(configPath, "utf-8");
    entries = readEntries(text);
  } catch (error) {
    return { status: "manual", hint: `${manualHint(configPath, wanted)} (${errorMessage(error).split("\n")[0]})` };
  }
  if (entries === "unknown") return { status: "manual", hint: manualHint(configPath, wanted) };
  if (entries === "no-key") {
    // Append, not rewrite: keeps comments and follows a symlinked config.
    const separator = text === "" || text.endsWith("\n") ? "" : "\n";
    const addition = separator + readBlock(wanted);
    if (!onlyReadChanged(text, text + addition, wanted))
      return { status: "manual", hint: manualHint(configPath, wanted) };
    if (!dryRun) appendFileSync(configPath, addition);
    return { status: "added", added: wanted };
  }
  const listed = new Set(entries.map((entry) => expandHome(entry.trim())));
  const additions = wanted.filter((path) => !listed.has(path));
  if (additions.length === 0) return { status: "listed" };
  // Insert into the owner's block list; every other byte stays as it was.
  const next = insertIntoBlockList(text, additions);
  if (next === undefined || !onlyReadChanged(text, next, [...entries, ...additions])) {
    return { status: "manual", hint: manualHint(configPath, additions) };
  }
  // A new file moved into place: a stop part way leaves the old config whole.
  if (!dryRun) writeFileAtomicSync(configPath, next);
  return { status: "added", added: additions };
}

/** Make aider read the rules file and the chosen skills. Returns what it did, or a hint for the owner. */
export function ensureAiderReadsRules(options: AiderReadOptions): AiderReadResult {
  const { configPath, rulesPath, dryRun } = options;
  if (!existsSync(rulesPath)) return { status: "no-rules" };
  const chosen = [...new Set(options.skillPaths ?? [])].filter((path) => path !== rulesPath);
  const missing = chosen.filter((path) => !existsSync(path));
  const wanted = [rulesPath, ...chosen.filter((path) => existsSync(path))];
  let result: AiderReadResult;
  if (existsSync(configPath)) {
    result = updateExistingConfig(configPath, wanted, dryRun);
  } else if (!options.aiderOnPath) {
    return { status: "absent" };
  } else {
    if (!dryRun) writeFileSync(configPath, readBlock(wanted), { flag: "wx" });
    result = { status: "created", added: wanted };
  }
  return missing.length > 0 ? { ...result, missing } : result;
}

/** The SKILL.md files for the Agentfile's `aiderReadSkills:` names, in `~/.agents/skills`. */
export function aiderSkillPaths(names: readonly string[] | undefined): string[] {
  const root = expandHome(VENDOR_NEUTRAL_SKILLS_DIR);
  return (names ?? []).map((name) => join(root, name, "SKILL.md"));
}

function entryLabel(path: string, rulesPath: string): string {
  return path === rulesPath ? "AGENTS.md" : basename(dirname(path));
}

/** `read:` entries, as written, that point at a skill `skillsOff:` turns off.
 *  Sync only adds entries and cannot tell who wrote one, so it never removes them. */
function listedOffSkills(configPath: string, off: ReadonlySet<string>): { name: string; entry: string }[] {
  if (off.size === 0 || !existsSync(configPath)) return [];
  let entries: Entries;
  try {
    entries = readEntries(readFileSync(configPath, "utf-8"));
  } catch (error) {
    logSkipped("sync/aider-read/listedOffSkills", error);
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const root = expandHome(VENDOR_NEUTRAL_SKILLS_DIR);
  return entries.flatMap((entry) => {
    const path = expandHome(entry.trim());
    const name = basename(dirname(path)).toLowerCase();
    return dirname(dirname(path)) === root && off.has(name) ? [{ name, entry }] : [];
  });
}

/** `aiderReadSkills` without the ones `skillsOff:` turns off, each one named. */
function aiderSkillsOn(state: AgentBrewState | undefined, quiet: boolean, log: Logger): string[] {
  const off = offSkillKeys(state);
  const configPath = expandHome(AIDER_CONFIG_PATH);
  const listed = listedOffSkills(configPath, off);
  for (const { entry } of quiet ? [] : listed) {
    log.warn(
      `  ! aider: ${entry} is still under read: in ${configPath}; skillsOff does not remove it. Delete the line.`,
    );
  }
  const reported = new Set(listed.map(({ name }) => name));
  return (state?.aiderReadSkills ?? []).filter((name) => {
    if (!off.has(name.toLowerCase())) return true;
    if (!quiet && !reported.has(name.toLowerCase())) {
      log.warn(`  ! aider: skill ${name} is off (skillsOff); not added to read:`);
    }
    return false;
  });
}

/** Sync step: point aider at the deployed AGENTS.md and chosen skills when aider is installed or configured. */
export function syncAiderRead(options: { dryRun: boolean; quiet: boolean; log: Logger }): AiderReadStatus {
  const { dryRun, quiet, log } = options;
  const configPath = expandHome(AIDER_CONFIG_PATH);
  const rulesPath = expandHome(CANONICAL_INSTRUCTIONS_PATH);
  let result: AiderReadResult;
  try {
    result = ensureAiderReadsRules({
      configPath,
      rulesPath,
      skillPaths: aiderSkillPaths(aiderSkillsOn(loadState(), quiet, log)),
      aiderOnPath: findExecutable("aider", process.env.PATH ?? "") !== undefined,
      dryRun,
    });
  } catch (error) {
    result = { status: "manual", hint: `${configPath}: ${errorMessage(error)}` };
  }
  if (quiet) return result.status;
  if (result.status === "created" || result.status === "added") {
    const labels = (result.added ?? []).map((path) => entryLabel(path, rulesPath)).join(", ");
    log.log(`  ${log.green("✓")} aider: ${dryRun ? "would add" : "added"} ${labels} to read: in ${configPath}`);
  } else if (result.status === "manual") {
    log.warn(`  ! aider: cannot add read: entries safely; ${result.hint}`);
  }
  for (const path of result.missing ?? []) {
    log.warn(
      `  ! aider: skill ${entryLabel(path, rulesPath)} is not in ${dirname(dirname(path))}; install it, then sync`,
    );
  }
  return result.status;
}

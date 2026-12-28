// The step key rule of hooks/lib/perf-row.jq, for keys that are already saved:
// the one-time repair of the agent perf log and `metrics --share`. Both read
// the words from hooks/lib/step-words.json.

import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { logSkipped } from "../core/logger.js";
import { expandHome } from "../utils.js";

interface StepWords {
  silent: string[];
  interpreters: string[];
  packageManagers: string[];
  taskRunners: string[];
  scriptWords: string[];
  programs: string[];
  subcommands: Record<string, string[]>;
  afterRun: Record<string, string[]>;
}

const PREFIXES = new Set(["heavy-run", "compound", "until", "while", "for", "if", "elif"]);
const SCRIPT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}\.(sh|bash|mjs|cjs|js|ts|py|rb)$/;
const LONG_FLAG = /^--[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const MARKERS = new Set(["<arg>", "<path>", "<redacted>"]);

let cached: StepWords | undefined;

/** The shipped word list, or undefined when the package copy is missing. */
function stepWords(): StepWords | undefined {
  if (cached) return cached;
  for (const root of [join(import.meta.dirname, ".."), join(import.meta.dirname, "..", "..")]) {
    const path = join(root, "hooks", "lib", "step-words.json");
    if (!existsSync(path)) continue;
    cached = JSON.parse(readFileSync(path, "utf-8")) as StepWords;
    return cached;
  }
  return undefined;
}

const listed = (list: Record<string, string[]>, program: string, word: string): boolean =>
  Object.hasOwn(list, program) && list[program].includes(word);

const safeAnywhere = (word: string): boolean => MARKERS.has(word) || (word.length <= 32 && LONG_FLAG.test(word));

function isScriptName(words: StepWords, word: string): boolean {
  return word.split(/[:-]/).every((part) => words.scriptWords.includes(part));
}

function secondWord(words: StepWords, program: string, word: string): string {
  if (words.silent.includes(program)) return "<arg>";
  const known =
    safeAnywhere(word) ||
    listed(words.subcommands, program, word) ||
    (words.taskRunners.includes(program) && isScriptName(words, word)) ||
    (words.interpreters.includes(program) && SCRIPT_FILE.test(word)) ||
    (program === "sleep" && /^\d{1,5}[smhd]?$/.test(word)) ||
    ((program === "head" || program === "tail") && /^-\d{1,5}$/.test(word));
  return known ? word : "<arg>";
}

function thirdWord(words: StepWords, program: string, word: string): string {
  const known =
    safeAnywhere(word) ||
    listed(words.afterRun, program, word) ||
    (words.packageManagers.includes(program) && isScriptName(words, word));
  return known ? word : "<arg>";
}

/** Split a saved key into its prefixes ("heavy-run", "until", …) and the command words. */
/** Program names that are public tools. A shared snapshot names no other program. */
export function isPublicProgram(name: string): boolean {
  return stepWords()?.programs.includes(name) ?? false;
}

export function splitStepKey(key: string): { prefixes: string[]; command: string[] } {
  const command = key.split(/\s+/).filter(Boolean);
  const prefixes: string[] = [];
  // "heavy-run --status" is a command of its own, not a wrapper.
  while (command.length > 1 && PREFIXES.has(command[0]) && !command[1].startsWith("-")) {
    prefixes.push(command.shift() as string);
  }
  return { prefixes, command };
}

/** A saved Bash step key with every unknown word replaced by `<arg>`. */
export function safeStepKey(key: string): string {
  const words = stepWords();
  const { prefixes, command } = splitStepKey(key);
  const [program, second, third] = command;
  if (second === undefined) return [...prefixes, ...command].join(" ");
  if (!words) return [...prefixes, program, "<arg>"].join(" ");
  const kept = [program, secondWord(words, program, second)];
  if (kept[1] === "run" && third !== undefined) kept.push(thirdWord(words, program, third));
  return [...prefixes, ...kept].join(" ");
}

/** One log line with a safe key. Every other field stays; other lines come back unchanged. */
function repairLine(line: string): { line: string; changed: boolean } {
  try {
    const row = JSON.parse(line) as { tool?: unknown; key?: unknown };
    if (row.tool === "Bash" && typeof row.key === "string") {
      const key = safeStepKey(row.key);
      if (key !== row.key) return { line: JSON.stringify({ ...row, key }), changed: true };
    }
  } catch {
    // A half-written or broken line holds no readable key; keep it as it is.
  }
  return { line, changed: false };
}

function repairText(text: string): { text: string; changed: number } {
  let changed = 0;
  const lines = text.split("\n").map((line) => {
    const repaired = repairLine(line);
    if (repaired.changed) changed++;
    return repaired.line;
  });
  return { text: lines.join("\n"), changed };
}

function readFrom(fd: number, offset: number): Buffer {
  const buffer = Buffer.alloc(Math.max(0, fstatSync(fd).size - offset));
  return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, offset));
}

function repairFile(file: string): number {
  // The open descriptor keeps the old file readable after the rename, so a row
  // that the hook appends meanwhile moves to the new file instead of being lost.
  const fd = openSync(file, "r");
  try {
    const { atime, mtime } = statSync(file);
    const bytes = readFrom(fd, 0);
    let offset = bytes.lastIndexOf(0x0a) + 1;
    const first = repairText(bytes.subarray(0, offset).toString("utf-8"));
    if (first.changed === 0) return 0;
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, first.text, { mode: 0o600 });
    // The hook drops month files by age, so a repair must not make one younger.
    utimesSync(temp, atime, mtime);
    renameSync(temp, file);
    let changed = first.changed;
    for (let late = readFrom(fd, offset); late.length > 0; late = readFrom(fd, offset)) {
      offset += late.length;
      const repaired = repairText(late.toString("utf-8"));
      appendFileSync(file, repaired.text);
      changed += repaired.changed;
    }
    return changed;
  } finally {
    closeSync(fd);
  }
}

const STALE_LOCK_MS = 10 * 60_000;

/** True when this process now owns the lock. A lock left by a dead run is removed for the next try. */
function takeLock(lock: string): boolean {
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true });
    return false;
  }
}

/** Drop the statusline caches: they hold the old slowest key and byte offsets into the old files. */
function dropStatuslineCaches(dir: string): void {
  const cache = join(dir, ".cache");
  if (!existsSync(cache)) return;
  for (const name of readdirSync(cache)) {
    if (name.startsWith("statusline-")) rmSync(join(cache, name), { force: true });
  }
}

/**
 * Run the saved keys of the agent perf log through the key rule, once. Returns
 * the number of changed rows. Safe when two sessions call it at the same time.
 */
export function repairSavedStepKeys(env: NodeJS.ProcessEnv = process.env): number {
  try {
    const dir = join(env.XDG_STATE_HOME || expandHome("~/.local/state"), "agentbrew", "perf");
    const done = join(dir, ".step-keys-v1");
    // Without the word list every argument would be lost for good, so wait.
    if (!existsSync(dir) || existsSync(done) || !stepWords()) return 0;
    const lock = join(dir, ".step-keys.lock");
    if (!takeLock(lock)) return 0;
    try {
      if (existsSync(done)) return 0;
      let changed = 0;
      for (const name of readdirSync(dir)) {
        if (/^\d{4}-\d{2}\.jsonl$/.test(name)) changed += repairFile(join(dir, name));
      }
      if (changed > 0) dropStatuslineCaches(dir);
      writeFileSync(done, "", { mode: 0o600 });
      return changed;
    } finally {
      rmSync(lock, { force: true });
    }
  } catch (error) {
    logSkipped("metrics/step-key/repairSavedStepKeys", error);
    return 0;
  }
}

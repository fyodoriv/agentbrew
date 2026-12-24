#!/usr/bin/env node
/**
 * Count debug sessions, and the share that searched shared memory first (#2670).
 *
 * Reads local Claude Code and Codex chats and prints counts only: no path,
 * command, or chat text leaves this script.
 *
 * A failed attempt is a shell command that exits non-zero. A debug session is
 * a chat where one command fails twice with no success in between. It searched
 * first when a `memory_search` call comes before the third failure of that
 * command, or before its next success when there is no third failure.
 *
 * Usage: node scripts/count-memory-first-debug.mjs [--since <date>] [--until <date>]
 *        [--claude-dir <dir>] [--codex-dir <dir>] [--json]
 * The dates select chats by start time; --until is not included.
 */
import { createReadStream, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SEARCH_TOOL = /(^|__|\.)memory_search$/;
const CODEX_SHELL = new Set(["exec_command", "shell", "shell_command", "local_shell"]);
const OUTPUT_CUT = /\s*\|\s*(?:tail|head)\b[^|;&]*$/;

/** The same attempt, whatever folder change, wrapper, or output cut surrounds it. */
export function attemptKey(command) {
  return command
    .trim()
    .replace(/^cd\s+\S+\s*(?:&&|;|\n)\s*/, "")
    .replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "")
    .replace(/^(?:(?:timeout\s+\S+|heavy-run(?:\s+--[\w-]+)*)\s+)+/, "")
    .replace(OUTPUT_CUT, "")
    .replace(/\s*2>&1\s*$/, "")
    .replace(/\s+/g, " ");
}

/** A pipe into `tail` or `head` exits 0 even when the command before it fails. */
function attempt(command) {
  return { key: attemptKey(command), piped: OUTPUT_CUT.test(command.trim()) };
}

function recordOutcome(events, { key, piped }, failed) {
  if (failed) events.push({ type: "fail", key });
  // A piped exit 0 proves nothing, but the chat still ran a command.
  else events.push({ type: piped ? "unknown" : "ok", key });
}

/** Claude Code rows. */
function claudeReader(events) {
  const pending = new Map();
  return (row) => {
    // Other row types hold copies of messages (issue 2524).
    if (row.type && row.type !== "user" && row.type !== "assistant") return;
    const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
    for (const block of blocks) {
      if (block?.type === "tool_use") claudeCall(block, pending, events);
      else if (block?.type === "tool_result") claudeResult(block, pending, events);
    }
  };
}

function claudeCall({ id, name = "", input = {} }, pending, events) {
  if (SEARCH_TOOL.test(name)) events.push({ type: "search" });
  if (name === "Bash" && typeof input.command === "string" && !input.run_in_background) {
    pending.set(id, attempt(input.command));
  }
}

/** A denied or blocked call never ran, so it has no exit code and is no attempt. */
function claudeResult(block, pending, events) {
  const run = pending.get(block.tool_use_id);
  if (!run) return;
  pending.delete(block.tool_use_id);
  const failed = /^\s*(?:Exit code [1-9]|Command timed out)/.test(textOf(block.content));
  if (!block.is_error || failed) recordOutcome(events, run, block.is_error);
}

function textOf(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "";
}

/** Codex rollout rows: direct tool calls, and `exec` calls that run JavaScript. */
function codexReader(events) {
  const pending = new Map();
  return ({ type, payload }) => {
    if (type !== "response_item" || !payload) return;
    if (payload.type === "function_call") codexCall(payload, pending, events);
    else if (payload.type === "custom_tool_call") codexScript(payload, pending, events);
    else if (/^(?:function|custom_tool)_call_output$/.test(payload.type)) {
      codexResult(payload, pending, events);
    }
  };
}

/** A script with several commands cannot tie an exit code to one, so none of them counts. */
function codexScript({ input = "", call_id }, pending, events) {
  if (/(?:\b|__)memory_search\s*\(/.test(input)) events.push({ type: "search" });
  if (input.match(/\btools\.exec_command\s*\(/g)?.length !== 1) return;
  const command = /\bcmd["']?\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/.exec(input)?.[2];
  if (command) pending.set(call_id, attempt(command));
}

function codexCall({ name = "", arguments: args, call_id }, pending, events) {
  if (SEARCH_TOOL.test(name)) events.push({ type: "search" });
  const command = CODEX_SHELL.has(name) ? codexCommand(args) : "";
  if (command) pending.set(call_id, attempt(command));
}

function codexResult({ call_id, output }, pending, events) {
  const run = pending.get(call_id);
  if (!run) return;
  pending.delete(call_id);
  const code = codexExitCode(output);
  if (code !== null) recordOutcome(events, run, code !== 0);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function codexCommand(args) {
  const parsed = parseJson(args);
  const command = parsed?.cmd ?? parsed?.command;
  if (!Array.isArray(command)) return typeof command === "string" ? command : "";
  // `bash -lc <script>` is one attempt at the script.
  return /^-l?c$/.test(command[1] ?? "") ? String(command[2] ?? "") : command.join(" ");
}

/** The exit code from the output header, or null while the command still runs. */
function codexExitCode(output) {
  const text = textOf(output);
  const code = parseJson(text)?.metadata?.exit_code;
  if (Number.isInteger(code)) return code;
  // A script prints the command result as JSON; two codes could be quoted output.
  const printed = [...text.matchAll(/"exit_code"\s*:\s*(-?\d+)/g)];
  if (printed.length === 1) return Number(printed[0][1]);
  const header = text.split(/^Output:/m)[0].slice(0, 500);
  const found = /(?:^Exit code:|Process exited with code)\s+(-?\d+)/m.exec(header);
  return found ? Number(found[1]) : null;
}

/** Judge one chat from its ordered `search`, `ok`, `fail`, and `unknown` events. */
export function judgeSession(events) {
  const state = { streaks: new Map(), searched: false, debug: null };
  for (const event of events) {
    if (event.type === "search") noteSearch(state);
    else if (event.type !== "unknown") noteAttempt(state, event);
  }
  const { debug, searched } = state;
  if (!debug) return null;
  const { searchedFirst = searched, searchedAfterSecond, reachedThird } = debug;
  return { searchedFirst, searchedAfterSecond, reachedThird };
}

function noteSearch(state) {
  state.searched = true;
  if (state.debug && !state.debug.closed) state.debug.searchedAfterSecond = true;
}

/** The first command to fail twice opens the debug; its third failure or its fix closes it. */
function noteAttempt(state, { type, key }) {
  const streak = type === "fail" ? (state.streaks.get(key) ?? 0) + 1 : 0;
  state.streaks.set(key, streak);
  const { debug } = state;
  if (!debug) {
    if (streak === 2) {
      state.debug = { key, searchedAfterSecond: false, reachedThird: false, closed: false };
    }
  } else if (!debug.closed && key === debug.key && (streak === 0 || streak === 3)) {
    Object.assign(debug, { closed: true, reachedThird: streak === 3, searchedFirst: state.searched });
  }
}

function transcripts(dir, depth) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return depth > 0 ? transcripts(path, depth - 1) : [];
    return entry.isFile() && entry.name.endsWith(".jsonl") ? [path] : [];
  });
}

async function readSession(path, makeReader) {
  const events = [];
  const read = makeReader(events);
  let started = null;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    // A partial write loses only its own line.
    const row = parseJson(line);
    if (!row || typeof row !== "object") continue;
    started ??= Date.parse(row.timestamp) || null;
    read(row);
  }
  return { events, started };
}

async function countHost(files, makeReader, window) {
  const counts = {
    chats: 0,
    chatsWithCommands: 0,
    debugSessions: 0,
    searchedFirst: 0,
    searchedAfterSecond: 0,
    reachedThird: 0,
  };
  for (const file of files) {
    const events = await eventsInWindow(file, makeReader, window);
    if (events) addSession(counts, events);
  }
  return counts;
}

/** The chat's events, or null when it started outside the window. */
async function eventsInWindow(file, makeReader, { since, until }) {
  const modified = statSync(file).mtimeMs;
  if (modified < since) return null;
  const { events, started } = await readSession(file, makeReader);
  const start = started ?? modified;
  return start >= since && start < until ? events : null;
}

function addSession(counts, events) {
  counts.chats += 1;
  if (events.some((event) => event.type !== "search")) counts.chatsWithCommands += 1;
  const verdict = judgeSession(events);
  if (!verdict) return;
  counts.debugSessions += 1;
  for (const [name, value] of Object.entries(verdict)) counts[name] += value ? 1 : 0;
}

/** Counts per host and in total. Subagent chats sit one folder deeper and are left out. */
export async function countMemoryFirst({ claudeDir, codexDir, since = 0, until = Infinity }) {
  const claude = await countHost(transcripts(claudeDir, 1), claudeReader, { since, until });
  const codex = await countHost(transcripts(codexDir, 3), codexReader, { since, until });
  const total = Object.fromEntries(Object.keys(claude).map((name) => [name, claude[name] + codex[name]]));
  const share = total.debugSessions ? total.searchedFirst / total.debugSessions : null;
  return { claude, codex, total, searchedFirstShare: share };
}

function parseArgs(argv) {
  const options = {
    claudeDir: join(homedir(), ".claude", "projects"),
    codexDir: join(homedir(), ".codex", "sessions"),
  };
  const flags = {
    "--claude-dir": "claudeDir",
    "--codex-dir": "codexDir",
    "--since": "since",
    "--until": "until",
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json") {
      options.json = true;
      continue;
    }
    const name = flags[argv[i]];
    const value = argv[i + 1];
    if (!name || value === undefined) throw new Error(`unknown or incomplete option: ${argv[i]}`);
    options[name] = name === "since" || name === "until" ? Date.parse(value) : value;
    if (Number.isNaN(options[name])) throw new Error(`not a date: ${value}`);
    i += 1;
  }
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const result = await countMemoryFirst(options);
  if (options.json) {
    console.log(JSON.stringify(result));
    return 0;
  }
  for (const host of ["claude", "codex", "total"]) {
    const counts = Object.entries(result[host]).map(([name, value]) => `${name}=${value}`);
    console.log(`${host}: ${counts.join(" ")}`);
  }
  const share = result.searchedFirstShare;
  console.log(`searched memory first: ${share === null ? "no debug sessions" : `${Math.round(share * 100)}%`}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}

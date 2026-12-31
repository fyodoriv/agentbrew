#!/usr/bin/env node

// agent-perf.mjs — read the agent perf log that the perf-record hook writes.
//
// Log: ${XDG_STATE_HOME:-~/.local/state}/agentbrew/perf/YYYY-MM.jsonl
// Tool row: {"project","ts","sid","tool","ms","ok","key","id","agent"}
// Attempt row: {"project","ts","sid","ev":"attempt","tool","key","id","agent"}
//   ("bg": true on tool and attempt rows marks a background Agent or Task
//   launch. Its completion row comes when the worker ends, often in a later
//   turn, so the launch counts as ran unless a denied row names it, and the
//   worker's run time stays out of tool time, the ranking, and human wait.)
// Denied row: {"project","ts","sid","ev":"denied","tool","key","id","agent"}
// Turn row: {"project","ts","sid","ev":"turn"}
// "id" (tool_use_id) pairs an attempt with its completion. An attempt with
// no completion is a blocked call: it never ran (permission prompt, hook
// block, denial), or it is still running. "agent" marks a subagent's row.
// Blocked counts hold main-thread calls; subagent ones are one total apart.
//
// Commands:
//   report [--project NAME | --all] [--days N] [--session ID|latest] [--json]
//   report --project NAME [--days N] --blocked-pct --guards-hash HASH
//   report --print-guards-hash
//   brief [--project NAME] [--startup]
//   statusline            (reads Claude Code status-line JSON on stdin)
//   turn --session ID [--stopped] [--json]
//     (--stopped: the Stop hook says no main-thread call can still run)
//
// Totals count main-thread rows only (agent is null). A subagent's own tool
// calls run inside its Agent call, so adding them would count time twice.
// Per-step stats include every row. Human wait (a prompt, a question, a call
// over 30 min) is kept apart from tool time. No dependencies; Node 20+.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DAY_MS = 86_400_000;

export function perfDir(env = process.env) {
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "agentbrew", "perf");
}

function monthKey(date) {
  return date.toISOString().slice(0, 7);
}

/** Month file names that can hold rows newer than `sinceMs`. */
export function monthFilesSince(dir, sinceMs, nowMs = Date.now()) {
  if (!existsSync(dir)) return [];
  const first = monthKey(new Date(sinceMs));
  const last = monthKey(new Date(nowMs));
  return readdirSync(dir)
    .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
    .filter((name) => name.slice(0, 7) >= first && name.slice(0, 7) <= last)
    .sort()
    .map((name) => join(dir, name));
}

export function parseRows(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object") rows.push(row);
    } catch {
      // A torn or foreign line is skipped, never fatal.
    }
  }
  return rows;
}

export function loadRows(dir, sinceMs, nowMs = Date.now()) {
  const rows = [];
  for (const file of monthFilesSince(dir, sinceMs, nowMs)) {
    for (const row of parseRows(readFileSync(file, "utf8"))) {
      const t = Date.parse(row.ts);
      if (Number.isFinite(t) && t >= sinceMs && t <= nowMs) rows.push(row);
    }
  }
  return rows;
}

/** Find one session's rows in a string or log bytes before parsing JSON. */
export function sessionRowsFromText(content, sid) {
  const binary = Buffer.isBuffer(content);
  const marker = `"sid":"${sid}"`;
  const needle = binary ? Buffer.from(marker) : marker;
  const newline = binary ? 0x0a : "\n";
  const rows = [];
  let at = content.indexOf(needle);
  while (at !== -1) {
    const start = content.lastIndexOf(newline, at) + 1;
    let end = content.indexOf(newline, at);
    if (end === -1) end = content.length;
    try {
      const line = binary ? content.toString("utf8", start, end) : content.slice(start, end);
      rows.push(JSON.parse(line));
    } catch {
      // Skip a torn line.
    }
    at = content.indexOf(needle, end);
  }
  return rows;
}

function sessionRows(dir, sid, nowMs = Date.now()) {
  const files = monthFilesSince(dir, nowMs - 31 * DAY_MS, nowMs);
  return files.flatMap((file) => sessionRowsFromText(readFileSync(file, "utf8"), sid));
}

const isToolRow = (row) => typeof row.ms === "number" && row.ev !== "turn";
/** A background agent's completion row: its ms is the worker's run, not tool time. */
const isBackground = (row) => row.bg === true;
const isMainThread = (row) => row.agent === null || row.agent === undefined;
const hasId = (row) => typeof row.id === "string" && row.id !== "";
const hasSessionId = (row) => hasId(row) && typeof row.sid === "string" && row.sid !== "";
/** The key that pairs the rows of one call. */
const callId = (row) => `${row.sid}\u0000${row.id}`;
/** A completion row, even when its ms is null (the doc allows a null ms). */
const isCompletion = (row) => isToolRow(row) || (row.ev === undefined && row.ms === null);

/** The Bash attempt row of each identified call. */
function bashAttempts(rows) {
  const attempts = new Map();
  for (const row of rows) {
    if (row.tool === "Bash" && row.ev === "attempt" && hasSessionId(row)) attempts.set(callId(row), row);
  }
  return attempts;
}

/** True when the attempt row carries the same evidence and the completion row is timed. */
function isTimedPair(row, attempt) {
  if (!attempt || attempt.sleepLoop !== row.sleepLoop || attempt.shellMode !== row.shellMode) return false;
  return Number.isFinite(row.ms) && row.ms >= 0 && typeof row.ok === "boolean";
}

function addToLoopGroup(groups, row) {
  const mode = ["foreground", "background"].includes(row.shellMode) ? row.shellMode : "unknown";
  const key = `${row.sleepLoop}:${mode}`;
  const group = groups.get(key) ?? { signal: row.sleepLoop, mode, rows: 0, sumMs: 0, failures: 0 };
  group.rows += 1;
  group.sumMs += row.ms;
  if (!row.ok) group.failures += 1;
  groups.set(key, group);
}

/** Per-report syntax evidence; whole-call ms is neither polling time nor worker runtime. */
export function sleepLoopCoverage(rows, pairRows = rows) {
  const tagged = new Set(["until-while-sleep-v1", "for-sleep-v1", "not-observed-v1"]);
  const attempts = bashAttempts(pairRows);
  const result = {
    completionRows: 0,
    taggedRows: 0,
    unknownRows: 0,
    notObservedRows: 0,
    observedSyntaxRows: 0,
    pairedTimedRows: 0,
    unresolvedObservedRows: 0,
    behaviorCoverage: null,
    groups: [],
  };
  const groups = new Map();
  for (const row of rows) {
    if (row.tool !== "Bash" || row.ev || !isMainThread(row)) continue;
    result.completionRows += 1;
    if (!tagged.has(row.sleepLoop)) {
      result.unknownRows += 1;
      continue;
    }
    result.taggedRows += 1;
    if (row.sleepLoop === "not-observed-v1") {
      result.notObservedRows += 1;
      continue;
    }
    result.observedSyntaxRows += 1;
    const attempt = hasSessionId(row) ? attempts.get(callId(row)) : undefined;
    if (!isTimedPair(row, attempt)) {
      result.unresolvedObservedRows += 1;
      continue;
    }
    result.pairedTimedRows += 1;
    addToLoopGroup(groups, row);
  }
  result.groups = [...groups.values()];
  return result;
}

/**
 * A call that ran this long waited on a person: a prompt inside the tool
 * (such as a browser site approval), a sleep, or a hang. No real step in the
 * log runs this long (Bash stops at 10 min), so its time is human wait.
 */
export const LONG_CALL_MS = 30 * 60_000;
/**
 * A gap this long from the attempt row to the start of the run is a
 * permission prompt or a question. duration_ms leaves this gap out. Shorter
 * gaps are other hooks and queued parallel calls.
 */
export const PROMPT_WAIT_MS = 60_000;

const isLongCall = (row) => row.ms >= LONG_CALL_MS;

/** Time of the first attempt row of each call. */
function firstAttemptTimes(rows) {
  const triedAt = new Map();
  for (const row of rows) {
    if (row.ev !== "attempt" || !hasId(row)) continue;
    const t = Date.parse(row.ts);
    if (Number.isFinite(t) && !triedAt.has(callId(row))) triedAt.set(callId(row), t);
  }
  return triedAt;
}

/** The wait of one completion row, or null when nobody was waited for. */
function waitOf(row, triedAt) {
  const start = hasId(row) ? triedAt.get(callId(row)) : undefined;
  const end = Date.parse(row.ts);
  const gap = start === undefined || !Number.isFinite(end) ? 0 : end - row.ms - start;
  const prompt = gap >= PROMPT_WAIT_MS;
  const long = isLongCall(row);
  if (!prompt && !long) return null;
  return {
    ts: row.ts,
    key: row.key || row.tool || "unknown",
    ms: (prompt ? gap : 0) + (long ? row.ms : 0),
    reason: [prompt && "prompt", long && "over 30 min"].filter(Boolean).join(" + "),
    project: row.project,
    sid: row.sid,
    agent: row.agent ?? null,
  };
}

/**
 * Calls that waited on a person, kept apart from tool time. "prompt": the
 * run started PROMPT_WAIT_MS or more after the attempt row; the wait was
 * never in duration_ms. "over 30 min": the call ran LONG_CALL_MS or more;
 * summarize() takes its whole time out of tool time and the step ranking.
 * Counts every row, subagent rows too.
 */
export function humanWaits(rows) {
  const triedAt = firstAttemptTimes(rows);
  const waits = rows
    .filter((row) => isToolRow(row) && !isBackground(row))
    .map((row) => waitOf(row, triedAt))
    .filter(Boolean);
  waits.sort((a, b) => b.ms - a.ms);
  return {
    calls: waits.length,
    ms: waits.reduce((total, w) => total + w.ms, 0),
    promptCalls: waits.filter((w) => w.reason.includes("prompt")).length,
    longCalls: waits.filter((w) => w.reason.includes("over 30 min")).length,
    longest: waits.slice(0, 10),
  };
}

/** Calls with an attempt or denied row, and every call with an id on any row. */
function triedCalls(rows) {
  const tried = new Map();
  const seen = new Set();
  for (const row of rows) {
    if (!hasId(row)) continue;
    const call = callId(row);
    if (row.ev === "attempt" || row.ev === "denied") {
      seen.add(call);
      const prev = tried.get(call);
      tried.set(call, {
        key: prev?.key ?? row.key ?? row.tool ?? "unknown",
        main: (prev?.main ?? true) && isMainThread(row),
        ts: prev?.ts ?? row.ts,
      });
    } else if (isCompletion(row)) {
      seen.add(call);
    }
  }
  return { tried, seen };
}

/** Calls whose completion row landed in another project than their attempt row. */
function movedCalls(pairRows) {
  const triedIn = new Map();
  for (const row of pairRows) {
    if (row.ev === "attempt" && hasId(row)) triedIn.set(callId(row), row.project);
  }
  const elsewhere = (row) => triedIn.has(callId(row)) && triedIn.get(callId(row)) !== row.project;
  return new Set(pairRows.filter((row) => hasId(row) && isCompletion(row) && elsewhere(row)).map(callId));
}

/**
 * Main-thread calls in scope that ran, one per call: background launches and
 * long calls too. A call that moved counts where its attempt row is, which is
 * also where it would count as blocked.
 */
function mainRanCallIds(rows, pairRows) {
  const moved = movedCalls(pairRows);
  const mainRan = new Set();
  rows.forEach((row, i) => {
    if (!isMainThread(row)) return;
    const call = hasId(row) ? callId(row) : `row\u0000${i}`;
    if (isCompletion(row)) {
      if (!moved.has(call)) mainRan.add(call);
    } else if (row.ev === "attempt" && (row.bg === true || moved.has(call))) mainRan.add(call);
  });
  return mainRan;
}

/** Which calls have an attempt row, a denied row, or ran. */
function callOutcomes(pairRows) {
  const done = new Set();
  const attempted = new Set();
  const launched = new Set();
  const denied = new Set();
  for (const row of pairRows) {
    if (!hasId(row)) continue;
    const call = callId(row);
    if (row.ev === "attempt") {
      attempted.add(call);
      if (row.bg === true) launched.add(call);
    } else if (row.ev === "denied") denied.add(call);
    else if (isCompletion(row)) done.add(call);
  }
  // A background launch ran unless it was denied.
  for (const call of launched) if (!denied.has(call)) done.add(call);
  return { done, attempted, denied };
}

/**
 * The text that starts a refused call's result: a guard, auto mode, a permission
 * rule or the person stopped it, or the host never started it. Keep it in step
 * with `refusal` in hooks/lib/retry-failed-before-stop.jq. Only the start of the
 * text counts, because output can quote these words.
 */
const REFUSAL = new RegExp(
  "^(?:PreToolUse:[A-Za-z0-9_.-]+ hook error:" +
    "|Subagent spawn denied by a plugin:" +
    "|Permission for this (?:action|command|tool use) (?:was|has been) denied" +
    // A long command pushes " has been denied" past the text read, so its start is enough.
    "|Permission to use [A-Za-z_][A-Za-z0-9_.:-]*(?: with command | has been denied)" +
    "|The user doesn.t want to (?:proceed|take this action)" +
    "|(?:<tool_use_error>)?(?:Error: )?No such tool available" +
    "|(?:<tool_use_error>)?Tool call skipped:" +
    "|(?:<tool_use_error>)?File is in a directory that is denied by your permission settings\\.)",
);

/** The session viewer's database (https://github.com/kenn-io/agentsview). */
function viewerDbPath() {
  return join(homedir(), ".agentsview", "sessions.db");
}

const sqlList = (values) => values.map((value) => `'${String(value).replaceAll("'", "''")}'`).join(",");

/** The viewer's rows for `pairs` ([sid, id]). Throws when it cannot be read. */
function viewerResults(dbPath, pairs) {
  // The viewer puts the host before some session ids.
  const sids = [...new Set(pairs.flatMap(([sid]) => [sid, `codex:${sid}`]))];
  const sql = `select c.session_id as sid, c.tool_use_id as id, e.status as status,
    substr(coalesce(nullif(e.content, ''), c.result_content, ''), 1, 400) as head,
    e.session_id is not null or coalesce(c.result_content_length, 0) > 0 as has_result
    from tool_calls c
    left join messages m on m.id = c.message_id
    left join tool_result_events e on e.session_id = c.session_id
      and e.tool_call_message_ordinal = m.ordinal and e.call_index = c.call_index
    where c.session_id in (${sqlList(sids)}) and c.tool_use_id in (${sqlList(pairs.map(([, id]) => id))});`;
  const out = execFileSync("sqlite3", ["-readonly", "-json", "-cmd", ".timeout 20000", dbPath], {
    input: sql,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "ignore"],
  });
  return JSON.parse(out.trim() || "[]");
}

/** A result with no event has no status, so only its text can tell. */
const isRefusal = ({ status, head }) => (status === null || status === "errored") && REFUSAL.test(head);

/**
 * The calls (callId keys) whose result in the session viewer is not a refusal:
 * they have no end row, but nothing shows that they were refused. Read-only.
 * Null when the viewer cannot be read, so the answer is never a false 0.
 */
export function ranInViewer(calls, dbPath = viewerDbPath()) {
  if (!existsSync(dbPath)) return null;
  const wanted = new Set(calls);
  const pairs = [...wanted].map((call) => call.split("\u0000"));
  const rows = [];
  try {
    for (let i = 0; i < pairs.length; i += 500) rows.push(...viewerResults(dbPath, pairs.slice(i, i + 500)));
  } catch {
    return null;
  }
  const results = rows
    .filter((row) => row.has_result)
    .map((row) => ({ ...row, call: `${row.sid.replace(/^codex:/, "")}\u0000${row.id}` }))
    .filter((row) => wanted.has(row.call));
  const refused = new Set(results.filter(isRefusal).map((row) => row.call));
  return new Set(results.map((row) => row.call).filter((call) => !refused.has(call)));
}

/**
 * Split the tried calls with no completion into blocked main-thread calls,
 * unknown ones (`findRan` names them) and subagent ones.
 */
function countBlocked(tried, { done, denied }, { runningSince, findRan }) {
  const open = [];
  let subagentBlocked = 0;
  for (const [call, { key, main, ts }] of tried) {
    if (done.has(call)) continue;
    if (!main) {
      subagentBlocked += 1;
      continue;
    }
    if (!denied.has(call) && Date.parse(ts) > runningSince) continue;
    open.push({ call, key });
  }
  // A denied row is a refusal record, so the viewer is not asked about it.
  const ran = findRan?.(open.map(({ call }) => call).filter((call) => !denied.has(call)));
  const byKey = new Map();
  let blocked = 0;
  for (const { call, key } of open) {
    if (ran?.has(call)) continue;
    blocked += 1;
    byKey.set(key, (byKey.get(key) ?? 0) + 1);
  }
  const blockedKeys = [...byKey.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  // Undefined: not asked. Null: asked, but the viewer could not be read.
  const unknown = findRan && (ran ? open.length - blocked : null);
  return { subagentBlocked, blocked, blockedKeys, unknown };
}

/**
 * Pair attempt rows with completion rows by session and id.
 * attempts: main-thread calls with an attempt or denied row. callsWithId: calls
 * with any row that has an id. blocked: those attempts with no completion row;
 * subagentBlocked: the same for subagent calls. An attempt after
 * `runningSince` (ms) with no denied row may still run, so it is not blocked. captureRate: share of calls with an id (any row) that have
 * an attempt row; null when no row has an id. Rows without an id (written
 * before ids existed) take no part.
 * `pairRows` (default `rows`) is where the other half of a call is looked
 * up. A Bash `cd <other repo> && …` writes its attempt row under one project
 * and its completion row under another, so a per-project view passes every
 * loaded row here; each call still counts under the project of its own row.
 */
export function pairCalls(rows, pairRows = rows, { runningSince = Infinity, findRan } = {}) {
  const { tried, seen } = triedCalls(rows);
  const outcomes = callOutcomes(pairRows);
  const recorded = [...seen].filter((call) => outcomes.attempted.has(call)).length;
  const { subagentBlocked, blocked, blockedKeys, unknown } = countBlocked(tried, outcomes, { runningSince, findRan });
  return {
    attempts: [...tried.values()].filter((call) => call.main).length,
    subagentBlocked,
    callsWithId: seen.size,
    blocked,
    blockedKeys,
    ...(unknown === undefined ? {} : { unknown }),
    // A denied call that still completed ran; a denied background launch with no completion did not.
    mainRanCalls: [...mainRanCallIds(rows, pairRows)].filter(
      (call) => outcomes.done.has(call) || !outcomes.denied.has(call),
    ).length,
    captureRate: seen.size === 0 ? null : recorded / seen.size,
  };
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

export function formatMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 10) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/**
 * Aggregate rows: totals (main thread), per-key stats, slowest calls,
 * failures, human wait. `pairRows` goes to pairCalls.
 */
export function summarize(rows, pairRows = rows, pairOpts = {}) {
  // A call over 30 min is human wait, not tool time (see humanWaits).
  const tools = rows.filter((row) => isToolRow(row) && !isLongCall(row) && !isBackground(row));
  const main = tools.filter(isMainThread);
  const byKey = new Map();
  for (const row of tools) {
    const key = row.key || row.tool || "unknown";
    const entry = byKey.get(key) ?? { key, durations: [], failures: 0 };
    entry.durations.push(row.ms);
    if (row.ok === false) entry.failures += 1;
    byKey.set(key, entry);
  }
  const keys = [...byKey.values()].map(({ key, durations, failures }) => {
    durations.sort((a, b) => a - b);
    const sum = durations.reduce((total, ms) => total + ms, 0);
    return {
      key,
      count: durations.length,
      sumMs: sum,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      maxMs: durations[durations.length - 1],
      failures,
    };
  });
  keys.sort((a, b) => b.sumMs - a.sumMs || a.key.localeCompare(b.key));
  const slowest = [...tools]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 10)
    .map((row) => ({ ts: row.ts, key: row.key, ms: row.ms, project: row.project, sid: row.sid, ok: row.ok !== false }));
  return {
    sleepLoops: sleepLoopCoverage(rows, pairRows),
    toolMs: main.reduce((total, row) => total + row.ms, 0),
    calls: main.length,
    subagentCalls: tools.length - main.length,
    failures: main.filter((row) => row.ok === false).length,
    keys,
    topKeys: keys.slice(0, 5),
    slowest,
    failuresByKey: keys
      .filter((k) => k.failures > 0)
      .map((k) => ({ key: k.key, failures: k.failures, count: k.count })),
    humanWait: humanWaits(rows),
    ...pairCalls(rows, pairRows, pairOpts),
  };
}

function pctChange(now, before) {
  if (!before) return null;
  return Math.round(((now - before) / before) * 1000) / 10;
}

/** Project name for a directory: git repo name, with a linked worktree mapped to its main repo. */
export function projectForDir(cwd) {
  let dir = cwd;
  while (dir && dir !== "/" && dir !== ".") {
    const git = join(dir, ".git");
    try {
      const st = statSync(git);
      if (st.isDirectory()) return sanitizeProject(basename(dir));
      const line = readFileSync(git, "utf8")
        .split("\n")[0]
        .replace(/^gitdir: /, "");
      const marker = line.indexOf("/.git/worktrees/");
      return sanitizeProject(basename(marker === -1 ? dir : line.slice(0, marker)));
    } catch {
      // No .git here; go up.
    }
    dir = dirname(dir);
  }
  return sanitizeProject(basename(cwd));
}

function sanitizeProject(name) {
  return name.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
}

export function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--all" || arg === "--stopped" || arg === "--startup") opts[arg.slice(2)] = true;
    else if (arg === "--blocked-pct") opts.blockedPct = true;
    else if (arg === "--print-guards-hash") opts.printGuardsHash = true;
    else if (arg === "--guards-hash") opts.guardsHash = argv[++i];
    else if (["--project", "--days", "--session", "--cwd"].includes(arg)) opts[arg.slice(2)] = argv[++i];
    else opts._.push(arg);
  }
  return opts;
}

/** Build the `report` object. */
export function buildReport(opts, { dir = perfDir(), nowMs = Date.now(), cwd = process.cwd() } = {}, pairOpts = {}) {
  const days = Number(opts.days) > 0 ? Number(opts.days) : 7;
  const project = opts.all ? null : opts.project || projectForDir(opts.cwd || cwd);
  const filterProject = (rows) => (project ? rows.filter((row) => row.project === project) : rows);

  // Pair calls on every loaded row, not only this project's (see pairCalls).
  if (opts.session) {
    const loaded = loadRows(dir, nowMs - Math.max(days, 31) * DAY_MS, nowMs);
    const scan = filterProject(loaded);
    let sid = opts.session;
    if (sid === "latest") {
      const last = [...scan].reverse().find((row) => row.sid);
      sid = last?.sid ?? null;
    }
    const rows = sid ? scan.filter((row) => row.sid === sid) : [];
    const pairRows = sid ? loaded.filter((row) => row.sid === sid) : [];
    return { scope: { project: project ?? "all", session: sid, days: null }, ...summarize(rows, pairRows, pairOpts) };
  }

  const sinceMs = nowMs - days * DAY_MS;
  const loaded = loadRows(dir, sinceMs - days * DAY_MS, nowMs);
  const all = filterProject(loaded);
  const current = all.filter((row) => Date.parse(row.ts) >= sinceMs);
  const previous = all.filter((row) => Date.parse(row.ts) < sinceMs);
  const now = summarize(current, loaded, pairOpts);
  const before = summarize(previous, loaded);
  const beforeByKey = new Map(before.keys.map((k) => [k.key, k]));
  return {
    scope: { project: project ?? "all", session: null, days, since: new Date(sinceMs).toISOString() },
    ...now,
    previous: {
      toolMs: before.toolMs,
      calls: before.calls,
      toolMsChangePct: pctChange(now.toolMs, before.toolMs),
      callsChangePct: pctChange(now.calls, before.calls),
    },
    topKeys: now.topKeys.map((k) => ({
      ...k,
      previousSumMs: beforeByKey.get(k.key)?.sumMs ?? 0,
      sumChangePct: pctChange(k.sumMs, beforeByKey.get(k.key)?.sumMs ?? 0),
    })),
  };
}

function signed(pct) {
  return pct === null ? "new" : `${pct > 0 ? "+" : ""}${pct}%`;
}

function sleepLoopLines(loops) {
  if (!loops?.completionRows) return [];
  return [
    `Sleep-loop syntax: ${loops.taggedRows}/${loops.completionRows} rows tagged; ${loops.unknownRows} unknown; ${loops.notObservedRows} not observed; ${loops.observedSyntaxRows} observed; ${loops.pairedTimedRows} paired and timed; ${loops.unresolvedObservedRows} observed without correlation/time; behavior coverage unknown (syntax only).`,
    ...loops.groups.map(
      (group) =>
        `  ${group.signal}, ${group.mode}: ${group.rows} whole-call rows, ${formatMs(group.sumMs)}, ${group.failures} recorded failures (cause unknown).`,
    ),
  ];
}

function blockedLines(report) {
  if (!(report.attempts > 0 || report.subagentBlocked > 0)) return [];
  const capture = report.captureRate === null ? "n/a" : `${Math.round(report.captureRate * 1000) / 10}%`;
  const lines = [
    `Blocked: ${report.blocked} of ${report.attempts} attempted calls never ran (capture ${capture} of ${report.callsWithId} calls with an id).`,
  ];
  if (report.unknown === null)
    lines.push("Refusal check: the session viewer was not read, so Blocked may be too high.");
  else if (report.unknown !== undefined) {
    const open = report.blocked + report.unknown;
    const share = open ? Math.round((report.unknown / open) * 1000) / 10 : 0;
    lines.push(
      `Unknown: ${report.unknown} calls (${share}% of ${open} with no end row) have a result in the session viewer that is not a refusal. Not counted as blocked.`,
    );
  }
  if (report.subagentBlocked > 0) lines.push(`Subagent calls that never ran or still run: ${report.subagentBlocked}.`);
  return lines;
}

function totalLines(report, wait) {
  const lines = [
    `Tool time: ${formatMs(report.toolMs)} over ${report.calls} main-thread calls (${report.failures} failed, ${report.subagentCalls} subagent calls).`,
  ];
  if (report.previous) {
    lines.push(
      `Previous ${report.scope.days}d: ${formatMs(report.previous.toolMs)} over ${report.previous.calls} calls (time ${signed(report.previous.toolMsChangePct)}).`,
    );
  }
  lines.push(...blockedLines(report));
  if (wait.calls > 0) {
    lines.push(
      `Human wait: ${formatMs(wait.ms)} in ${wait.calls} ${wait.calls === 1 ? "call" : "calls"}, not in tool time or the step ranking (${wait.promptCalls} waited on a prompt before the run, ${wait.longCalls} ran over 30 min).`,
    );
  }
  return lines;
}

/** A blank line, a title, and one line per item. */
const section = (title, items, line) => ["", title, ...items.map(line)];
/** The same, left out when there is no item. */
const optionalSection = (title, items, line) => (items?.length > 0 ? section(title, items, line) : []);

function topStepLine(k) {
  const change = k.sumChangePct === undefined ? "" : ` (${signed(k.sumChangePct)})`;
  return `  ${k.key}: ${formatMs(k.sumMs)} total, ${k.count}x, p50 ${formatMs(k.p50Ms)}, p95 ${formatMs(k.p95Ms)}${change}`;
}

const slowLine = (row) =>
  `  ${formatMs(row.ms)}  ${row.key}  ${row.project ?? ""} ${row.ts ?? ""}${row.ok ? "" : " (failed)"}`;
const waitLine = (w) =>
  `  ${formatMs(w.ms)}  ${w.key}  ${w.reason}  ${w.project ?? ""} ${w.ts ?? ""}${w.agent ? ` (${w.agent})` : ""}`;
const stepLine = (k) =>
  `  ${k.key}: ${k.count}, ${formatMs(k.sumMs)}, ${formatMs(k.p50Ms)}, ${formatMs(k.p95Ms)}, ${formatMs(k.maxMs)}`;

export function formatReport(report) {
  const { scope } = report;
  // Session mode has days: null. "latest" resolves to no session id when no row is in scope.
  const where = scope.days === null ? `session ${scope.session ?? "latest (none found)"}` : `last ${scope.days}d`;
  const lines = [`Agent time — ${scope.project}, ${where}`, ...sleepLoopLines(report.sleepLoops)];
  const wait = report.humanWait ?? { calls: 0 };
  if (report.calls === 0 && report.keys.length === 0 && !report.attempts && !wait.calls) {
    return [...lines, "No tool rows yet."].join("\n");
  }
  lines.push(
    ...totalLines(report, wait),
    ...section("Top steps by total time:", report.topKeys, topStepLine),
    ...section("Slowest calls:", report.slowest, slowLine),
    ...optionalSection("Human-wait calls (not in tool time):", wait.longest, waitLine),
    ...optionalSection(
      "Blocked calls by step (no completion row):",
      report.blockedKeys,
      (b) => `  ${b.key}: ${b.count}`,
    ),
    ...optionalSection("Failures by step:", report.failuresByKey, (f) => `  ${f.key}: ${f.failures} of ${f.count}`),
    ...section("All steps (count, total, p50, p95, max):", report.keys, stepLine),
  );
  return lines.join("\n");
}

/** True in an agentbrew checkout, where the block-local-tests hook refuses local test runs. */
function testsRunOnHostedCi(cwd) {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "hooks", "manifest.yaml")) && existsSync(join(dir, "src", "hooks", "manifest.ts"))) {
      return true;
    }
    if (dirname(dir) === dir) return false;
  }
}

const CI_WATCHER = ".claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh";

/** True when a heavy-run guard is installed and the command is on PATH. */
function hasHeavyRun(has, path) {
  if (!has("require-heavy-run") && !has("bash-hooks")) return false;
  return path.split(delimiter).some((dir) => dir && existsSync(join(dir, "heavy-run")));
}

/** The background-job form, as [full, short], or null without a guard for it. */
function backgroundForm(has) {
  const detach = has("detached-start-needs-watch");
  const waits = has("poll-loop-hint");
  if (!detach && !waits) return null;
  const jobs = [detach && "jobs", waits && "waits >60s"].filter(Boolean).join("/");
  return [
    detach ? "run_in_background, no nohup/&" : "background waits over 60s",
    `${jobs}: run_in_background${detach ? ", no &" : ""}`,
  ];
}

/** The forms of a background suite: the CI watcher when deployed, and fail-fast flags. */
function suiteForms(has, home, hostedTests) {
  if (!has("background-suite-fail-fast")) return [];
  const forms = [];
  if (existsSync(join(home, CI_WATCHER))) {
    // Only a run ID writes the pending marker that verify-before-completion reads.
    const watcher = `bash ~/${CI_WATCHER} ID --repo O/R`;
    forms.push([`${watcher} (bg timeout 2700000)`, watcher]);
  }
  // Where tests run on hosted CI, a local test flag contradicts "no local tests".
  if (!hostedTests) forms.push(["bg tests: --bail=50/--maxfail=50", "--bail=50/--maxfail=50"]);
  return forms;
}

/** The allowed forms of the installed guards, each as [full, short]. */
function preflightForms(has, cwd, path, home) {
  const hostedTests = has("block-local-tests") && testsRunOnHostedCi(cwd);
  const destructive = has("no-destructive-commands") || has("bash-hooks");
  return [
    hasHeavyRun(has, path) && [
      "heavy-run cargo <fmt|clean|check|clippy|test|build>; changed: rustfmt --edition N --config skip_children=true FILE.rs",
      "heavy-run <cmd> (cargo fmt/clean); rustfmt --edition N F.rs",
    ],
    hostedTests && ["push for CI tests", "no local tests; push"],
    backgroundForm(has),
    has("no-git-add-all") && ["git add <files>", "git add <files>, no -A"],
    ...suiteForms(has, home, hostedTests),
    destructive && ["git status/diff; ask before destructive Git", "ask before destructive Git"],
  ].filter(Boolean);
}

/** Shell preflight advice for the installed guards. */
function shellPreflight(cwd, path = "", home = homedir(), startup = false) {
  const settings = readSettings(join(home, ".claude", "settings.json"));
  const hooks = settings.disableAllHooks ? "" : JSON.stringify(settings.hooks ?? {});
  const forms = preflightForms((id) => hooks.includes(id), cwd, path, home).map(([full, short]) =>
    startup ? short : full,
  );
  if (!forms.length) return "";
  if (startup) return `Use: ${forms.join("; ")}. Check cwd, fd/git ls-tree. Session tmp.`;
  return `Shell preflight: Check cwd/paths. Session scratch. ${forms.join("; ")}.`;
}

/** The startup brief: the guard forms first, then as many report lines as fit 320 characters. */
function startupBrief(report, preflight, lines) {
  let preview = preflight;
  const all = report.blocked > 0 ? [`Blocked: ${report.blocked}`, ...lines] : lines;
  for (const line of all) {
    const next = preview ? `${preview}\n${line}` : line;
    if ([...next].length > 320) break;
    preview = next;
  }
  return preview;
}

/** The blocked count and the guard forms share one line. */
function blockedBriefLine(report, preflight) {
  if (!(report.blocked > 0)) return preflight;
  const top = report.blockedKeys[0];
  const blocked = `Blocked calls: ${report.blocked} never ran (top: ${top.key} ${top.count}x).`;
  return preflight ? `${blocked} ${preflight}` : blocked;
}

/** At most five lines at session start. Without log rows, show only installed-guard guidance. */
export function buildBrief(opts, ctx = {}) {
  const report = buildReport({ ...opts, days: 7, all: false }, ctx);
  const preflight = shellPreflight(
    opts.cwd || ctx.cwd || process.cwd(),
    ctx.path ?? process.env.PATH,
    ctx.home,
    opts.startup,
  );
  if (report.keys.length === 0 && !report.attempts) return preflight;
  const top = report.topKeys
    .slice(0, 3)
    .map((k) => `${k.key} ${formatMs(k.sumMs)} (${k.count}x, p50 ${formatMs(k.p50Ms)})`);
  const slow = report.slowest[0];
  const lines = [
    `Agent time, ${report.scope.project}, last 7 days: ${formatMs(report.toolMs)} of tool time over ${report.calls} calls.`,
    `Top steps: ${top.join(" · ")}.`,
  ];
  if (slow) lines.push(`Slowest single step: ${slow.key} ${formatMs(slow.ms)}.`);
  if (opts.startup) return startupBrief(report, preflight, lines);
  const guard = blockedBriefLine(report, preflight);
  if (guard) lines.push(guard);
  // Keys are sorted by total time, so the first repeat that costs a minute is the best target.
  const candidate = report.keys.find((k) => k.count >= 3 && k.sumMs >= 60_000);
  if (candidate) {
    lines.push(
      `Speedup candidate: ${candidate.key} ran ${candidate.count}x at p50 ${formatMs(candidate.p50Ms)}; run a narrower or cached form while you iterate, and the full one once at the end.`,
    );
  }
  return lines.slice(0, 5).join("\n");
}

/**
 * Tool time and slowest steps since the last turn row of one session.
 * `stopped` (the Stop hook) means every main-thread call has ended. Without
 * it, a young attempt may still run (this very command does).
 */
export function buildTurn(sid, { dir = perfDir(), nowMs = Date.now(), stopped = false } = {}) {
  const rows = sessionRows(dir, sid, nowMs);
  let lastTurn = -1;
  rows.forEach((row, index) => {
    if (row.ev === "turn") lastTurn = index;
  });
  const turnRows = rows.slice(lastTurn + 1);
  const runningSince = stopped ? Infinity : nowMs - IN_FLIGHT_MS;
  const summary = summarize(turnRows, turnRows, { runningSince });
  return {
    session: sid,
    since: lastTurn >= 0 ? rows[lastTurn].ts : null,
    toolMs: summary.toolMs,
    calls: summary.calls,
    slowest: summary.slowest.slice(0, 3).map(({ key, ms, ok }) => ({ key, ms, ok })),
    topKeys: summary.topKeys.slice(0, 3).map(({ key, sumMs, count }) => ({ key, sumMs, count })),
    attempts: summary.attempts,
    blocked: summary.blocked,
    blockedKeys: summary.blockedKeys.slice(0, 5),
  };
}

// ── statusline: per-session cache so each refresh reads only new bytes ──

const STATUSLINE_CACHE_VERSION = 1;

function readFrom(file, offset) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= offset) return Buffer.alloc(0);
    const buffer = Buffer.alloc(size - offset);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

/** The saved statusline cache; `changed` is true when there is none yet to keep. */
function loadStatuslineCache(cacheFile) {
  const fresh = { version: STATUSLINE_CACHE_VERSION, files: {}, toolMs: 0, slowKey: null, slowMs: 0 };
  try {
    const saved = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (saved?.version === STATUSLINE_CACHE_VERSION) return { cache: { ...fresh, ...saved }, changed: false };
  } catch {
    // First refresh for this session.
  }
  return { cache: fresh, changed: true };
}

function addSessionRow(cache, row) {
  if (!isToolRow(row) || isLongCall(row) || isBackground(row)) return;
  if (isMainThread(row)) cache.toolMs += row.ms;
  if (row.ms > cache.slowMs) {
    cache.slowMs = row.ms;
    cache.slowKey = row.key;
  }
}

/** Add one month file's new whole lines to the cache. True when the offset moved. */
function readNewRows(cache, file, sid) {
  const name = basename(file);
  let from = cache.files[name] ?? 0;
  const size = statSync(file).size;
  if (size < from) from = 0;
  else if (size === from) return false;
  const bytes = readFrom(file, from);
  // Only consume whole lines; a half-written row waits for the next refresh.
  const cut = bytes.lastIndexOf(0x0a) + 1;
  for (const row of sessionRowsFromText(bytes.subarray(0, cut), sid)) addSessionRow(cache, row);
  const moved = cache.files[name] !== from + cut;
  cache.files[name] = from + cut;
  return moved;
}

/** Session tool time and slowest step, read incrementally via a cache. */
export function sessionStats(sid, { dir = perfDir(), nowMs = Date.now() } = {}) {
  const safeSid = String(sid).replace(/[^A-Za-z0-9_-]/g, "");
  const empty = { toolMs: 0, slowKey: null, slowMs: 0 };
  if (!safeSid || !existsSync(dir)) return empty;
  const cacheDir = join(dir, ".cache");
  const cacheFile = join(cacheDir, `statusline-${safeSid}.json`);
  // Rewriting an unchanged cache on every refresh costs a disk write that can stall under load.
  let { cache, changed } = loadStatuslineCache(cacheFile);
  for (const file of monthFilesSince(dir, nowMs - 31 * DAY_MS, nowMs)) {
    if (readNewRows(cache, file, safeSid)) changed = true;
  }
  const stats = { toolMs: cache.toolMs, slowKey: cache.slowKey, slowMs: cache.slowMs };
  if (!changed) return stats;
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    writeFileSync(cacheFile, JSON.stringify(cache), { mode: 0o600 });
  } catch {
    // A read-only state dir only costs speed.
  }
  return stats;
}

export function formatStatusline(input, stats) {
  const parts = [];
  const model = input?.model?.display_name;
  if (model) parts.push(model);
  const total = input?.cost?.total_duration_ms;
  const api = input?.cost?.total_api_duration_ms;
  if (typeof total === "number") {
    const inner = [];
    if (typeof api === "number") inner.push(`api ${formatMs(api)}`);
    inner.push(`tools ${formatMs(stats.toolMs)}`);
    parts.push(`${formatMs(total)} (${inner.join(" · ")})`);
  } else if (stats.toolMs > 0) {
    parts.push(`tools ${formatMs(stats.toolMs)}`);
  }
  if (stats.slowKey) parts.push(`slowest: ${stats.slowKey} ${formatMs(stats.slowMs)}`);
  const ctx = input?.context_window?.used_percentage;
  if (typeof ctx === "number") parts.push(`ctx ${Math.round(ctx)}%`);
  return parts.join(" · ");
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// ── guard list: the deployed entries that can block a call ──

/** Hook events whose entries can stop a tool call before it runs. */
const GUARD_EVENTS = ["PreToolUse", "PermissionRequest"];

function fileDigest(path) {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "missing";
  }
}

/**
 * The guard list, in a stable order: each blocking hook entry (event, matcher,
 * command, and a digest of every script it names), plus permission deny and
 * ask rules. Editing, adding, or removing any guard changes the list.
 */
function readSettings(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  try {
    return JSON.parse(text) ?? {};
  } catch {
    // A torn file must not hash like an empty one.
    return { unreadable: createHash("sha256").update(text).digest("hex") };
  }
}

/** Shell characters that can sit against a path with no space. */
const SHELL_PUNCTUATION = /[;()&<>|`]+/;

/** A command word as a path: quotes stripped, ~ and $HOME expanded. */
const asPath = (word, home) => word.replace(/^["']|["']$/g, "").replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, home);

const SCRIPT_EXTENSION = /\.(sh|mjs|js|py)$/;

const namesScript = (word) => SCRIPT_EXTENSION.test(word) || (word.includes("/") && fileDigest(word) !== "missing");

/** A quoted string, or a redirection operator with its target. */
const QUOTED_OR_REDIRECT = /(["'])((?:\\.|(?!\1)[^\\])*)\1|(?:&|\d*)(>>?[|&]?|<)\s*("[^"]*"|'[^']*'|[^\s;()&<>|`"']+)/g;

/**
 * The command without its redirection targets: a log that grows is no guard.
 * A script fed on stdin (`bash < guard.sh`) stays. Quoted text is stripped
 * inside its own quotes, so a quoted `>` never takes a word outside them.
 */
function withoutRedirects(command) {
  return command.replace(QUOTED_OR_REDIRECT, (_match, quote, body, operator, target) => {
    if (quote) return `${quote}${withoutRedirects(body)}${quote}`;
    return operator === "<" && SCRIPT_EXTENSION.test(target.replace(/["']$/, "")) ? ` ${target} ` : " ";
  });
}

/**
 * Every script a hook command names. A word with shell punctuation that is not
 * itself a file is read as its parts. Redirection targets are not scripts.
 */
function scriptPaths(command, home) {
  return withoutRedirects(command)
    .split(/\s+/)
    .flatMap((word) => {
      const whole = asPath(word, home);
      if (!SHELL_PUNCTUATION.test(word) || fileDigest(whole) !== "missing") return namesScript(whole) ? [whole] : [];
      return word
        .split(SHELL_PUNCTUATION)
        .map((part) => asPath(part, home))
        .filter(namesScript);
    });
}

/** JSON with sorted keys, so field order never changes the hash. */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value ?? null);
}

/** Every field of the hook (command, if, type, async, prompt, url, timeout, ...) plus a digest of each script it names. */
function hookEntry(event, matcher, hook, home) {
  const scripts = scriptPaths(String(hook?.command ?? ""), home).map(fileDigest);
  return ["hook", event, String(matcher ?? ""), stableJson(hook), scripts.join(",")].join("\u0000");
}

export function guardList(env = process.env) {
  const home = env.HOME || homedir();
  const settings = readSettings(env.AGENT_PERF_CLAUDE_SETTINGS || join(home, ".claude", "settings.json"));
  const entries = GUARD_EVENTS.flatMap((event) =>
    (settings.hooks?.[event] ?? []).flatMap((group) =>
      (group?.hooks ?? []).map((hook) => hookEntry(event, group?.matcher, hook, home)),
    ),
  );
  // Switches that turn guards off or skip prompts.
  entries.push(["switch", "disableAllHooks", String(settings.disableAllHooks ?? "")].join("\u0000"));
  entries.push(["switch", "defaultMode", String(settings.permissions?.defaultMode ?? "")].join("\u0000"));
  for (const kind of ["deny", "ask", "allow"]) {
    for (const rule of settings.permissions?.[kind] ?? []) entries.push(["perm", kind, String(rule)].join("\u0000"));
  }
  if (settings.unreadable) entries.push(["unreadable", settings.unreadable].join("\u0000"));
  return entries.sort();
}

/** Short sha256 of the sorted guard list. Holds no command text. */
export function guardsHash(env = process.env) {
  return createHash("sha256").update(guardList(env).join("\n")).digest("hex").slice(0, 16);
}

/** An attempt younger than this may still be running, so it is not counted as blocked yet. */
const IN_FLIGHT_MS = 10 * 60 * 1000;

/**
 * Main-thread blocked ÷ (main-thread calls that ran + main-thread blocked) × 100,
 * one decimal, so the result stays in 0..100. Null when there are no calls.
 */
export function blockedPct(report) {
  const total = report.calls + report.blocked;
  if (!total) return null;
  return Math.round((report.blocked / total) * 1000) / 10;
}

/** The bet measure: counts only, one number on the last line. Returns the exit code. */
export function blockedPctCommand(opts, write, warn, ctx = {}, env = process.env) {
  // Fixed scope: one named project, a day window, all main-thread calls.
  if (!opts.project || opts.all || opts.session) {
    warn("--blocked-pct needs --project NAME and no --all or --session");
    return 2;
  }
  if (opts.days !== undefined && !(/^[1-9][0-9]{0,3}$/.test(String(opts.days)) && Number(opts.days) <= 3650)) {
    warn("--days must be a whole number from 1 to 3650");
    return 2;
  }
  if (!opts.guardsHash) {
    warn("--blocked-pct needs --guards-hash HASH (see --print-guards-hash)");
    return 2;
  }
  if (opts.guardsHash !== guardsHash(env)) {
    warn("Refused: the guard list changed since the hash was frozen. No number printed.");
    return 3;
  }
  // A young attempt may still run; a denied one is final (see countBlocked).
  const runningSince = (ctx.nowMs ?? Date.now()) - IN_FLIGHT_MS;
  const full = buildReport(opts, ctx, { runningSince });
  const report = { calls: full.mainRanCalls, blocked: full.blocked };
  const pct = blockedPct(report);
  if (pct === null) {
    warn("No tool calls in scope. No number printed.");
    return 4;
  }
  write(`blocked ${report.blocked} of ${report.calls + report.blocked} calls`);
  write(pct.toFixed(1));
  return 0;
}

const USAGE = `Usage: agent-perf.mjs <command> [options]
  report [--project NAME | --all] [--days N] [--session ID|latest] [--json]
  report --project NAME [--days N] --blocked-pct --guards-hash HASH
  report --print-guards-hash
  brief [--project NAME] [--startup]
  statusline              (reads Claude Code status-line JSON on stdin)
  turn --session ID [--stopped] [--json]`;

const writeOut = (line) => process.stdout.write(`${line}\n`);
const writeErr = (line) => process.stderr.write(`${line}\n`);

function reportCommand(opts) {
  if (opts.printGuardsHash) {
    writeOut(guardsHash());
    return 0;
  }
  if (opts.blockedPct) return blockedPctCommand(opts, writeOut, writeErr);
  const report = buildReport(opts, undefined, {
    runningSince: Date.now() - IN_FLIGHT_MS,
    findRan: (calls) => ranInViewer(calls),
  });
  writeOut(opts.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return 0;
}

function briefCommand(opts) {
  const brief = buildBrief(opts);
  if (brief) writeOut(brief);
  return 0;
}

/** Claude Code's status-line JSON from stdin; an empty object when it does not parse. */
function statuslineInput() {
  try {
    return JSON.parse(readStdin() || "{}");
  } catch {
    return {};
  }
}

function statuslineCommand() {
  const input = statuslineInput();
  let stats = { toolMs: 0, slowKey: null, slowMs: 0 };
  try {
    if (input.session_id) stats = sessionStats(input.session_id);
  } catch {
    // The status line must always print something.
  }
  writeOut(formatStatusline(input, stats));
  return 0;
}

function turnCommand(opts) {
  if (!opts.session) {
    writeErr("turn needs --session ID");
    return 2;
  }
  const turn = buildTurn(opts.session, { stopped: opts.stopped === true });
  if (opts.json) {
    writeOut(JSON.stringify(turn));
    return 0;
  }
  const steps = turn.slowest.map((s) => `${s.key} ${formatMs(s.ms)}`).join(", ") || "none";
  writeOut(`This turn: ${formatMs(turn.toolMs)} of tool time over ${turn.calls} calls. Slowest: ${steps}.`);
  return 0;
}

const COMMANDS = new Map([
  ["report", reportCommand],
  ["brief", briefCommand],
  ["statusline", statuslineCommand],
  ["turn", turnCommand],
]);

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const command = opts._[0];
  // Else `--days --blocked-pct` reads the next flag as the value and prints a full report.
  if (argv.some((arg, i) => arg === "--days" && (argv[i + 1] ?? "--").startsWith("--"))) {
    writeErr("--days needs a value");
    return 2;
  }
  const run = COMMANDS.get(command);
  if (run) return run(opts);
  writeErr(USAGE);
  return command === "help" || command === "--help" ? 0 : 2;
}

function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = main();
}

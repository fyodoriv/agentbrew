#!/usr/bin/env node
// Decides whether the stuck-session watch has anything to look at, so an Orca
// automation starts a model only then. See docs/stuck-watch-precheck.md.
//
// Exit 10: skip the run. Any other exit: run it. Every error runs it too, so a
// broken check can never hide a stuck session.
//
// With --list it prints the stuck agents for a person instead, and writes nothing.
import { execFile } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, loadavg } from "node:os";
import { basename, dirname, join } from "node:path";
import { load } from "js-yaml";

const SKIP = 10;
const LOAD_LIMIT = 40;
// The same unchanged signal starts the model again only after this long.
const REPEAT_MS = 60 * 60_000;
const FINISHED = new Set(["succeeded", "failed", "stopped"]);
// These sessions wait for a person, so a nudge cannot help them.
const QUIET = new Set(["blocked", "waiting"]);
const KNOWN = new Set([...QUIET, "working", "done"]);
// Orca skips the run when a precheck times out (60 s), so give up before that.
const DEADLINE_MS = Number(process.env.STUCK_WATCH_DEADLINE_MS ?? 50_000);
const WORKER_PAGES = 20;

const env = process.env;
const home = homedir();
const settings = readSettings();
const WORKING_MS = watchMinutes("stuckWorkingMinutes", 15) * 60_000;
const BACKGROUND_MS = watchMinutes("stuckBackgroundMinutes", 180) * 60_000;
const statePath = join(home, ".config", "agentbrew", "stuck-watch.json");
const orca = env.STUCK_WATCH_ORCA || join(home, ".local", "bin", "orca");
const dashboard = env.STUCK_WATCH_DASHBOARD || join(home, "apps/tooling/dotfiles/bin/dotfiles-mac-dashboard");

const heavyRun = env.STUCK_WATCH_HEAVY_RUN || join(home, "apps/tooling/dotfiles/bin/heavy-run");
const heavyRunDir = env.HEAVY_RUN_DIR || join(home, ".local", "state", "heavy-run");

function run(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 45_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      resolve({ error, stdout });
    });
  });
}

// Messages are fixed text: an answer from Orca can hold a session title.
class CheckError extends Error {}

async function orcaResult(args) {
  const { error, stdout } = await run(orca, [...args, "--json"]);
  const step = `orca ${args[0]} ${args[1]}`;
  if (error) throw new CheckError(`${step} failed`);
  let reply;
  try {
    reply = JSON.parse(stdout);
  } catch {
    throw new CheckError(`${step} gave an answer that is not JSON`);
  }
  if (!reply?.ok || !reply.result) throw new CheckError(`${step} returned no result`);
  return reply.result;
}

// Only the full record names the session of each worker.
async function listWorkers() {
  const workers = [];
  let cursor;
  for (let page = 0; page < WORKER_PAGES; page++) {
    const args = ["orchestration", "worker-list", "--full", "--limit", "100"];
    const result = await orcaResult(cursor ? [...args, "--cursor", cursor] : args);
    workers.push(...result.workers);
    cursor = result.page?.nextCursor;
    if (!cursor) return workers;
  }
  // The newest dispatches come first. A session this old is still checked as a session.
  console.log(`note: only the newest ${workers.length} dispatches were checked`);
  return workers;
}

async function dashboardSignals() {
  // A machine without the dashboards has nothing for the watch to restart.
  if (!existsSync(dashboard)) return [];
  const { error, stdout } = await run(dashboard, ["check"]);
  return error ? [`dashboard:${stdout.trim() || "check failed"}`] : [];
}

const hasBackground = (agent) =>
  agent.state === "working" && agent.children?.some((child) => child.state === "working");

// `!(… < …)` so a missing time counts as old.
const isOld = (agent, now) => !(now - agent.updatedAt < (hasBackground(agent) ? BACKGROUND_MS : WORKING_MS));

function needsLook(agent, now) {
  if (!KNOWN.has(agent.state)) return true;
  return agent.state === "working" && isOld(agent, now);
}

function workerNeedsLook(worker, agent, now) {
  if (worker.projection?.liveness?.verdict !== "live" || !agent) return true;
  return !QUIET.has(agent.state) && isOld(agent, now);
}

async function sessionSignals(now) {
  const [ps, workers] = await Promise.all([
    orcaResult(["worktree", "ps", "--since", "1d", "--limit", "500"]),
    listWorkers(),
  ]);
  if (ps.truncated) throw new CheckError("the worktree list is truncated");

  const agents = ps.worktrees.flatMap((tree) => tree.agents);
  const signals = agents
    .filter((agent) => needsLook(agent, now))
    .map((agent) => `agent:${agent.paneKey}:${agent.updatedAt}`);
  const sessions = new Map(agents.map((agent) => [`structured:${agent.orcaSessionId}`, agent]));
  for (const worker of workers) {
    if (FINISHED.has(worker.workerState)) continue;
    const agent = sessions.get(worker.resource?.endpointIncarnation);
    // The time of the last progress: a worker that recovers and stalls again is new.
    if (workerNeedsLook(worker, agent, now)) signals.push(`worker:${worker.dispatchId}:${agent?.updatedAt ?? 0}`);
  }
  return signals;
}

function readState() {
  try {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    return state && typeof state === "object" ? state : {};
  } catch {
    return {};
  }
}

const dryRun = process.argv.includes("--dry-run");

const LOG_LIMIT = 512 * 1024;

const logPath = join(dirname(statePath), "stuck-watch.jsonl");

// Only the scheduled precheck replaces the log. Keep the original descriptor
// across rename so its offset tracks the first byte we have not copied yet.
function trimLog() {
  if (!(statSync(logPath, { throwIfNoEntry: false })?.size > LOG_LIMIT)) return;
  const temp = `${logPath}.${process.pid}.tmp`;
  const source = openSync(logPath, "r");
  try {
    const cutoff = Date.now() - 30 * 86400000;
    const recent = readFileSync(source, "utf8")
      .split("\n")
      .filter((line) => {
        try {
          return JSON.parse(line).time > cutoff;
        } catch {
          return false;
        }
      });
    writeFileSync(temp, recent.map((line) => `${line}\n`).join(""), { mode: 0o600 });
    copyAppends(source, temp);
    renameSync(temp, logPath);
    // Catch appends between the last read and rename. New opens now use logPath.
    copyAppends(source, logPath);
  } finally {
    closeSync(source);
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function copyAppends(source, destination) {
  const tail = readFileSync(source);
  if (tail.length) appendFileSync(destination, tail);
}

function record(decision, signals, error = false) {
  if (dryRun) return;
  const counts = { load: 0, dashboard: 0, agent: 0, worker: 0 };
  for (const signal of signals) counts[signal.split(":", 1)[0]]++;
  const row = { time: Date.now(), decision, ...counts, ...(error && { error: true }) };
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const fd = openSync(logPath, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(row)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    console.error("could not write the watch decision");
  }
}

async function decide() {
  const now = Date.now();
  const load = Number(env.STUCK_WATCH_LOAD ?? loadavg()[1]);
  const [sessions, pages] = await Promise.all([sessionSignals(now), dashboardSignals()]);
  const signals = [...(load > LOAD_LIMIT ? ["load"] : []), ...pages, ...sessions];

  // Entries leave by age only, so load that moves around the limit does not
  // start a run at every crossing.
  const state = Object.fromEntries(
    // A time in the future means the clock went back: drop it.
    Object.entries(readState()).filter(([, at]) => now - at >= 0 && now - at < REPEAT_MS),
  );
  const due = signals.filter((signal) => !(signal in state));
  if (due.length === 0) {
    const why = signals.length ? `already looked at: ${signals.join(", ")}` : "nothing to look at";
    console.log(`skip: ${why}`);
    record("skip", signals);
    return SKIP;
  }
  console.log(`run: ${due.join(", ")}`);
  if (!dryRun) {
    // The run reads everything, so every current signal counts as looked at.
    for (const signal of signals) state[signal] = now;
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  }
  record("run", due);
  return 0;
}

function readSettings() {
  let text;
  try {
    text = readFileSync(join(home, ".config", "agentbrew", "state.yaml"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Cannot read state.yaml. Using the default stuck watch limits.");
    return {};
  }
  try {
    const value = load(text);
    if (value === undefined || value === null) return {};
    if (value && Object.getPrototypeOf(value) === Object.prototype) return value;
  } catch {
    // Parser errors can include saved content.
  }
  console.error("Cannot parse state.yaml as a YAML mapping. Using the default stuck watch limits.");
  return {};
}

// Undefined means unset. Null means the key is present but its value is invalid.
function readMinutes(key) {
  if (!Object.hasOwn(settings, key)) return undefined;
  const value = settings[key];
  const numeric = typeof value === "string" || typeof value === "number";
  return numeric && /^[1-9][0-9]{0,3}$/.test(String(value)) ? Number(value) : null;
}

function watchMinutes(key, fallback) {
  const minutes = readMinutes(key);
  if (minutes === undefined) return fallback;
  if (minutes !== null && minutes >= 5 && minutes <= 720) return minutes;
  console.error(`${key} must be 5 to 720 minutes. Using the default of ${fallback} minutes.`);
  return fallback;
}

const age = (since, now) => Math.floor((now - since) / 60_000);

// Orca gives the last message as one line, at most 200 characters. It is
// private: it is only matched here, never printed.
function agentReasons(agent, pr, now) {
  const said = typeof agent.lastAssistantMessage === "string" ? agent.lastAssistantMessage : "";
  const reasons = [];
  if (agent.state === "working" && isOld(agent, now)) {
    const quiet = Number.isFinite(agent.updatedAt) ? `${age(agent.updatedAt, now)} min` : "an unknown time";
    // A hung command stays visible; the row only says that something runs.
    const runs = hasBackground(agent);
    reasons.push(`working, no new output for ${quiet}${runs ? " (a background task still runs)" : ""}`);
  }
  const saysWaiting = /\bwaiting (?:for|on) (?:the )?(?:(?:PR|CI|checks?|review|merge)\b|#\d)/i.test(said);
  const waits = QUIET.has(agent.state) || (agent.state !== "working" && saysWaiting);
  if (waits && (pr?.state === "merged" || pr?.state === "closed")) {
    reasons.push(`waits on PR #${pr.number}, which is ${pr.state}`);
  }
  if (/\bBLOCKED [\w./-]*#\d+/.test(said)) reasons.push("shows a BLOCKED line");
  return reasons;
}

async function stuckAgents(now) {
  const ps = await orcaResult(["worktree", "ps", "--limit", "500"]);
  const maxDays = readMinutes("stuckMaxAgeDays") ?? 7;
  let old = 0;
  const rows = ps.worktrees.flatMap((tree) =>
    tree.agents.flatMap((agent) => {
      const reasons = agentReasons(agent, tree.linkedPR, now);
      if (reasons.length === 0) return [];
      // A missing time is not old: that agent stays listed.
      if (agent.updatedAt > 0 && now - agent.updatedAt > maxDays * 24 * 60 * 60_000) {
        old++;
        return [];
      }
      const where = [tree.repo, basename(tree.path ?? "")].filter(Boolean).join("/");
      return [`${agent.agentType ?? "agent"} in ${where}: ${reasons.join("; ")}`];
    }),
  );
  const notes = [];
  if (old) notes.push(`agents with no update for more than ${maxDays} days are not listed: ${old}`);
  if (ps.truncated) notes.push("the runner list is cut: some agents were not checked");
  return { rows, notes };
}

const QUEUE_ROW = /^queue \d+: pid=(\d+) .*\(waiting: (.*)\)$/;

// `--status` says what is queued. A ticket file is named <number>-<pid>, and its
// age is how long that run has waited.
async function stuckChecks(now) {
  const { error, stdout } = await run(heavyRun, ["--status"]);
  if (error) throw new CheckError("heavy-run --status failed");
  // A format this script does not know must not read as "nothing is queued".
  const lines = stdout.split("\n");
  const known =
    /^(?:free: \d+\/\d+ slots|busy: \d+\/\d+ slots|exclusive: )/.test(stdout) &&
    lines.every((line) => !line.startsWith("queue ") || QUEUE_ROW.test(line));
  if (!known) throw new CheckError("heavy-run --status has an unknown format");
  const limit = readMinutes("stuckQueuedMinutes") ?? 60;
  const queue = join(heavyRunDir, "queue");
  const queued = lines.map((line) => QUEUE_ROW.exec(line)).filter(Boolean);
  const tickets = queued.length ? readdirSync(queue) : [];
  const rows = queued.flatMap(([, pid, why]) => {
    const ticket = tickets.find((name) => /^\d+-\d+$/.test(name) && name.endsWith(`-${pid}`));
    // A run that started since `--status` has no ticket left.
    const since = ticket && statSync(join(queue, ticket), { throwIfNoEntry: false })?.mtimeMs;
    if (!since || now - since < limit * 60_000) return [];
    return [`heavy-run pid ${pid}: queued for ${age(since, now)} min (${why})`];
  });
  return { rows, notes: [] };
}

async function list() {
  const now = Date.now();
  const sources = [
    ["agents", "runner not found: agents were not checked", orca, stuckAgents],
    ["heavy checks", "heavy-run not found: heavy checks were not checked", heavyRun, stuckChecks],
  ];
  const rows = [];
  const notes = [];
  let failed = false;
  for (const [name, missing, command, check] of sources) {
    if (!existsSync(command)) {
      notes.push(missing);
      continue;
    }
    try {
      const found = await check(now);
      rows.push(...found.rows);
      notes.push(...found.notes);
    } catch (error) {
      failed = true;
      notes.push(`${name} were not checked: ${error instanceof CheckError ? error.message : "the check failed"}`);
    }
  }
  // "Nothing is stuck" only when every source answered in full.
  const none = notes.length ? "nothing stuck in what was checked" : "nothing is stuck";
  console.log(rows.length ? `stuck: ${rows.length}\n${rows.map((row) => `- ${row}`).join("\n")}` : none);
  for (const note of notes) console.log(`note: ${note}`);
  return failed ? 1 : 0;
}

const listing = process.argv.includes("--list");

setTimeout(() => {
  console.log(listing ? "the check took too long: nothing was checked in full" : "run: the check took too long");
  if (!listing) record("run", [], true);
  process.exit(listing ? 1 : 0);
}, DEADLINE_MS).unref();

if (!listing && !dryRun && process.argv.includes("--scheduled")) {
  try {
    trimLog();
  } catch {
    console.error("could not trim the watch log");
  }
}

try {
  process.exitCode = listing ? await list() : await decide();
} catch (error) {
  console.log(`run: ${error instanceof CheckError ? error.message : "the check failed"}`);
  if (!listing) record("run", [], true);
  process.exitCode = 0;
}

#!/usr/bin/env node
// Decides whether the stuck-session watch has anything to look at, so an Orca
// automation starts a model only then. See docs/stuck-watch-precheck.md.
//
// Exit 10: skip the run. Any other exit: run it. Every error runs it too, so a
// broken check can never hide a stuck session.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, loadavg } from "node:os";
import { dirname, join } from "node:path";

const SKIP = 10;
const LOAD_LIMIT = 40;
const STALE_MS = 15 * 60_000;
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
const statePath = join(home, ".config", "agentbrew", "stuck-watch.json");
const orca = env.STUCK_WATCH_ORCA || join(home, ".local", "bin", "orca");
const dashboard = env.STUCK_WATCH_DASHBOARD || join(home, "apps/tooling/dotfiles/bin/dotfiles-mac-dashboard");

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

// `!(… < …)` so a missing time counts as old.
const isOld = (agent, now) => !(now - agent.updatedAt < STALE_MS);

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

async function decide(dryRun) {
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
    return SKIP;
  }
  console.log(`run: ${due.join(", ")}`);
  if (!dryRun) {
    // The run reads everything, so every current signal counts as looked at.
    for (const signal of signals) state[signal] = now;
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  }
  return 0;
}

setTimeout(() => {
  console.log("run: the check took too long");
  process.exit(0);
}, DEADLINE_MS).unref();

try {
  process.exitCode = await decide(process.argv.includes("--dry-run"));
} catch (error) {
  console.log(`run: ${error instanceof CheckError ? error.message : "the check failed"}`);
  process.exitCode = 0;
}

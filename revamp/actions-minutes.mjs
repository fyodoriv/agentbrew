#!/usr/bin/env node
// Warn before the free GitHub Actions minutes run out (#2531). Part of the
// daily report: see METRICS.md, "Daily report checks".
//
//   node revamp/actions-minutes.mjs [--free 2000] [--days 3] [--store FILE] [--now ISO] [--names]
//     Reads the job times of every repo you own through `gh api`. Prints the
//     billed minutes of private repos this month, the forecast for the end of
//     the month, and the job minutes per day of public repos. Private repos print
//     as "private repo 1", "private repo 2"; --names prints their names.
//   node revamp/actions-minutes.mjs --replay FILE [--free 2000]
//     Reads recorded jobs instead of GitHub, one step per hour, and prints the
//     first warning.
//
// Count rules: each job rounds up to a full minute, Windows counts twice, macOS
// ten times, self-hosted is free. Warnings: the private forecast is above 80% of
// the free minutes, or one public repo used over half of the 20 job slots for a
// day (14,400 job minutes).
//
// Exit codes: 0 no warning, 1 warning, 2 GitHub could not be read (never 0
// minutes), 64 bad argument.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const SHARE_WARN = 0.8;
const SLOT_WARN = 10 * 24 * 60; // half of 20 slots over one day, in job minutes
const RECENT_DAYS = 3;
const RATE = { linux: 1, windows: 2, macos: 10, "self-hosted": 0 };
const RUN_CAP = 1000; // GitHub lists at most this many runs per query
const PARALLEL = 4;
const NO_JOBS = new Set(["skipped", "startup_failure", "action_required"]);

const iso = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const day = (ms) => iso(ms).slice(0, 10);
const dayStart = (ms) => Math.floor(ms / DAY) * DAY;
const monthStart = (ms) => Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), 1);
const monthEnd = (ms) => Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth() + 1, 1);
const fmt = (n) => Math.round(n).toLocaleString("en-US");

function osOf(job) {
  const labels = (job.labels ?? []).join(" ").toLowerCase();
  const group = job.runner_group_name;
  if (labels.includes("self-hosted") || (group && group !== "GitHub Actions")) return "self-hosted";
  if (labels.includes("macos")) return "macos";
  return labels.includes("windows") ? "windows" : "linux";
}

export function billedMinutes(job) {
  return Math.max(1, Math.ceil((job.end - job.start) / MINUTE)) * RATE[job.os];
}

function top(jobs, key, weight) {
  const sums = new Map();
  for (const j of jobs) sums.set(key(j), (sums.get(key(j)) ?? 0) + weight(j));
  return [...sums].sort((a, b) => b[1] - a[1])[0];
}

const sum = (jobs, weight) => jobs.reduce((total, j) => total + weight(j), 0);

// A job counted by its run's duration (atLeast) can only count too low.
const floor = (list) => (list.some((j) => j.atLeast) ? "at least " : "");

// jobs: {repo, private, workflow, name, os, start, end, atLeast?}, times in ms.
export function report(jobs, { now, free = 2000, days = RECENT_DAYS, names = false }) {
  const lines = [];
  const warnings = [];
  const from = monthStart(now);
  const paid = jobs.filter((j) => j.private && j.start >= from && j.end <= now && billedMinutes(j) > 0);
  const elapsed = Math.max(1, (now - from) / DAY);
  const left = (monthEnd(now) - now) / DAY;
  // The faster of the month's pace and the last three days' pace: a changed
  // workflow shows within hours, and a quiet week does not hide the month.
  const forecast = (list) => {
    const used = sum(list, billedMinutes);
    const recent = sum(
      list.filter((j) => j.start >= now - RECENT_DAYS * DAY),
      billedMinutes,
    );
    return { used, end: used + Math.max(used / elapsed, recent / Math.min(elapsed, RECENT_DAYS)) * left };
  };
  const all = forecast(paid);
  lines.push(
    `Private repos, ${day(now).slice(0, 7)}: ${floor(paid)}${fmt(all.used)} billed minutes of ${fmt(free)} free; forecast ${fmt(all.end)} at month end.`,
  );
  const privates = [...new Set(paid.map((j) => j.repo))].sort();
  // The report can be shared, so a private repo name prints only on request.
  const label = (repo) => (names ? repo : `private repo ${privates.indexOf(repo) + 1}`);
  for (const repo of privates) {
    const one = forecast(paid.filter((j) => j.repo === repo));
    lines.push(`  ${label(repo)}: ${fmt(one.used)} used, forecast ${fmt(one.end)}`);
  }
  if (all.end > free * SHARE_WARN) {
    const [name, minutes] = top(paid, (j) => `${label(j.repo)} "${j.workflow}"`, billedMinutes);
    warnings.push(
      `WARNING: private repos are forecast to use ${fmt(all.end)} of ${fmt(free)} free minutes (limit ${SHARE_WARN * 100}%). Most: ${name}, ${fmt(minutes)} minutes this month.`,
    );
  }

  // Job minutes inside one window: what the job held a slot for.
  const windows = [["last 24 h", now - DAY, now]];
  for (let d = 0; d < days; d++) {
    const start = dayStart(now) - d * DAY;
    windows.push([day(start), start, Math.min(start + DAY, now)]);
  }
  const hosted = jobs.filter((j) => !j.private && j.os !== "self-hosted");
  const inside = (from_, to) => (j) => Math.max(0, Math.min(j.end, to) - Math.max(j.start, from_)) / MINUTE;
  lines.push("Public repos, job minutes per day (20 slots hold 28,800):");
  for (const repo of [...new Set(hosted.map((j) => j.repo))].sort()) {
    const mine = hosted.filter((j) => j.repo === repo);
    const sums = windows.map(([label, a, b]) => ({ label, a, b, minutes: sum(mine, inside(a, b)) }));
    if (sums.every((w) => w.minutes === 0)) continue;
    lines.push(`  ${repo}: ${floor(mine)}${sums.map((w) => `${w.label} ${fmt(w.minutes)}`).join(", ")}`);
    const worst = [...sums].sort((a, b) => b.minutes - a.minutes)[0];
    if (worst.minutes <= SLOT_WARN) continue;
    const [name, minutes] = top(mine, (j) => `"${j.workflow} / ${j.name}"`, inside(worst.a, worst.b));
    warnings.push(
      `WARNING: ${repo} used ${fmt(worst.minutes)} job minutes (${worst.label}), over half of the 20 slots for a day. Most: job ${name}, ${fmt(minutes)} minutes.`,
    );
  }
  return { lines, warnings };
}

// ---- GitHub ---------------------------------------------------------------
let calls = 0;
async function gh(args, input) {
  calls++;
  const child = run("gh", ["api", ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  if (input !== undefined) child.child.stdin.end(input);
  return JSON.parse((await child).stdout);
}

async function pool(items, work) {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      try {
        await work(items[next++]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: PARALLEL }, worker));
  const bad = results.find((r) => r.status === "rejected");
  if (bad) throw bad.reason;
}

async function listRepos() {
  const repos = [];
  for (let page = 1; ; page++) {
    const batch = await gh([
      "-X",
      "GET",
      "user/repos",
      "-f",
      "affiliation=owner",
      "-f",
      "per_page=100",
      "-f",
      `page=${page}`,
    ]);
    repos.push(...batch.filter((r) => r.private || !r.archived));
    if (batch.length < 100) return repos;
  }
}

// Runs created in [from, to]. A range over GitHub's cap is split in two.
async function listRuns(repo, from, to) {
  const runs = [];
  for (let page = 1; ; page++) {
    const body = await gh([
      "-X",
      "GET",
      `repos/${repo}/actions/runs`,
      "-f",
      `created=${iso(from)}..${iso(to)}`,
      "-f",
      "per_page=100",
      "-f",
      `page=${page}`,
    ]);
    if (body.total_count > RUN_CAP) {
      if (to - from < MINUTE) throw new Error(`one repo has over ${RUN_CAP} runs in one minute`);
      const mid = dayStart(from) === from && to - from > DAY ? from + DAY : Math.floor((from + to) / 2000) * 1000;
      return [...(await listRuns(repo, from, mid - 1000)), ...(await listRuns(repo, mid, to))];
    }
    runs.push(...body.workflow_runs);
    if (body.workflow_runs.length < 100) return runs;
  }
}

// One stored job: [name, os, start, end]. A fifth value, true, marks a row read
// from the run's duration instead of its job list; it is never stored. A job with no runner or no end is left out.
function row(name, os, startedAt, completedAt) {
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? [name, os, start, Math.max(start, end)] : null;
}

async function listedJobs(repo, id) {
  const rows = new Map();
  for (let page = 1; ; page++) {
    const body = await gh([
      "-X",
      "GET",
      `repos/${repo}/actions/runs/${id}/jobs`,
      "-f",
      "filter=all",
      "-f",
      "per_page=100",
      "-f",
      `page=${page}`,
    ]);
    for (const j of body.jobs) {
      if (j.conclusion === "skipped" || !j.runner_id) continue;
      const one = row(j.name, osOf(j), j.started_at, j.completed_at);
      // A partial re-run lists the jobs it kept again, with the same times.
      if (one) rows.set(one.join("\t"), one);
    }
    if (body.jobs.length < 100) return [...rows.values()];
  }
}

async function restJobs(repo, r) {
  try {
    return await listedJobs(repo, r.id);
  } catch (error) {
    // Some finished runs answer the job list with a server error every time (#1690).
    if (!/HTTP 5\d\d/.test(String(error.stderr))) throw error;
    const timing = await gh([`repos/${repo}/actions/runs/${r.id}/timing`]);
    const start = Date.parse(r.run_started_at);
    const ms = timing.run_duration_ms;
    return ms > 0 ? [["(job list unreadable)", "linux", start, start + ms, true]] : [];
  }
}

const SUITES = `query($ids:[ID!]!){nodes(ids:$ids){... on CheckSuite{id checkRuns(first:50,filterBy:{checkType:ALL}){
pageInfo{hasNextPage} nodes{name conclusion startedAt completedAt}}}}}`;

// Public runs cost no minutes, so only their times matter: GraphQL gives the
// jobs of 100 runs in one call. It has no runner labels.
async function suiteJobs(repo, runs, keep) {
  for (let i = 0; i < runs.length; i += 100) {
    const batch = runs.slice(i, i + 100);
    const body = await gh(
      ["graphql", "--input", "-"],
      JSON.stringify({ query: SUITES, variables: { ids: batch.map((r) => r.check_suite_node_id) } }),
    );
    const suites = new Map(body.data.nodes.filter(Boolean).map((n) => [n.id, n.checkRuns]));
    for (const r of batch) {
      const found = suites.get(r.check_suite_node_id);
      if (!found || found.pageInfo.hasNextPage) keep(r, await restJobs(repo, r));
      else
        keep(
          r,
          found.nodes
            .filter((n) => n.conclusion !== "SKIPPED")
            .map((n) => row(n.name, "linux", n.startedAt, n.completedAt))
            .filter(Boolean),
        );
    }
  }
}

function readStore(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf-8"));
    return data.version === 1 ? data.runs : {};
  } catch {
    return {};
  }
}

function writeStore(file, runs) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.new`, JSON.stringify({ version: 1, runs }), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

// Job times of finished runs never change, so the store keeps them by run id
// and attempt. An unfinished run is read every time.
async function readGitHub({ now, days, store }) {
  const saved = readStore(store);
  const listed = {};
  const jobs = [];
  let complete = false;
  try {
    for (const repo of await listRepos()) {
      const from = repo.private ? monthStart(now) : dayStart(now) - (days - 1) * DAY;
      const runs = (await listRuns(repo.full_name, Math.min(from, now - DAY), now)).filter(
        (r) => !NO_JOBS.has(r.conclusion),
      );
      const keep = (r, rows) => {
        // One server error must not fix a low number for the month: read it again.
        if (r.status === "completed" && !rows.some((x) => x[4])) listed[`${r.id}.${r.run_attempt}`] = rows;
        for (const [name, os, start, end, atLeast] of rows)
          jobs.push({ repo: repo.full_name, private: repo.private, workflow: r.name, name, os, start, end, atLeast });
      };
      const unread = [];
      for (const r of runs) {
        const rows = saved[`${r.id}.${r.run_attempt}`];
        if (rows) keep(r, rows);
        else unread.push(r);
      }
      if (repo.private) await pool(unread, async (r) => keep(r, await restJobs(repo.full_name, r)));
      else await suiteJobs(repo.full_name, unread, keep);
    }
    complete = true;
  } finally {
    // A failed read keeps what was read; a full read also drops old runs.
    writeStore(store, complete ? listed : { ...saved, ...listed });
  }
  return jobs;
}

// ---- recorded data --------------------------------------------------------
// {repos: [{name, private, runs: [{workflow, jobs: [{name, labels, started_at,
// minutes, times?, every_minutes?}]}]}]}
function recorded(file) {
  const data = JSON.parse(readFileSync(file, "utf-8"));
  return data.repos.flatMap((repo) =>
    repo.runs.flatMap((r) =>
      r.jobs.flatMap((j) =>
        Array.from({ length: j.times ?? 1 }, (_, i) => {
          const start = Date.parse(j.started_at) + i * (j.every_minutes ?? 0) * MINUTE;
          const end = start + j.minutes * MINUTE;
          return {
            repo: repo.name,
            private: repo.private,
            workflow: r.workflow,
            name: j.name,
            os: osOf(j),
            start,
            end,
          };
        }),
      ),
    ),
  );
}

function replay(file, { free, names }) {
  const jobs = recorded(file);
  const first = Math.min(...jobs.map((j) => j.start));
  const last = Math.max(...jobs.map((j) => j.end)) + DAY;
  for (let now = dayStart(first) + HOUR; now <= last; now += HOUR) {
    const seen = jobs.filter((j) => j.end <= now);
    const { warnings } = report(seen, { now, free, names });
    if (warnings.length) {
      console.log([`First warning: ${iso(now)}`, ...warnings].join("\n"));
      return 1;
    }
  }
  console.log("First warning: none");
  return 0;
}

// ---- command --------------------------------------------------------------
function parse(argv) {
  const options = {
    free: 2000,
    days: RECENT_DAYS,
    now: Date.now(),
    store: join(homedir(), ".cache", "revamp", "actions-jobs.json"),
    replay: "",
    names: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--names") {
      options.names = true;
      continue;
    }
    const key = argv[i].replace(/^--/, "");
    const value = argv[++i];
    if (!argv[i - 1].startsWith("--") || !(key in options) || value === undefined) return null;
    if (key === "now") options.now = Date.parse(value);
    else options[key] = key === "free" || key === "days" ? Number(value) : value;
  }
  const whole = (n) => Number.isInteger(n) && n > 0;
  return whole(options.free) && whole(options.days) && Number.isFinite(options.now) ? options : null;
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (!options) {
    console.error(
      "usage: actions-minutes.mjs [--free N] [--days N] [--store FILE] [--now ISO] [--names] [--replay FILE]",
    );
    return 64;
  }
  if (options.replay) return replay(options.replay, options);
  const started = Date.now();
  const jobs = await readGitHub(options);
  const { lines, warnings } = report(jobs, options);
  console.log([...warnings, ...lines].join("\n"));
  console.log(`Read with ${calls} API calls in ${Math.round((Date.now() - started) / 1000)} s.`);
  return warnings.length ? 1 : 0;
}

// The command line of a failed call and gh's own text can hold a repo name:
// print neither.
function reason(error) {
  if (error.stderr === undefined) return error.name === "SyntaxError" ? "gh gave no JSON" : error.message;
  const status = String(error.stderr).match(/HTTP \d{3}/)?.[0];
  if (status) return `a gh call failed (${status})`;
  return error.killed ? "a gh call timed out" : "a gh call failed";
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`actions-minutes: cannot read the Actions usage after ${calls} API calls: ${reason(error)}`);
    process.exitCode = 2;
  },
);

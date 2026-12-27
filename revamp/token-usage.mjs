#!/usr/bin/env node
// S29. Keep archive data in this process. Cache only merge dates for one hour.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const day = 86400000;
const today = Date.parse(new Date().toISOString().slice(0, 10));
const date = (ago) => new Date(today - ago * day).toISOString().slice(0, 10);
const fields = ["inputTokens", "cacheCreationTokens", "cacheReadTokens", "outputTokens"];
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const sum = (values) => values.reduce((a, b) => a + b, 0);

// gh exits 1 when GraphQL lacks one entry, and still prints the rest. keepFailed reads that answer.
async function read(program, args, parse = JSON.parse, keepFailed = false) {
  try {
    const { stdout, stderr } = await run(program, args, { timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
    if (/stale/i.test(stderr)) return { stale: true };
    return parse(stdout);
  } catch (error) {
    try {
      return keepFailed ? parse(error.stdout) : null;
    } catch {
      return null;
    }
  }
}

function archive(report, days, end, ...extra) {
  const args = ["report", ...report, "--since", days, "--json", "--timezone", "UTC"];
  return read("agentsview", [...args, "--until", `${date(end)}T00:00:00Z`, ...extra]);
}

const publicHost = "github.com";
const github = (...args) => ["api", ...args, "--hostname", publicHost];

// GitHub lists at most 1,000 search rows, but total_count stays exact past that. So ask for the count only.
async function mergedCount(repo, { from, through }) {
  const query = `q=repo:${repo} is:pr is:merged merged:${from}..${through}`;
  const args = [...github("search/issues"), "--method", "GET", "-f", "per_page=1", "-f", query];
  const found = await read("gh", args);
  return found?.incomplete_results === false && count(found.total_count) ? found.total_count : null;
}

// A merge train takes a pull request as one commit and closes it. Its message says "Takes #N".
const takes = /\bTakes\s+#\d+(?:(?:\s*,)?(?:\s+and)?\s*#\d+)*/g;

async function namedByTrains(repo, { from, through }) {
  const args = [...github(`repos/${repo}/commits`), "--method", "GET", "--paginate", "-f", "per_page=100"];
  args.push("-f", `since=${from}T00:00:00Z`, "-f", `until=${through}T23:59:59Z`);
  args.push(
    "--jq",
    '.[] | select(.commit.message | test("Takes")) | [.commit.committer.date[:10], .commit.message] | @json',
  );
  const commits = await read("gh", args, (text) => text.split("\n").filter(Boolean).map(JSON.parse));
  if (!Array.isArray(commits)) return null;
  const first = new Map();
  for (const [day, message] of commits) {
    for (const [, n] of (message.match(takes)?.join(" ") ?? "").matchAll(/#(\d+)/g)) {
      if (!first.has(n) || day < first.get(n)) first.set(n, day);
    }
  }
  return first;
}

// The merge search already counts a merged one. Keep only the closed pull requests.
// A number without a pull request state makes the answer unknown: return the reason as text.
async function closedOnly(repo, named) {
  const [owner, name] = repo.split("/");
  const numbers = [...named.keys()];
  const days = [];
  for (let at = 0; at < numbers.length; at += 100) {
    const batch = numbers.slice(at, at + 100);
    const asks = batch.map((n) => `p${n}: issueOrPullRequest(number: ${n}) { ... on PullRequest { state } }`);
    const query = `query=query { repository(owner: "${owner}", name: "${name}") { ${asks.join(" ")} } }`;
    const answer = await read("gh", [...github("graphql"), "-f", query], JSON.parse, true);
    const found = answer?.data?.repository;
    if (!found) return "GitHub did not return the pull requests that train commits take.";
    const bad = batch.filter((n) => !found[`p${n}`]?.state).map((n) => `#${n}`);
    if (bad.length) return `A train commit takes ${bad.join(", ")}: GitHub returned no pull request for it.`;
    days.push(...batch.filter((n) => found[`p${n}`]?.state === "CLOSED").map((n) => named.get(n)));
  }
  return days;
}

/** Delivered pull requests of one repository in each range. Null or a reason when unknown. */
async function fetchDelivered(repo, ranges) {
  const froms = ranges.map((r) => r.from).sort();
  const throughs = ranges.map((r) => r.through).sort();
  const [merged, named] = await Promise.all([
    Promise.all(ranges.map((range) => mergedCount(repo, range))),
    namedByTrains(repo, { from: froms[0], through: throughs.at(-1) }),
  ]);
  const taken = named && merged.every(count) ? await closedOnly(repo, named) : null;
  if (!Array.isArray(taken)) return taken;
  return ranges.map(({ from, through }, i) => merged[i] + taken.filter((d) => d >= from && d <= through).length);
}

async function delivered(repo, ranges) {
  const dir = join(homedir(), ".cache", "agentbrew", "merge-counts-v1");
  const key = createHash("sha256")
    .update(JSON.stringify([repo, ranges, publicHost, date(0)]))
    .digest("hex");
  const file = join(dir, key);
  try {
    const { saved, counts } = JSON.parse(readFileSync(file, "utf8"));
    const age = Date.now() - saved;
    if (age >= 0 && age < 3600000 && counts.length === ranges.length && counts.every(count)) return counts;
  } catch {
    // A cold or damaged cache needs a fresh query.
  }
  const counts = await fetchDelivered(repo, ranges);
  if (!Array.isArray(counts)) return counts;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ saved: Date.now(), counts }), { mode: 0o600 });
  } catch {
    // A read-only cache still allows a fresh result.
  }
  return counts;
}

const publicNames = {
  agent: ["claude", "codex", "opencode", "cursor"],
  modelName: ["gpt-5", "gpt-5.2", "gpt-5.3-codex", "gpt-5.4", "gpt-5.5", "claude-opus-4-6", "claude-sonnet-4-6"],
};

function breakdown(rows, key, label, total) {
  const groups = new Map();
  for (const row of rows) {
    if (!Array.isArray(row[key])) return null;
    for (const item of row[key]) {
      if (!item?.[label] || !fields.every((f) => count(item[f]))) return null;
      const name = publicNames[label].find((known) => known === item[label]) ?? "other";
      groups.set(name, (groups.get(name) ?? 0) + sum(fields.map((f) => item[f])));
    }
  }
  return groups.size && sum([...groups.values()]) === total ? Object.fromEntries(groups) : null;
}

const partial = (r) => r?.planOnlySessions || r?.partlyCapturedSessions;

function tokens(usage, inside, end, warnings) {
  const rows = Array.isArray(usage?.daily) ? usage.daily.filter((r) => inside(r?.date)) : [];
  const days = new Set(rows.map((r) => r.date));
  const complete = Array.from({ length: 7 }, (_, i) => date(end + i + 1)).every((d) => days.has(d));
  if (usage?.stale || rows.length !== 7 || !complete) {
    warnings.push("The archive is stale or lacks one unique row per day this week.");
    return { total: null };
  }
  if (
    [usage, usage.sessionCounts, usage.totals, ...rows].some(partial) ||
    !rows.every((r) => fields.every((f) => count(r[f])))
  ) {
    warnings.push("The archive omitted sessions or has incomplete token counts.");
    return { total: null };
  }
  const kinds = Object.fromEntries(fields.map((f) => [f, sum(rows.map((r) => r[f]))]));
  const total = sum(Object.values(kinds));
  const agents = breakdown(rows, "agentBreakdowns", "agent", total);
  const models = breakdown(rows, "modelBreakdowns", "modelName", total);
  if (!agents || !models) {
    warnings.push("Agent or model totals are incomplete.");
    return { total: null };
  }
  return { ...kinds, total, agents, models };
}

// A day without a row is a real zero only when the archive counts 0 sessions on it.
async function isEmptyDay(day) {
  const args = ["report", "usage", "daily", "--since", day, "--json", "--timezone", "UTC", "--until", day];
  const usage = await read("agentsview", [...args, "--offline", "--no-sync"]);
  return (
    Boolean(usage) && ![usage, usage.sessionCounts, usage.totals].some(partial) && usage.sessionCounts?.total === 0
  );
}

async function addEmptyDays(usage) {
  if (usage?.stale || !Array.isArray(usage?.daily)) return usage;
  const seen = new Set(usage.daily.map((r) => r?.date));
  const missing = Array.from({ length: 14 }, (_, i) => date(i + 1)).filter((d) => !seen.has(d));
  const checked = await Promise.all(missing.map(isEmptyDay));
  const zero = Object.fromEntries(fields.map((f) => [f, 0]));
  const rows = missing
    .filter((_, i) => checked[i])
    .map((day) => ({ date: day, ...zero, agentBreakdowns: [], modelBreakdowns: [] }));
  return { ...usage, daily: [...usage.daily, ...rows] };
}

function countMerges(repos, i) {
  return repos.length && repos.every(Array.isArray) ? sum(repos.map((counts) => counts[i])) : null;
}

const mergeReasons = (counts) => [...new Set(counts.filter((c) => typeof c === "string"))];

function week(end, usage, stats, merged) {
  const from = date(end + 7);
  const through = date(end + 1);
  const inside = (d) => d >= from && d <= through;
  const warnings = [];
  const data = tokens(usage, inside, end, warnings);
  const calls = stats?.stale || partial(stats) ? null : stats?.tool_mix?.total_calls;
  if (stats?.stale) warnings.push("The tool archive may be stale.");
  if (!count(calls)) warnings.push("Tool counts are missing.");
  if (merged === null) warnings.push("Merge counts are missing. Check REVAMP_TOKEN_REPOS and gh access to each one.");
  if (merged === 0) warnings.push("No pull requests merged.");
  const meanContext =
    data.total !== null && count(calls) && calls > 0 ? (data.total - data.outputTokens) / calls : null;
  const tokensPerPR = warnings.length ? null : data.total / merged;
  return { from, through, ...data, calls: count(calls) ? calls : null, meanContext, merged, tokensPerPR, warnings };
}

// The default list, and the only names that a GitHub request may carry.
const publicRepos = ["fyodoriv/agentbrew", "fyodoriv/dotfiles", "fyodoriv/careerbrew", "tasksmd/tasks.md"];
const chosen = [...new Set(process.env.REVAMP_TOKEN_REPOS?.trim().split(/\s+/).filter(Boolean))];
const repos = chosen.length ? chosen : publicRepos;
const turnReader = fileURLToPath(new URL("./turn-input.py", import.meta.url));
function mergeCounts(ranges) {
  const allowed = repos.every((repo) => publicRepos.includes(repo));
  return allowed ? Promise.all(repos.map((repo) => delivered(repo, ranges))) : [];
}

function readTurns(ranges, folders) {
  return read("python3", ["-I", turnReader, JSON.stringify({ ranges, folders }), ...publicNames.agent]);
}

async function weekly() {
  const ranges = [
    { from: date(7), through: date(1) },
    { from: date(14), through: date(8) },
  ];
  const [daily, recent, prior, counts, means] = await Promise.all([
    archive(["usage", "daily"], "14d", 0, "--breakdown", "--offline", "--no-sync"),
    archive(["stats"], "7d", 0),
    archive(["stats"], "7d", 7),
    mergeCounts(ranges),
    readTurns(ranges),
  ]);
  const usage = await addEmptyDays(daily);
  const weeks = [week(0, usage, recent, countMerges(counts, 0)), week(7, usage, prior, countMerges(counts, 1))];
  for (const [i, w] of weeks.entries()) {
    w.meanInputPerTurn = w.total === null ? null : (means?.[i]?.meanInputPerTurn ?? null);
    w.warnings.push(...mergeReasons(counts));
  }
  return weeks;
}

function interval(value) {
  const [from, through] = value.split("..");
  if (
    !/^\d{4}-\d\d-\d\d\.\.\d{4}-\d\d-\d\d$/.test(value) ||
    from > through ||
    [from, through].some((d) => new Date(d).toISOString().slice(0, 10) !== d)
  )
    throw new Error();
  return { from, through };
}

function options() {
  try {
    const { values: v } = parseArgs({
      options: {
        json: { type: "boolean" },
        baseline: { type: "string" },
        trial: { type: "string" },
        worker: { type: "string", multiple: true },
      },
    });
    if (!v.worker && v.baseline === undefined && v.trial === undefined) return { json: v.json };
    const ranges = [interval(v.baseline), interval(v.trial)];
    const folders = v.worker.map((p) => normalize(p).replace(/\/$/, ""));
    if (ranges[0].through >= ranges[1].from || !folders.every(isAbsolute)) throw new Error();
    return { json: v.json, ranges, folders };
  } catch {
    console.error(
      "Use --baseline and --trial with ordered YYYY-MM-DD..YYYY-MM-DD ranges and --worker /absolute/folder for each worker.",
    );
    process.exit(64);
  }
}

async function trial({ ranges, folders }) {
  const [counts, readings] = await Promise.all([mergeCounts(ranges), readTurns(ranges, folders)]);
  return ranges.map(({ from, through }, i) => {
    const warnings = [];
    const merged = countMerges(counts, i);
    const data = readings?.[i];
    if (through >= date(0)) warnings.push("Provisional: this UTC range has not ended.");
    if (!data) warnings.push("Worker turn readings are missing.");
    if (merged === null) warnings.push("Merge counts are missing.", ...mergeReasons(counts));
    const turns = data?.turns ?? null;
    return {
      from,
      through,
      turns,
      turnsByAgent: data?.turnsByAgent ?? null,
      meanInputPerTurn: data?.meanInputPerTurn ?? null,
      tokensPerTurn: data?.tokensPerTurn ?? null,
      merged,
      mergesPer1000Turns: turns && merged !== null ? (1000 * merged) / turns : null,
      warnings,
    };
  });
}

const args = options();
const weeks = args.ranges ? await trial(args) : await weekly();
if (args.json) console.log(JSON.stringify(weeks));
else {
  for (const w of weeks) {
    console.log(w.from, "through", w.through, "UTC");
    for (const [key, value] of Object.entries(w)) {
      if (!["from", "through", "warnings"].includes(key)) console.log(key, value ?? "unknown");
    }
    for (const message of w.warnings) console.log(message);
  }
}

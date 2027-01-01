#!/usr/bin/env node
// S29. Keep archive data in this process. Cache only merge dates for one hour.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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
async function read(program, args, parse = JSON.parse, keepFailed = false, options = {}) {
  const { deadline = Infinity, onError, until } = options;
  if (until) syncTime ??= finishedSync().catch(() => NaN);
  const finished = until ? await syncTime : NaN;
  const started = Date.now();
  const timeout = Math.min(120000, deadline - started);
  if (timeout <= 0) return null;
  try {
    const { stdout, stderr } = await run(program, args, { timeout, maxBuffer: 32 * 1024 * 1024 });
    if (/stale/i.test(stderr)) {
      if (!until || stderr.trim() !== "Archive results may be stale.") return { stale: true };
      if (!(finished > Date.parse(until) + syncMargin && finished <= started)) return { stale: true };
    }
    return parse(stdout);
  } catch (error) {
    onError?.(error.stderr?.split(/\r?\n/, 1)[0]);
    try {
      return keepFailed ? parse(error.stdout) : null;
    } catch {
      return null;
    }
  }
}

// Three hours covers the longest observed sync (9,414 seconds).
const syncMargin = 3 * 60 * 60 * 1000;
// Reports can trigger a sync. Share one lookup per script process before any report starts.
let syncTime;

async function finishedSync() {
  const options = { signal: AbortSignal.timeout(5000) };
  const daemon = await run("agentsview", ["daemon", "status"], options);
  const first = daemon.stdout.split(/\r?\n/, 1)[0];
  const address = /^agentsview running at (http:\/\/127\.0\.0\.1:\d{1,5})$/.exec(first)?.[1];
  if (!address) return NaN;
  const url = `${address}/api/v1/sync/status`;
  const { stdout } = await run("curl", ["-q", "--noproxy", "*", "-fsS", "-w", "%{http_code}", url], options);
  if (!stdout.endsWith("200")) return NaN;
  const { archive_stale, last_sync } = JSON.parse(stdout.slice(0, -3));
  const timestamp = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
  if (archive_stale !== false || typeof last_sync !== "string" || !timestamp.test(last_sync)) return NaN;
  const day = last_sync.slice(0, 10);
  if (!new Date(day).toISOString().startsWith(day)) return NaN;
  return Date.parse(last_sync);
}

function archive(report, days, end, ...extra) {
  const args = ["report", ...report, "--since", days, "--json", "--timezone", "UTC"];
  const until = `${date(end)}T00:00:00Z`;
  return read("agentsview", [...args, "--until", until, ...extra], JSON.parse, false, { until });
}

const publicHost = "github.com";
const github = (...args) => ["api", ...args, "--hostname", publicHost];

// One queue per export. Commit and GraphQL reads can overlap the search wait.
function exportBudget() {
  const deadline = Date.now() + 300000;
  const waits = new AbortController();
  let queue = Promise.resolve();
  let quota;
  let reason;
  const fail = (message) => {
    reason ??= message;
    waits.abort();
    return null;
  };
  const gh = (args, parse, keepFailed, onError) => read("gh", args, parse, keepFailed, { deadline, onError });
  const limit = async () => (await gh(github("rate_limit")))?.resources?.search;

  async function waitForReset(reset) {
    const wait = Math.max(1000, reset * 1000 - Date.now());
    if (Date.now() + wait >= deadline) return fail("search limit exceeds export deadline");
    const seconds = Math.ceil(wait / 1000);
    console.error(`GitHub search limit. Waiting ${seconds} ${seconds === 1 ? "second" : "seconds"}.`);
    try {
      await sleep(wait, undefined, { signal: waits.signal });
    } catch (error) {
      if (error.name !== "AbortError") throw error;
    }
  }

  async function reserve() {
    while (!reason && Date.now() < deadline) {
      quota ??= await limit();
      if (reason) return false;
      if (!count(quota?.remaining) || !count(quota.reset)) return fail("search limit unknown");
      if (quota.remaining > 0) {
        quota.remaining--;
        return true;
      }
      await waitForReset(quota.reset);
      quota = undefined;
    }
    return false;
  }

  async function page(args, context) {
    while (await reserve()) {
      // A fresh window starts on the first search. Recheck its reset at exhaustion.
      if (!quota.remaining) quota = undefined;
      let diagnostic;
      const result = await gh(args, JSON.parse, false, (line) => {
        diagnostic = line;
      });
      if (result) return result;
      // Other clients may have used the last request since we checked.
      quota = await limit();
      if (quota?.remaining !== 0) return fail(diagnostic ? `page failed for ${context}: ${diagnostic}` : "page failed");
    }
    return null;
  }

  return {
    gh,
    fail,
    search(args, context) {
      queue = queue.then(() => page(args, context));
      return queue;
    },
    get reason() {
      return Date.now() >= deadline ? "export deadline" : reason;
    },
  };
}

// Weekly reports need only total_count. Receipts also need every search row.
async function mergedCount(repo, { from, through }, numbers, budget) {
  const query = `q=repo:${repo} is:pr is:merged merged:${from}..${through}`;
  const args = [
    ...github("search/issues"),
    "--method",
    "GET",
    "-f",
    numbers ? "per_page=100" : "per_page=1",
    "-f",
    query,
  ];
  const search = (params) => (budget ? budget.search(params, `${repo} ${from}..${through}`) : read("gh", params));
  const found = await search(args);
  if (found?.incomplete_results !== false || !count(found.total_count)) {
    budget?.fail("page failed");
    return null;
  }
  const total = found.total_count;
  if (!numbers) return total;
  // GitHub caps search at 1,000 results. Split large windows on UTC days.
  if (total > 1000) {
    if (from === through) {
      budget.fail("search limit");
      return total;
    }
    const middle = Math.floor((Date.parse(from) + Date.parse(through)) / (2 * day)) * day;
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    const left = await mergedCount(repo, { from, through: iso(middle) }, numbers, budget);
    if (left === null || budget.reason) return total;
    const right = await mergedCount(repo, { from: iso(middle + day), through }, numbers, budget);
    if (right !== null && left + right !== total) budget.fail("count changed");
    return total;
  }
  await collectNumbers(args, found, numbers, budget, search);
  return total;
}

const validPr = (n) => count(n) && n > 0;

async function collectNumbers(args, found, numbers, budget, search) {
  const total = found.total_count;
  for (let page = 1; page <= Math.ceil(total / 100); page++) {
    const result = page === 1 ? found : await search([...args, "-f", `page=${page}`]);
    if (result?.incomplete_results !== false || !Array.isArray(result.items)) return budget.fail("page failed");
    if (result.total_count !== total) return budget.fail("count changed");
    if (result.items.length !== Math.min(100, total - (page - 1) * 100)) return budget.fail("page failed");
    for (const item of result.items) {
      if (!validPr(item?.number)) return budget.fail("page failed");
      numbers.push(item.number);
    }
  }
}

// A merge train takes a pull request as one commit and closes it. Its message says "Takes #N".
const takes = /\bTakes\s+#\d+(?:(?:\s*,)?(?:\s+and)?\s*#\d+)*/g;

async function namedByTrains(repo, { from, through }, gh, budget) {
  const args = [...github(`repos/${repo}/commits`), "--method", "GET", "--paginate", "-f", "per_page=100"];
  args.push("-f", `since=${from}T00:00:00Z`, "-f", `until=${through}T23:59:59Z`);
  args.push(
    "--jq",
    '.[] | select(.commit.message | test("Takes")) | [.commit.committer.date[:10], .commit.message, .sha, .parents[0].sha] | @json',
  );
  const commits = await gh(args, (text) => text.split("\n").filter(Boolean).map(JSON.parse));
  if (!Array.isArray(commits)) {
    budget?.fail("commit page failed");
    return null;
  }
  const first = new Map();
  for (const [day, message, commit, parent] of commits) {
    for (const [, n] of (message.match(takes)?.join(" ") ?? "").matchAll(/#(\d+)/g)) {
      const previous = first.get(n);
      if (!previous || day < previous.day) first.set(n, { day, pr: Number(n), commit, parent });
      else if (day === previous.day && previous.commit !== commit) previous.commit = null;
    }
  }
  return first;
}

// The merge search already counts a merged one. Keep only the closed pull requests.
// A number without a pull request state makes the answer unknown: return the reason as text.
async function closedOnly(repo, named, gh) {
  const [owner, name] = repo.split("/");
  const numbers = [...named.keys()];
  const closed = [];
  for (let at = 0; at < numbers.length; at += 100) {
    const batch = numbers.slice(at, at + 100);
    const asks = batch.map((n) => `p${n}: issueOrPullRequest(number: ${n}) { ... on PullRequest { state } }`);
    const query = `query=query { repository(owner: "${owner}", name: "${name}") { ${asks.join(" ")} } }`;
    const answer = await gh([...github("graphql"), "-f", query], JSON.parse, true);
    const found = answer?.data?.repository;
    if (!found) return "GitHub did not return the pull requests that train commits take.";
    const bad = batch.filter((n) => !found[`p${n}`]?.state).map((n) => `#${n}`);
    if (bad.length) return `A train commit takes ${bad.join(", ")}: GitHub returned no pull request for it.`;
    closed.push(...batch.filter((n) => found[`p${n}`]?.state === "CLOSED").map((n) => named.get(n)));
  }
  return closed;
}

/** Delivered pull requests of one repository in each range. Null or a reason when unknown. */
async function fetchDelivered(repo, ranges, changes, trainRanges = ranges, budget) {
  const gh = budget?.gh ?? ((...args) => read("gh", ...args));
  const numbers = changes && [];
  const froms = trainRanges.map((r) => r.from).sort();
  const throughs = trainRanges.map((r) => r.through).sort();
  const [merged, named] = await Promise.all([
    Promise.all(ranges.map((range) => mergedCount(repo, range, numbers, budget))),
    namedByTrains(repo, { from: froms[0], through: throughs.at(-1) }, gh, budget),
  ]);
  const taken = named && merged.every(count) ? await closedOnly(repo, named, gh) : null;
  if (!Array.isArray(taken)) {
    if (typeof taken === "string") budget?.fail(taken);
    return taken;
  }
  const counts = ranges.map(({ from, through }, i) => {
    const inside = taken.filter(({ day }) => day >= from && day <= through);
    if (changes) {
      for (const { pr, commit, parent } of inside) changes.push({ repo, pr, commit, parent });
    }
    return merged[i] + inside.length;
  });
  if (changes && !budget.reason) {
    if (numbers.length !== merged[0] || new Set(numbers).size !== numbers.length) budget.fail("count changed");
    else await integrations(repo, numbers, changes, budget);
  }
  return counts;
}

async function integrations(repo, numbers, changes, budget) {
  const [owner, name] = repo.split("/");
  for (let at = 0; at < numbers.length; at += 100) {
    const batch = numbers.slice(at, at + 100);
    const asks = batch.map(
      (n) => `p${n}: pullRequest(number: ${n}) { mergeCommit { oid parents(first: 1) { nodes { oid } } } }`,
    );
    const query = `query=query { repository(owner: "${owner}", name: "${name}") { ${asks.join(" ")} } }`;
    const answer = await budget.gh([...github("graphql"), "-f", query]);
    if (!answer?.data?.repository || answer.errors?.length) return budget.fail("integration page failed");
    for (const pr of batch) {
      const merge = answer?.data?.repository?.[`p${pr}`]?.mergeCommit;
      changes.push({ repo, pr, commit: merge?.oid, parent: merge?.parents?.nodes?.[0]?.oid });
    }
  }
}

// A joint branch gives several pull requests one commit. Mark them, so that a reader measures its
// diff once. Two first parents for one commit are damaged evidence.
function markShared(changes) {
  const first = new Map();
  for (const change of changes) {
    const key = `${change.repo}:${change.commit}`;
    const other = first.get(key);
    if (!other) first.set(key, change);
    else if (other.parent !== change.parent) return false;
    else other.shared_commit = change.shared_commit = true;
  }
  return true;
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
async function isEmptyDay(dayDate) {
  const args = ["report", "usage", "daily", "--since", dayDate, "--json", "--timezone", "UTC", "--until", dayDate];
  // The date-only report includes this day. Coverage ends at the next UTC midnight.
  const until = new Date(Date.parse(dayDate) + day).toISOString().replace(".000Z", "Z");
  const usage = await read("agentsview", [...args, "--offline", "--no-sync"], JSON.parse, false, { until });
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
const allowed = repos.every((repo) => publicRepos.includes(repo));
function mergeCounts(ranges) {
  return allowed ? Promise.all(repos.map((repo) => delivered(repo, ranges))) : [];
}

async function receipt(range) {
  const selected = allowed ? repos : [];
  const rows = selected.map(() => []);
  // A weekly receipt checks the preceding UTC week even when read later.
  const start = Date.parse(range.from);
  const trainRanges =
    Date.parse(range.through) - start === 6 * day
      ? [{ from: new Date(start - 7 * day).toISOString().slice(0, 10), through: range.through }]
      : [range];
  const budget = exportBudget();
  const counts = await Promise.all(
    selected.map((repo, i) => fetchDelivered(repo, [range], rows[i], trainRanges, budget)),
  );
  const merged = countMerges(counts, 0);
  const changes = rows.flat();
  const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
  const complete =
    !budget.reason &&
    merged === changes.length &&
    changes.every(({ pr, commit, parent }) => validPr(pr) && sha(commit) && sha(parent) && commit !== parent) &&
    new Set(changes.map(({ repo, pr }) => `${repo}:${pr}`)).size === merged &&
    markShared(changes);
  const result = { counter: "s29", ...range, repos: selected, merged, complete };
  return complete ? { ...result, changes } : { ...result, reason: budget.reason ?? "unreadable", changes: [] };
}

function readTurns(ranges, folders) {
  return read("python3", ["-I", turnReader, JSON.stringify({ ranges, folders }), ...publicNames.agent]);
}

// Give attribution its own timeout so a slow scan cannot discard turn means.
function readProjects(ranges) {
  if (!allowed) return null;
  const selected = repos.map((repo) => repo.split("/")[1]);
  return read("python3", ["-I", turnReader, JSON.stringify({ ranges, repos: selected })]);
}

function projectCounts({ total, tokensPerPR, merged }, projects) {
  const missing = { planTokensPerPR: null, otherShare: null, notKnownTokens: null };
  if (!projects) return { ...missing, planReason: "Project counts unavailable." };
  if (!count(total)) return missing;
  const { plan, other, unknown } = projects;
  if (![plan, other, unknown].every(count) || (plan + other + unknown - total) * 1000 > total) {
    return { ...missing, planReason: "Project counts disagree with the weekly total." };
  }
  // Any daily usage without a matching record is also unassigned.
  const notKnownTokens = Math.max(unknown, total - plan - other);
  const shares = { otherShare: total ? Math.min(other / total, 1) : 0, notKnownTokens };
  if (notKnownTokens * 10 > total) {
    return { planTokensPerPR: null, ...shares, planReason: "Project not known for more than 10% of tokens." };
  }
  return { planTokensPerPR: tokensPerPR === null ? null : Math.min(plan, total) / merged, ...shares };
}

function weeklyRanges() {
  return [
    { from: date(7), through: date(1) },
    { from: date(14), through: date(8) },
  ];
}

async function weekly() {
  const ranges = weeklyRanges();
  const [daily, recent, prior, counts, means, projects] = await Promise.all([
    archive(["usage", "daily"], "14d", 0, "--breakdown", "--offline", "--no-sync"),
    archive(["stats"], "7d", 0),
    archive(["stats"], "7d", 7),
    mergeCounts(ranges),
    readTurns(ranges),
    readProjects(ranges),
  ]);
  const usage = await addEmptyDays(daily);
  const weeks = [week(0, usage, recent, countMerges(counts, 0)), week(7, usage, prior, countMerges(counts, 1))];
  for (const [i, w] of weeks.entries()) {
    Object.assign(w, projectCounts(w, projects?.[i]));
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
        delivered: { type: "string" },
        baseline: { type: "string" },
        trial: { type: "string" },
        worker: { type: "string", multiple: true },
      },
    });
    if (v.delivered !== undefined) {
      if (v.worker || v.baseline !== undefined || v.trial !== undefined) throw new Error();
      return { delivered: interval(v.delivered) };
    }
    if (!v.worker && v.baseline === undefined && v.trial === undefined) return { json: v.json };
    const ranges = [interval(v.baseline), interval(v.trial)];
    const folders = v.worker.map((p) => normalize(p).replace(/\/$/, ""));
    if (ranges[0].through >= ranges[1].from || !folders.every(isAbsolute)) throw new Error();
    return { json: v.json, ranges, folders };
  } catch {
    console.error(
      "Use --delivered YYYY-MM-DD..YYYY-MM-DD or --baseline and --trial with ordered YYYY-MM-DD..YYYY-MM-DD ranges and --worker /absolute/folder for each worker.",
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
const weeks = args.delivered ? await receipt(args.delivered) : args.ranges ? await trial(args) : await weekly();
if (args.json || args.delivered) console.log(JSON.stringify(weeks));
else {
  for (const w of weeks) {
    console.log(w.from, "through", w.through, "UTC");
    for (const [key, value] of Object.entries(w)) {
      if (!["from", "through", "warnings"].includes(key)) console.log(key, value ?? "unknown");
    }
    for (const message of w.warnings) console.log(message);
  }
}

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

async function read(program, args) {
  try {
    const { stdout, stderr } = await run(program, args, { timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
    if (/stale/i.test(stderr)) return { stale: true };
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function archive(report, days, end, ...extra) {
  const args = ["report", ...report, "--since", days, "--json", "--timezone", "UTC"];
  return read("agentsview", [...args, "--until", `${date(end)}T00:00:00Z`, ...extra]);
}

function validDates(dates, range) {
  return (
    Array.isArray(dates) &&
    dates.length < 1000 &&
    dates.every((d) => typeof d === "string" && d >= range.from && d <= range.through && /^\d{4}-\d\d-\d\d$/.test(d))
  );
}

function completeDates(pages, range) {
  const total = pages?.[0]?.total_count;
  if (!Array.isArray(pages) || !count(total) || total >= 1000) return null;
  if (!pages.every((p) => p?.incomplete_results === false && p.total_count === total && Array.isArray(p.items)))
    return null;
  const rows = pages.flatMap((p) => p.items);
  const ids = rows.map((r) => r?.id);
  if (ids.length !== total || !ids.every(count) || new Set(ids).size !== total) return null;
  const dates = rows.map((r) => String(r.pull_request?.merged_at).slice(0, 10));
  return validDates(dates, range) ? dates : null;
}

const publicHost = "github.com";

async function merges(repo, range) {
  const dir = join(homedir(), ".cache", "agentbrew", "merge-days-v2");
  const key = createHash("sha256")
    .update(JSON.stringify([repo, range.from, range.through, publicHost, date(0)]))
    .digest("hex");
  const file = join(dir, key);
  try {
    const { saved, dates, total } = JSON.parse(readFileSync(file, "utf8"));
    const age = Date.now() - saved;
    if (age >= 0 && age < 3600000 && validDates(dates, range) && dates.length === total) return dates;
  } catch {
    // A cold or damaged cache needs a fresh query.
  }
  const query = `q=repo:${repo} is:pr is:merged merged:${range.from}..${range.through}`;
  const args = ["api", "search/issues", "--hostname", publicHost, "--paginate", "--slurp", "--method", "GET"];
  const dates = completeDates(await read("gh", [...args, "-f", "per_page=100", "-f", query]), range);
  if (!dates) return null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ saved: Date.now(), dates, total: dates.length }), { mode: 0o600 });
  } catch {
    // A read-only cache still allows a fresh result.
  }
  return dates;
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

function countMerges(dates, inside) {
  return dates.length && dates.every(Array.isArray) ? dates.flat().filter(inside).length : null;
}

function week(end, usage, stats, repos) {
  const from = date(end + 7);
  const through = date(end + 1);
  const inside = (d) => d >= from && d <= through;
  const warnings = [];
  const data = tokens(usage, inside, end, warnings);
  const calls = stats?.stale || partial(stats) ? null : stats?.tool_mix?.total_calls;
  if (stats?.stale) warnings.push("The tool archive may be stale.");
  if (!count(calls)) warnings.push("Tool counts are missing.");
  const merged = countMerges(repos, inside);
  if (merged === null) warnings.push("Merge counts are missing. Check REVAMP_TOKEN_REPOS and GitHub's search limit.");
  if (merged === 0) warnings.push("No pull requests merged.");
  const meanContext =
    data.total !== null && count(calls) && calls > 0 ? (data.total - data.outputTokens) / calls : null;
  const tokensPerPR = warnings.length ? null : data.total / merged;
  return { from, through, ...data, calls: count(calls) ? calls : null, meanContext, merged, tokensPerPR, warnings };
}

const publicRepos = new Set(["fyodoriv/agentbrew", "fyodoriv/dotfiles", "fyodoriv/careerbrew", "tasksmd/tasks.md"]);
const repos = [...new Set(process.env.REVAMP_TOKEN_REPOS?.trim().split(/\s+/).filter(Boolean))];
const turnReader = fileURLToPath(new URL("./turn-input.py", import.meta.url));
function mergeDates(range) {
  return repos.every((repo) => publicRepos.has(repo)) ? Promise.all(repos.map((repo) => merges(repo, range))) : [];
}

function readTurns(ranges, folders) {
  return read("python3", ["-I", turnReader, JSON.stringify({ ranges, folders }), ...publicNames.agent]);
}

async function weekly() {
  const [usage, recent, prior, dates, means] = await Promise.all([
    archive(["usage", "daily"], "14d", 0, "--breakdown", "--offline", "--no-sync"),
    archive(["stats"], "7d", 0),
    archive(["stats"], "7d", 7),
    mergeDates({ from: date(14), through: date(1) }),
    readTurns([
      { from: date(7), through: date(1) },
      { from: date(14), through: date(8) },
    ]),
  ]);
  const weeks = [week(0, usage, recent, dates), week(7, usage, prior, dates)];
  for (const [i, w] of weeks.entries())
    w.meanInputPerTurn = w.total === null ? null : (means?.[i]?.meanInputPerTurn ?? null);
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
  const [dates, readings] = await Promise.all([
    mergeDates({ from: ranges[0].from, through: ranges[1].through }),
    readTurns(ranges, folders),
  ]);
  return ranges.map(({ from, through }, i) => {
    const warnings = [];
    const merged = countMerges(dates, (d) => d >= from && d <= through);
    const data = readings?.[i];
    if (through >= date(0)) warnings.push("Provisional: this UTC range has not ended.");
    if (!data) warnings.push("Worker turn readings are missing.");
    if (merged === null) warnings.push("Merge counts are missing.");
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

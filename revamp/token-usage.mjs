#!/usr/bin/env node
// S29. Keep archive data in this process. Cache only merge dates for one hour.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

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
  return read("agentsview", [
    "report",
    ...report,
    "--since",
    days,
    "--json",
    "--timezone",
    "UTC",
    "--until",
    date(end) + "T00:00:00Z",
    ...extra,
  ]);
}

function validDates(dates) {
  return (
    Array.isArray(dates) &&
    dates.length < 1000 &&
    dates.every((d) => typeof d === "string" && d >= date(14) && d < date(0) && /^\d{4}-\d\d-\d\d$/.test(d))
  );
}

async function merges(repo) {
  const dir = join(homedir(), ".cache", "agentbrew", "merge-days");
  const key = createHash("sha256")
    .update(JSON.stringify([repo, date(0), process.env.GH_HOST]))
    .digest("hex");
  const file = join(dir, key);
  try {
    const { saved, dates } = JSON.parse(readFileSync(file, "utf8"));
    const age = Date.now() - saved;
    if (age >= 0 && age < 3600000 && validDates(dates)) return dates;
  } catch {
    // A cold or damaged cache needs a fresh query.
  }
  const rows = await read("gh", [
    "search",
    "prs",
    "--merged",
    "--repo",
    repo,
    "--merged-at",
    date(14) + ".." + date(1),
    "--limit",
    "1000",
    "--json",
    "closedAt",
  ]);
  if (!Array.isArray(rows)) return null;
  const dates = rows.map((row) => String(row?.closedAt).slice(0, 10));
  if (!validDates(dates)) return null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ saved: Date.now(), dates }), { mode: 0o600 });
  } catch {
    // A read-only cache still allows a fresh result.
  }
  return dates;
}

function breakdown(rows, key, label, total) {
  const groups = new Map();
  for (const row of rows) {
    if (!Array.isArray(row[key])) return null;
    for (const item of row[key]) {
      if (!item?.[label] || !fields.every((f) => count(item[f]))) return null;
      groups.set(item[label], (groups.get(item[label]) ?? 0) + sum(fields.map((f) => item[f])));
    }
  }
  return groups.size && sum([...groups.values()]) === total ? Object.fromEntries(groups) : null;
}

function tokens(usage, inside, warnings) {
  const rows = Array.isArray(usage?.daily) ? usage.daily.filter((r) => inside(r?.date)) : [];
  if (!rows.length || !rows.every((r) => fields.every((f) => count(r[f])))) {
    warnings.push("Daily token counts are missing.");
    return { total: null };
  }
  const kinds = Object.fromEntries(fields.map((f) => [f, sum(rows.map((r) => r[f]))]));
  const total = sum(Object.values(kinds));
  const agents = breakdown(rows, "agentBreakdowns", "agent", total);
  const models = breakdown(rows, "modelBreakdowns", "modelName", total);
  if (!agents || !models) warnings.push("Agent or model totals are incomplete.");
  return { ...kinds, total, agents, models };
}

function week(end, usage, stats, repos) {
  const from = date(end + 7);
  const through = date(end + 1);
  const inside = (d) => d >= from && d <= through;
  const warnings = [];
  const latest = usage?.daily?.some?.((r) => r?.date >= date(1));
  if (usage?.stale || stats?.stale || (usage?.daily?.length && !latest)) warnings.push("The archive may be stale.");
  const data = tokens(usage, inside, warnings);
  const calls = stats?.tool_mix?.total_calls;
  if (!count(calls)) warnings.push("Tool counts are missing.");
  const merged = repos.length && repos.every(Array.isArray) ? repos.flat().filter(inside).length : null;
  if (merged === null) warnings.push("Merge counts are missing. Check REVAMP_TOKEN_REPOS and GitHub's search limit.");
  if (merged === 0) warnings.push("No pull requests merged.");
  const meanContext =
    data.total !== null && count(calls) && calls > 0 ? (data.total - data.outputTokens) / calls : null;
  const tokensPerPR = warnings.length ? null : data.total / merged;
  return { from, through, ...data, calls: count(calls) ? calls : null, meanContext, merged, tokensPerPR, warnings };
}

const repos = new Set(process.env.REVAMP_TOKEN_REPOS?.trim().split(/\s+/).filter(Boolean));
const [usage, recent, prior, dates] = await Promise.all([
  archive(["usage", "daily"], "14d", 0, "--breakdown", "--offline", "--no-sync"),
  archive(["stats"], "7d", 0),
  archive(["stats"], "7d", 7),
  Promise.all([...repos].map(merges)),
]);
const weeks = [week(0, usage, recent, dates), week(7, usage, prior, dates)];
if (process.argv.includes("--json")) console.log(JSON.stringify(weeks));
else {
  for (const w of weeks) {
    console.log(w.from, "through", w.through, "UTC");
    for (const [key, value] of Object.entries(w)) {
      if (!["from", "through", "warnings"].includes(key)) console.log(key, value ?? "unknown");
    }
    for (const message of w.warnings) console.log(message);
  }
}

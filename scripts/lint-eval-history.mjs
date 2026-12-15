#!/usr/bin/env node
// Eval history lint: an eval that is already on the base branch must stay
// byte-identical. Skill evals are append-only, because tests pin hashes of
// old entries (for example src/skills/run-goal-live-task-intake.test.ts).
//
// For each changed `evals/evals.json`, every base entry must stay at the same
// index with the same `JSON.stringify` output: same keys, key order, and
// values. New entries go at the end, and every id must be unique. Append with
// `node scripts/add-eval.mjs`. Separate run-goal cases are immutable once merged.
//
// The diff is the working tree (committed, staged, unstaged, and untracked
// files) against the merge base with the base ref. Base ref: `--base <ref>`,
// else $EVAL_HISTORY_BASE, else origin/main. With no merge base (for example a
// clone without that ref), the lint skips and exits 0. A deleted evals file
// (a removed skill) passes.
//
// Usage: node scripts/lint-eval-history.mjs [--base <ref>]

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const EVALS_FILE = /(^|\/)evals\/evals\.json$/;
const CASE_FILE = /(^|\/)run-goal\/evals\/cases\/[^/]+\.json$/;

function historyPath(path) {
  return CASE_FILE.test(path) ? path.replace(/cases\/[^/]+$/, "evals.json") : path;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 });
}

function lines(text) {
  return text ? text.split("\n").filter(Boolean) : [];
}

function baseRef(argv) {
  const flag = argv.indexOf("--base");
  if (flag >= 0 && argv[flag + 1]) return argv[flag + 1];
  return process.env.EVAL_HISTORY_BASE || "origin/main";
}

export function evalEntries(text) {
  const parsed = JSON.parse(text);
  const entries = Array.isArray(parsed) ? parsed : parsed?.evals;
  if (!Array.isArray(entries)) throw new Error("no evals array");
  return entries;
}

function label(entry, index) {
  const id = entry && typeof entry === "object" && "id" in entry ? JSON.stringify(entry.id) : "(none)";
  return `eval id ${id} (entry ${index + 1})`;
}

// compareHistory returns one message per problem, empty when the change only appends.
export function compareHistory(baseText, currentText) {
  let current;
  try {
    current = evalEntries(currentText);
  } catch (error) {
    return [`cannot parse: ${error.message}`];
  }
  const problems = [];
  if (baseText !== undefined) {
    let base;
    try {
      base = evalEntries(baseText);
    } catch {
      base = [];
    }
    const currentBytes = current.map((entry) => JSON.stringify(entry));
    base.forEach((entry, index) => {
      const bytes = JSON.stringify(entry);
      if (currentBytes[index] === bytes) return;
      const where = currentBytes.indexOf(bytes);
      if (where >= 0) {
        problems.push(`${label(entry, index)} moved to entry ${where + 1}; keep old entries in place`);
      } else if (index >= current.length) {
        problems.push(`${label(entry, index)} was removed; keep old entries`);
      } else {
        problems.push(`${label(entry, index)} changed; old entries must stay byte-identical (keys, key order, values)`);
      }
    });
  }
  const seen = new Map();
  current.forEach((entry, index) => {
    const id = JSON.stringify(entry?.id);
    if (seen.has(id)) {
      problems.push(`eval id ${id} is used by entries ${seen.get(id) + 1} and ${index + 1}; ids must be unique`);
    } else {
      seen.set(id, index);
    }
  });
  return problems;
}

// Count landed changes on the target branch, including those after the fork.
// Limit both diffs to this skill so unrelated files cannot hide a repeat.
function recentBatch(ref, path, files) {
  const skill = path.slice(0, -"evals/evals.json".length);
  if (!skill.startsWith("skill-plugins/") || files.some((file) => historyPath(file) !== path && file.startsWith(skill)))
    return;
  const since = Math.floor(Date.now() / 1000) - 7 * 24 * 3600 + 1;
  const log = git([
    "log",
    "--first-parent",
    `--since=@${since}`,
    "--format=@%H",
    "--name-only",
    "--no-renames",
    ref,
    "--",
    skill,
  ]);
  for (const commit of log.split(/^@/m)) {
    const [sha, ...paths] = lines(commit);
    if (paths.length > 0 && paths.every((file) => historyPath(file) === path)) return sha;
  }
}

function checkCases(mergeBase, path, files, current) {
  const cases = files.filter((file) => CASE_FILE.test(file) && historyPath(file) === path);
  if (!cases.length) return [];
  const problems = [];
  const existing = new Set(lines(git(["ls-tree", "-r", "--name-only", mergeBase, "--", ...cases])));
  const ids = new Set(evalEntries(current).map((item) => item?.id));
  for (const file of cases) {
    if (!existsSync(file) || existing.has(file)) {
      problems.push(`${file} changed or was removed; keep old cases intact`);
      continue;
    }
    try {
      const { id } = JSON.parse(readFileSync(file, "utf8"));
      if (typeof id !== "string" || !id || file.split("/").pop() !== `${id}.json`) {
        problems.push(`${file} must contain an eval with a matching id`);
      } else if (ids.has(id)) {
        problems.push(`eval id ${id} is already in use`);
      }
    } catch (error) {
      problems.push(`cannot parse ${file}: ${error.message}`);
    }
  }
  return problems;
}

function main() {
  const ref = baseRef(process.argv.slice(2));
  let mergeBase;
  try {
    mergeBase = git(["merge-base", ref, "HEAD"]).trim();
  } catch {
    console.log(`lint-eval-history: skipped (no merge base with ${ref})`);
    return 0;
  }
  const files = [
    ...new Set([
      ...lines(git(["diff", "--name-only", "--no-renames", mergeBase])),
      ...lines(git(["ls-files", "--others", "--exclude-standard"])),
    ]),
  ];
  const changed = new Set(
    files
      .map(historyPath)
      .filter((path) => EVALS_FILE.test(path))
      .sort(),
  );

  let failed = 0;
  let checked = 0;
  let blocked = false;
  for (const path of changed) {
    if (!existsSync(path)) continue;
    const batch = recentBatch(ref, path, files);
    if (batch) {
      console.error(
        `${path}: eval-only change ${batch} landed in the last 7 days. Hold these cases for the next weekly batch.`,
      );
      blocked = true;
    }
    let baseText;
    try {
      baseText = git(["show", `${mergeBase}:${path}`]);
    } catch {
      baseText = undefined;
    }
    checked += 1;
    const current = readFileSync(path, "utf8");
    const problems = compareHistory(baseText, current);
    if (!problems.length) problems.push(...checkCases(mergeBase, path, files, current));
    for (const problem of problems) console.error(`${path}: ${problem}`);
    failed += problems.length;
  }
  if (failed > 0) {
    console.error(
      `lint-eval-history: ${failed} problem(s). Restore old evals from ${ref} and append new ones with: node scripts/add-eval.mjs <evals.json> <entry.json>`,
    );
    return 1;
  }
  if (blocked) return 1;
  console.log(`lint-eval-history: ok (${checked} changed evals file(s) only append)`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exit(main());
}

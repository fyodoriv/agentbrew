#!/usr/bin/env node
// Append one or more evals to a skill's evals.json with the next free id.
//
// The next id is one more than the highest numeric id in the working file and
// in the same file on the base ref, so a branch does not reuse an id that
// main already took. Old entries keep their bytes: the new entry text goes in
// before the closing bracket of the evals array, and the result must pass
// the same append-only check as scripts/lint-eval-history.mjs.
//
// Base ref: --base <ref>, else $EVAL_HISTORY_BASE, else origin/main. Run
// `git fetch origin main` first for the freshest ids.
//
// Usage: node scripts/add-eval.mjs <skill-dir|evals.json> [entry.json|-] [--base <ref>]
//   The entry file (or stdin) holds one eval object or an array of them.
//   Any id in the input is replaced. Prints the assigned ids.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { compareHistory, evalEntries } from "./lint-eval-history.mjs";

function usage(message) {
  console.error(`add-eval: ${message}`);
  console.error("usage: node scripts/add-eval.mjs <skill-dir|evals.json> [entry.json|-] [--base <ref>]");
  process.exit(2);
}

function parseArgs(argv) {
  const positional = [];
  let base = process.env.EVAL_HISTORY_BASE || "origin/main";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--base") base = argv[++i] ?? usage("--base needs a ref");
    else positional.push(argv[i]);
  }
  if (positional.length < 1 || positional.length > 2) usage("expected a target and an optional entry file");
  let target = positional[0];
  if (existsSync(target) && statSync(target).isDirectory()) target = join(target, "evals", "evals.json");
  if (!existsSync(target)) usage(`no evals file at ${target}`);
  return { target, input: positional[1] ?? "-", base };
}

function baseIds(target, base) {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: "pipe" }).trim();
    const path = relative(top, target).split("\\").join("/");
    const text = execFileSync("git", ["show", `${base}:${path}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1 << 28,
    });
    return evalEntries(text).map((entry) => entry?.id);
  } catch {
    return [];
  }
}

// appendText inserts the new entries before the evals array's closing bracket,
// so every old byte stays put. It returns undefined when the layout is unusual.
function appendText(text, additions) {
  const match = /\n([ \t]*)\}(\s*\]\s*\}?\s*)$/.exec(text);
  if (!match) return undefined;
  const indent = match[1];
  const body = additions
    .map((entry) =>
      JSON.stringify(entry, null, 2)
        .split("\n")
        .map((line) => indent + line)
        .join("\n"),
    )
    .join(",\n");
  const cut = match.index + match[0].length - match[2].length;
  return `${text.slice(0, cut)},\n${body}${text.slice(cut)}`;
}

function main() {
  const { target, input, base } = parseArgs(process.argv.slice(2));
  const text = readFileSync(target, "utf8");
  const current = evalEntries(text);
  let raw;
  try {
    raw = JSON.parse(readFileSync(input === "-" ? 0 : input, "utf8"));
  } catch (error) {
    usage(`cannot read the new eval as JSON: ${error.message}`);
  }
  const incoming = Array.isArray(raw) ? raw : [raw];
  if (incoming.length === 0 || incoming.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) {
    usage("each new eval must be a JSON object");
  }

  const numeric = [...current.map((entry) => entry?.id), ...baseIds(target, base)].filter(Number.isInteger);
  let next = numeric.length > 0 ? Math.max(...numeric) + 1 : 1;
  const additions = incoming.map(({ id: _ignored, ...rest }) => ({ id: next++, ...rest }));

  let updated = current.length > 0 ? appendText(text, additions) : undefined;
  const expected = [...current, ...additions];
  const sameEntries = (candidate) => {
    try {
      return JSON.stringify(evalEntries(candidate)) === JSON.stringify(expected);
    } catch {
      return false;
    }
  };
  if (updated === undefined || !sameEntries(updated)) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) updated = `${JSON.stringify(expected, null, 2)}\n`;
    else updated = `${JSON.stringify({ ...parsed, evals: expected }, null, 2)}\n`;
  }
  const problems = compareHistory(text, updated);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`${target}: ${problem}`);
    process.exit(1);
  }
  writeFileSync(target, updated);
  console.log(`add-eval: ${target}: added id ${additions.map((entry) => entry.id).join(", ")}`);
}

main();

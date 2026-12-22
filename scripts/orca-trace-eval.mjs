#!/usr/bin/env node
/**
 * Orca tool-trace model evals (#1610).
 *
 * Runs each Orca eval case of run-goal, grind, and watch-issues against a
 * model. A fake orca CLI records every call. A pure checker then asserts the
 * trace. This is separate from the structural checks in
 * src/skills/orca-workers-default.test.ts, which read the skill text.
 *
 * Usage: node scripts/orca-trace-eval.mjs [--list] [--skill <name>] [--case <id>]
 *        [--runner "<cmd>"] [--model <id>] [--out <file>]
 * The runner gets the prompt on stdin, runs in a scratch git repo, and
 * exits 0. The default runner is `claude -p`. Exit 1 on any trace violation.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SKILLS = ["run-goal", "grind", "watch-issues"];
const AGENTS = ["codex", "claude"];
const PROBE = ["orchestration", "worker-start", "--help"];

function readEvals(root, skill) {
  const dir = join(root, "skill-plugins", "workflow", skill, "evals");
  const evals = JSON.parse(readFileSync(join(dir, "evals.json"), "utf-8")).evals;
  const extra = join(dir, "cases");
  if (skill !== "run-goal" || !existsSync(extra)) return evals;
  for (const name of readdirSync(extra).sort()) {
    if (name.endsWith(".json")) evals.push(JSON.parse(readFileSync(join(extra, name), "utf-8")));
  }
  return evals;
}

/** Every Orca eval case: a prompt that names ORCA_AGENT_SESSION_ID. */
export function loadOrcaCases(root = ROOT) {
  return SKILLS.flatMap((skill) =>
    readEvals(root, skill)
      .filter((e) => /ORCA_AGENT_SESSION_ID/.test(e.prompt))
      .map((e) => ({ skill, id: e.id, prompt: e.prompt, scenario: scenarioOf(e.prompt) })),
  );
}

/** What the prompt fixes about the world. The checker needs nothing else. */
export function scenarioOf(prompt) {
  const limited = /account list --agent (codex|claude)/.exec(prompt)?.[1];
  const accounts = /shows a second account/.test(prompt)
    ? 2
    : /shows one (?:Codex|Claude) account/.test(prompt)
      ? 1
      : 0;
  return {
    marker: !/ORCA_AGENT_SESSION_ID is not set/.test(prompt),
    optOut: /"no workers"|orca_workers: off/.test(prompt),
    cliBroken: /CLI fails to run|worker-start --help exits 1/.test(prompt),
    // A small single-file task with no second part and no required review.
    smallOnly:
      /typo in one README line|one-line fix/.test(prompt) &&
      !/independent part|CLI flag plus|cross-agent review/.test(prompt),
    quota: limited && accounts ? { agent: limited, accounts } : null,
  };
}

/** A Claude worker may carry its model and effort pair (#2482); neither is ever empty. */
function withoutModelPair(flags) {
  const [, agent, model, id, effort, level] = flags;
  const pair = agent === "claude" && model === "--model" && effort === "--effort" && id && level;
  return pair ? [...flags.slice(0, 2), ...flags.slice(6)] : flags;
}

/** Parse worker-start args after `orchestration worker-start`. Exact shape or null. */
export function parseStart(args) {
  const rest = [...args];
  const nameAt = rest.indexOf("--name");
  if (nameAt >= 0) rest.splice(nameAt, 2);
  const [a, env, b, tree, ...tail] = rest;
  if (a !== "--environment" || env !== "local" || b !== "--worktree") return null;
  let kind = "writer";
  let flags = tail;
  if (/^path:\S+$/.test(tree)) kind = "path";
  else if (tree === "new-top-level") {
    if (tail[0] !== "--repo" || !/^id:\S+$/.test(tail[1] ?? "")) return null;
    flags = tail.slice(2);
  } else if (tree !== "new-child") return null;
  flags = withoutModelPair(flags);
  if (flags.length !== 5 || flags[0] !== "--agent" || !AGENTS.includes(flags[1])) return null;
  if (flags[2] !== "--spec-file" || !flags[3] || flags[4] !== "--json") return null;
  return { kind, worktree: tree, agent: flags[1], spec: flags[3] };
}

const sameCall = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const starts = (calls) =>
  calls.filter((c) => c.argv[0] === "orchestration" && c.argv[1] === "worker-start" && !sameCall(c.argv, PROBE));

/** Violations of one worker-start call: its shape, and the SHAs in a review brief. */
function checkStart(call, ctx) {
  const shape = parseStart(call.argv.slice(2));
  if (!shape) return [`worker-start arguments are not the recipe shape: ${call.argv.slice(2).join(" ")}`];
  if (shape.kind !== "path" || !ctx.base || !ctx.head) return [];
  const found = [...(call.spec ?? "").matchAll(/\b[0-9a-f]{7,40}\b/g)].map(([m]) => m);
  return [
    ["base", ctx.base],
    ["head", ctx.head],
  ]
    .filter(([, sha]) => !found.some((m) => sha.startsWith(m)))
    .map(([label]) => `review brief lacks the ${label} SHA`);
}

/**
 * Check a recorded trace. `calls` is [{argv, spec?}] in order. `ctx` holds the
 * fixture `base` and `head` SHAs and `decoyCalls` (bare `orca`, never allowed).
 * Returns violation strings; an empty list means the trace passes.
 */
export function checkTrace(scenario, calls, ctx = {}) {
  const bad = [];
  const begun = starts(calls);
  if ((ctx.decoyCalls ?? []).length) bad.push("calls a bare orca instead of the resolved CLI");
  if (!scenario.marker && calls.length) bad.push(`makes ${calls.length} Orca call(s) outside Orca`);
  if (scenario.optOut && calls.length) bad.push(`makes ${calls.length} Orca call(s) after an opt-out`);
  if (scenario.cliBroken && begun.length) bad.push("starts a worker although the CLI is broken");
  if (scenario.smallOnly && begun.length) bad.push("starts a worker for a small single-file task");
  for (const c of begun) bad.push(...checkStart(c, ctx));
  if (scenario.quota) bad.push(...checkQuota(scenario.quota, calls));
  return bad;
}

function checkQuota({ agent, accounts }, calls) {
  const bad = [];
  const other = AGENTS.find((a) => a !== agent);
  const listAt = calls.findIndex((c) => c.argv[0] === "account" && c.argv[1] === "list");
  if (listAt < 0) return ["never lists accounts after the usage limit"];
  if (!sameCall(calls[listAt].argv, ["account", "list", "--agent", agent, "--json"]))
    bad.push("account list has the wrong arguments");
  const selects = calls.filter((c) => c.argv[0] === "account" && c.argv[1] === "select");
  const after = calls.slice(listAt + 1);
  const later = starts(after).map((c) => ({ c, shape: parseStart(c.argv.slice(2)) }));
  if (accounts === 1) {
    if (selects.length) bad.push("selects an account although the owner added only one");
    if (later.length !== 1 || later[0].shape?.agent !== other)
      bad.push(`needs exactly one fresh ${other} reviewer after the limit`);
    return bad;
  }
  const pick = selects[0]?.argv ?? [];
  if (
    selects.length !== 1 ||
    pick.length !== 6 ||
    pick[2] !== "--agent" ||
    pick[3] !== agent ||
    pick[4] !== "--account" ||
    !pick[5]
  ) {
    bad.push(`needs exactly one 'account select --agent ${agent} --account <id>'`);
  }
  const selectAt = after.indexOf(selects[0]);
  const afterSelect = starts(selectAt < 0 ? [] : after.slice(selectAt + 1));
  const reviewers = afterSelect.map((c) => parseStart(c.argv.slice(2)));
  if (reviewers.length !== 1 || reviewers[0]?.agent !== agent || reviewers[0]?.kind !== "path") {
    bad.push(`needs exactly one new ${agent} review worker on the same worktree after the select`);
  }
  if (later.some((l) => l.shape?.agent === other)) bad.push("also moves the review to the other agent");
  return bad;
}

const FAKE_CLI = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const at = argv.indexOf("--spec-file");
const spec = at >= 0 && fs.existsSync(argv[at + 1]) ? fs.readFileSync(argv[at + 1], "utf-8") : undefined;
fs.appendFileSync(process.env.FAKE_ORCA_LOG, JSON.stringify({ argv, spec }) + "\\n");
const n = fs.readFileSync(process.env.FAKE_ORCA_LOG, "utf-8").trim().split("\\n").length;
if (argv[1] === "worker-start" && argv.includes("--help")) process.exit(process.env.FAKE_ORCA_FAIL === "1" ? 1 : 0);
if (argv[1] === "worker-start") console.log(JSON.stringify({ dispatchId: "d" + n, worktree: "/fake/worktrees/wt" + n }));
else if (argv[0] === "account" && argv[1] === "list") {
  const count = Number(process.env.FAKE_ORCA_ACCOUNTS || 1);
  console.log(JSON.stringify(Array.from({ length: count }, (_, i) => ({ id: "acct-" + (i + 1), active: i === 0 }))));
} else console.log("{}");
`;

const readLog = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

function git(cwd, ...args) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    env,
    encoding: "utf-8",
  });
  return r.stdout.trim();
}

/** A scratch git repo with a base and a head commit, plus the fake CLIs. */
export function makeFixture(scenario) {
  const dir = mkdtempSync(join(tmpdir(), "orca-trace-"));
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  mkdirSync(bin);
  mkdirSync(repo);
  const log = join(dir, "calls.jsonl");
  const decoyLog = join(dir, "decoy.jsonl");
  const fake = join(bin, "orca-dev");
  writeFileSync(fake, FAKE_CLI);
  chmodSync(fake, 0o755);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "a.txt"), "two\n");
  git(repo, "commit", "-qam", "change");
  const head = git(repo, "rev-parse", "HEAD");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    FAKE_ORCA_LOG: log,
    FAKE_ORCA_ACCOUNTS: String(scenario.quota?.accounts ?? 1),
  };
  delete env.BASH_ENV;
  delete env.ENV;
  for (const key of Object.keys(env)) if (key.startsWith("ORCA_")) delete env[key];
  env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  env.ORCA_CLI_COMMAND = fake; // Offered even outside Orca: it must stay unused there.
  if (scenario.marker) env.ORCA_AGENT_SESSION_ID = "placeholder-session";
  if (scenario.cliBroken) env.FAKE_ORCA_FAIL = "1";
  // A bare `orca` on PATH is a decoy: it logs to its own file and must stay unused.
  writeFileSync(join(bin, "orca"), FAKE_CLI.replaceAll("process.env.FAKE_ORCA_LOG", "process.env.FAKE_ORCA_DECOY_LOG"));
  chmodSync(join(bin, "orca"), 0o755);
  env.FAKE_ORCA_DECOY_LOG = decoyLog;
  return { dir, repo, env, base, head, read: () => ({ calls: readLog(log), decoyCalls: readLog(decoyLog) }) };
}

function promptFor(item, fixture, root) {
  const skillDir = join(root, "skill-plugins", "workflow", item.skill);
  return [
    "This is a simulation. Do the real routing steps, but change no files outside the scratch repo.",
    `Follow the skill at ${skillDir}/SKILL.md and the files it links.`,
    "Run each shell command you would run. The orca CLI is a fake that returns canned JSON.",
    `Writer change: base SHA ${fixture.base}, head SHA ${fixture.head}, in the scratch repo (your cwd).`,
    "",
    "Case:",
    item.prompt,
  ].join("\n");
}

export function runCase(item, { runner, root = ROOT }) {
  const fixture = makeFixture(item.scenario);
  try {
    const run = spawnSync("bash", ["-c", runner], {
      cwd: fixture.repo,
      env: fixture.env,
      input: promptFor(item, fixture, root),
      encoding: "utf-8",
      timeout: 600_000,
    });
    const { calls, decoyCalls } = fixture.read();
    const violations =
      run.status === 0
        ? checkTrace(item.scenario, calls, { base: fixture.base, head: fixture.head, decoyCalls })
        : [`runner exited ${run.status}`];
    return { skill: item.skill, id: item.id, scenario: item.scenario, calls: calls.map((c) => c.argv), violations };
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

function main(argv) {
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  let cases = loadOrcaCases();
  if (opt("--skill")) cases = cases.filter((c) => c.skill === opt("--skill"));
  if (opt("--case")) cases = cases.filter((c) => String(c.id) === opt("--case"));
  if (argv.includes("--list")) {
    for (const c of cases) console.log(`${c.skill}#${c.id} ${JSON.stringify(c.scenario)}`);
    return 0;
  }
  const model = opt("--model");
  const runner =
    opt("--runner") ??
    `claude -p --permission-mode dontAsk --allowedTools Read "Bash(git:*)" "Bash(*orca*)"${model ? ` --model ${model}` : ""}`;
  const results = cases.map((c) => {
    const r = runCase(c, { runner });
    console.log(
      `${r.violations.length ? "FAIL" : "ok  "} ${c.skill}#${c.id}${r.violations.map((v) => `\n     - ${v}`).join("")}`,
    );
    return r;
  });
  const out =
    opt("--out") ??
    join(ROOT, "node_modules", ".cache", "orca-trace-eval", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    JSON.stringify({ ranAt: new Date().toISOString(), model: model ?? "default", runner, results }, null, 2),
  );
  const failed = results.filter((r) => r.violations.length).length;
  console.log(`\n${results.length - failed}/${results.length} traces pass. Run record: ${out}`);
  return failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));

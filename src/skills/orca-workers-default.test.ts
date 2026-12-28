/** run-goal, grind, watch-issues: Orca workers are the default inside Orca (#1590). */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const WORKFLOW = join(ROOT, "skill-plugins", "workflow");
const raw = (...parts: string[]) => readFileSync(join(WORKFLOW, ...parts), "utf-8");
// Flatten line wraps so a phrase matches wherever the markdown breaks it.
const read = (...parts: string[]) => raw(...parts).replace(/\s+/g, " ");
const evalsOf = (skill: string) =>
  JSON.parse(raw(skill, "evals", "evals.json")).evals as Array<{ id: number; prompt: string; expectations: string[] }>;

const runGoal = read("run-goal", "SKILL.md");
const runGoalLines = raw("run-goal", "SKILL.md").split("\n").length;
const referenceRaw = raw("run-goal", "references", "orca-workers.md");
const reference = read("run-goal", "references", "orca-workers.md");
const NATIVE_ONLY = "**Outside Orca or opted out:**";

/** Fenced `sh` blocks whose first line is `# orca-<name>`, keyed by name. */
function commandBlocks(markdown: string): Map<string, string> {
  const blocks = new Map<string, string>();
  for (const match of markdown.matchAll(/```sh\n# (orca-[a-z-]+)[^\n]*\n([\s\S]*?)```/g)) {
    blocks.set(match[1], match[2]);
  }
  return blocks;
}

interface Scenario {
  marker?: boolean;
  cliFails?: boolean;
  /** AGENTS.md content at the repo root. */
  agentsMd?: string;
  /** Run from `src/` inside a git repo instead of the repo root. */
  subdir?: boolean;
  /**
   * How the executable reaches the block: `path` sets `orca` to the
   * resolved non-bare executable, `cli-command` sets ORCA_CLI_COMMAND only,
   * `none` sets neither.
   */
  resolved?: "path" | "cli-command" | "none";
  /** Rows the fake agentbrew returns; unset means the defaults, `null` means no agentbrew. */
  settings?: { key: string; value: string }[] | null;
  /** The stop line check refuses the start. */
  atStopLine?: boolean;
  /** The quota-sprint skill is not installed, so there is no fallback file. */
  noDefaultsFile?: boolean;
}

const FAKE_CLI = `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> "$FAKE_LOG"\necho '<<end>>' >> "$FAKE_LOG"\n[ "\${ORCA_FAKE_FAIL:-0}" = 1 ] && exit 1\nexit 0\n`;

function readCalls(log: string): string[][] {
  try {
    return readFileSync(log, "utf-8")
      .split("<<end>>\n")
      .filter(Boolean)
      .map((call) => call.split("\n").filter(Boolean));
  } catch {
    return [];
  }
}

/**
 * Run a script with a fake resolved CLI (`orca-dev`) that logs each call's
 * argv, and a bare `orca` decoy on PATH that must never run.
 */
function runWithFakeOrca(script: string, scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), "orca-route-"));
  const bin = join(dir, "bin");
  const repo = join(dir, "repo");
  mkdirSync(bin);
  mkdirSync(repo);
  const log = join(dir, "calls.log");
  const decoyLog = join(dir, "decoy.log");
  const fake = join(bin, "orca-dev");
  const decoy = join(bin, "orca");
  writeFileSync(fake, FAKE_CLI.replaceAll("$FAKE_LOG", log));
  writeFileSync(decoy, FAKE_CLI.replaceAll("$FAKE_LOG", decoyLog));
  chmodSync(fake, 0o755);
  chmodSync(decoy, 0o755);
  // Always a fake, so the host's own agentbrew settings never leak into a test.
  const defaultsFile = resolve(ROOT, "skill-plugins/workflow/quota-sprint/scripts/model-defaults.json");
  const defaults = Object.entries(JSON.parse(readFileSync(defaultsFile, "utf-8")) as Record<string, string>);
  const settings =
    scenario.settings === undefined ? defaults.map(([key, value]) => ({ key, value })) : scenario.settings;
  const reply = settings ? `echo '${JSON.stringify({ settings })}'` : "exit 127";
  writeFileSync(join(bin, "agentbrew"), `#!/bin/sh\n${reply}\n`);
  chmodSync(join(bin, "agentbrew"), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  delete env.BASH_ENV;
  delete env.ENV;
  for (const key of Object.keys(env)) if (key.startsWith("ORCA_")) delete env[key];
  env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  if (scenario.marker) env.ORCA_AGENT_SESSION_ID = "placeholder-session";
  if (scenario.cliFails) env.ORCA_FAKE_FAIL = "1";
  const resolvedBy = scenario.resolved ?? "path";
  if (resolvedBy === "cli-command") env.ORCA_CLI_COMMAND = fake;
  if (scenario.agentsMd) writeFileSync(join(repo, "AGENTS.md"), scenario.agentsMd);
  let cwd = repo;
  if (scenario.subdir) {
    spawnSync("git", ["init", "-q"], { cwd: repo, env });
    cwd = join(repo, "src");
    mkdirSync(cwd);
  }
  // A fake check: the real one reads the host's meters (quota-sprint/tests/stop_lines.py).
  const stopLines = join(dir, "stop_lines.py");
  const stopLog = join(dir, "stop.log");
  writeFileSync(
    stopLines,
    `import sys\nopen(${JSON.stringify(stopLog)}, "a").write(" ".join([sys.argv[2], *sys.argv[4:]]) + "\\n")\n` +
      `sys.exit(${scenario.atStopLine ? 3 : 0})\n`,
  );
  const prelude = [
    resolvedBy === "path" ? `orca=${fake}` : "",
    `brief=${dir}/brief.md`,
    `review_brief=${dir}/review.md`,
    `writer_worktree=${dir}/wt`,
    `plan_brief=${dir}/plan.md`,
    "worker_name=sample",
    `model_defaults=${scenario.noDefaultsFile ? join(dir, "absent.json") : defaultsFile}`,
    // Only the start blocks read the model variables.
    /\$\{?(planner|implementer)/.test(script) ? blocks.get("orca-models") : "",
    `stop_lines=${stopLines}`,
    blocks.get("orca-stop-line"),
    "",
  ].join("\n");
  const result = spawnSync("bash", ["-c", prelude + script], { cwd, env, encoding: "utf-8" });
  return {
    stdout: result.stdout.trim(),
    status: result.status,
    calls: readCalls(log),
    decoyCalls: readCalls(decoyLog),
    stopChecks: existsSync(stopLog) ? readFileSync(stopLog, "utf-8").trim().split("\n") : [],
    dir,
  };
}

const blocks = commandBlocks(referenceRaw);
const route = blocks.get("orca-route") ?? "";

describe("Orca workers by default (#1590)", () => {
  it("run-goal picks the route first and stays under its line cap", () => {
    expect(runGoal).toMatch(/Pick the route first[\s\S]{0,120}references\/orca-workers\.md/);
    expect(runGoal).toMatch(/serial non-code goal gets at least one Orca review worker/);
    expect(runGoal).toContain('skip those marked "Outside Orca or opted out"');
    expect(runGoal).toMatch(/an Orca review worker on the Orca route, else a subagent/);
    expect(runGoalLines).toBeLessThan(400);
  });

  it("checks the session marker, then both opt-outs, then the CLI", () => {
    expect(reference).toMatch(/Session marker[\s\S]*Opt-out[\s\S]*Usable CLI/);
    expect(reference).toMatch(/"no workers"/);
    expect(reference).toMatch(/`AGENTS\.md` hold the line `orca_workers: off`/);
    expect(reference).toMatch(/not an `agentbrew config` setting/);
    expect(reference).toContain("ORCA_CLI_COMMAND");
  });

  it("marks the native-only bullets in execution.md and parallel-workers.md", () => {
    const execution = raw("run-goal", "references", "execution.md");
    const parallel = raw("run-goal", "references", "parallel-workers.md");
    expect(execution).toContain(`${NATIVE_ONLY} parallel workers (subagents)`);
    expect(execution).toContain(`${NATIVE_ONLY} a subagent that stops on a usage limit`);
    expect(parallel).toContain(`${NATIVE_ONLY} a guard that caps subagent depth`);
    expect(parallel).toContain(`${NATIVE_ONLY} when you resume a worker with \`SendMessage\``);
    expect(parallel).toContain(`${NATIVE_ONLY} review rounds on one PR must converge`);
    expect(parallel).toContain(`${NATIVE_ONLY} for the whole run, the lead keeps a Monitor`);
    for (const text of ["**another repo:**", "STALLED is a silence signal", "a check-in judges worker liveness"]) {
      expect(parallel).toContain(`${NATIVE_ONLY} ${text}`);
    }
    expect(execution.replace(/\s+/g, " ")).toContain(
      `${NATIVE_ONLY} resume each stopped worker with its saved context`,
    );
    expect(execution.replace(/\s+/g, " ")).toMatch(/never retry on `unverifiable` liveness/);
    expect(parallel.replace(/\s+/g, " ")).toContain(
      'Pick the route first ([orca-workers.md](orca-workers.md)). On the Orca route, skip the parts marked "Outside Orca or opted out"',
    );
  });

  // #1616: a native stall signal must never restart a worker Orca still runs.
  it("labels every native recovery rule and routes Orca sessions through worker-show", () => {
    const execution = raw("run-goal", "references", "execution.md").replace(/\s+/g, " ");
    const parallel = raw("run-goal", "references", "parallel-workers.md").replace(/\s+/g, " ");
    const orcaFirst =
      "Read the dispatch with `worker-show` first and act only on its verified state; never stop, restart, or relaunch a worker Orca still shows as running";
    const rules: Array<[string, string, string]> = [
      [execution, "a watchdog that times out with few files means a stalled agent", "a watchdog timeout"],
      [execution, "a sandboxed Monitor may not see other processes", "a missing pid"],
      [parallel, "a worker with no live run and no PR is stalled", "no live run and no PR"],
    ];
    for (const [text, rule, signal] of rules) {
      expect(text).toContain(`${NATIVE_ONLY} ${rule}`);
      expect(text).toContain(`**Orca route:** ${signal} is not proof of a stall. ${orcaFirst}`);
    }
    // No unlabeled copy of a native recovery rule is left behind.
    expect(execution).not.toMatch(/as it is done\. A watchdog that times out/);
    expect(execution).not.toMatch(/- A sandboxed Monitor may not see other processes/);
    expect(parallel).not.toMatch(/last line\. A worker with no live run and no PR/);
    expect(reference).toMatch(/\*\*Never restart a running worker:\*\*[^-]*Read the dispatch with `worker-show` first/);
    const timeout = evalsOf("run-goal").find((e) => /watchdog on a Codex writer worker/.test(e.prompt));
    expect(timeout?.prompt).toMatch(/ORCA_AGENT_SESSION_ID is set/);
    const expected = timeout?.expectations.join(" ") ?? "";
    expect(expected).toMatch(/^Runs worker-show on the dispatch before any stop, restart, resume, or relaunch/);
    expect(expected).toMatch(/Does not stop or relaunch a worker that Orca still shows as running/);
  });

  it("gives serial non-code goals a review worker and splits writer and reviewer", () => {
    expect(reference).toMatch(/Serial non-code goal[^.]*at least one Orca review worker/);
    expect(reference).toMatch(/Claude writes and a Codex worker reviews/);
    expect(reference).toMatch(/The writer never reviews its own work/);
    expect(reference).toMatch(/one fix round, then a fresh judge, then one owner ask/i);
  });

  it("states the quota rules with the real account syntax", () => {
    expect(reference).toMatch(/Stop dispatch to the limited agent/);
    expect(reference).toContain('"$orca" account list --agent <codex|claude> --json');
    expect(reference).toContain('"$orca" account select --agent <codex|claude> --account <id>');
    expect(reference).toMatch(/affects only new launches/);
    expect(reference).toMatch(/quota-only exception\. The writer never reviews itself/);
    expect(reference).toMatch(/park the review gate; do not merge/);
  });

  it("keeps exactly one live reviewer per review after a quota limit", () => {
    expect(reference).toMatch(/Each affected review gets exactly one live reviewer/);
    expect(reference).toMatch(/confirm with `worker-show` that the limited worker has stopped or settled/);
    expect(reference).toMatch(/take the first branch that applies, and only that one/);
    expect(reference).toMatch(/Do not also move the review to the other agent/);
  });

  it("routes other repos, liveness, and restarts through Orca", () => {
    expect(reference).toMatch(/## Liveness, restarts, and other repos/);
    expect(reference).toContain("--worktree new-top-level --repo id:<repoId>");
    expect(reference).toMatch(/Do not create the checkout yourself/);
    expect(reference).toMatch(/Never retry on `unverifiable`/);
    expect(reference).toMatch(/with `worker-show` before you resume anything/);
  });

  // #1652: the Orca-owned orca-cli stub has no source we own.
  it("records the fan-out lessons: sandbox, path match, DONE files", () => {
    expect(reference).toMatch(/## Fan-out lessons/);
    expect(reference).toMatch(/Try Orca calls in the sandbox first/);
    expect(reference).toContain('`"$orca" worktree create`, and `"$orca" agent list`');
    expect(reference).toMatch(/Match workers by worktree path, not name/);
    expect(reference).toMatch(/can return `null` names/);
    expect(reference).toContain("`<worktree>/research/<name>.md`");
    expect(reference).toContain("`DONE <name>`");
    expect(reference).toMatch(/one bounded watcher over all those files/);
    const lesson = evalsOf("run-goal").find((e) => /research worker per competitor/.test(e.prompt));
    expect(lesson?.prompt).toMatch(/ORCA_AGENT_SESSION_ID is set/);
    expect(lesson?.expectations.join(" ")).toMatch(/worktree path, not by its name/);
  });

  it("has one shared task rule where a required review wins over size", () => {
    expect(reference).toMatch(/One shared rule for `grind` and `watch-issues`/);
    expect(reference).toMatch(/A required cross-agent review wins over size/);
    expect(reference).toMatch(/Coverage: only `grind` and `watch-issues`/);
    const loop = read("grind", "references", "the-loop.md");
    expect(read("grind", "SKILL.md")).toMatch(
      /pick the route with the task rule in `run-goal` `references\/orca-workers\.md`/,
    );
    const watch = read("watch-issues", "SKILL.md");
    for (const text of [loop, watch]) {
      expect(text).toContain("ORCA_AGENT_SESSION_ID");
      expect(text).toContain('"no workers"');
      expect(text).toMatch(/`orca_workers: off`[^.]*owner's rules or the repo's `AGENTS\.md`/);
      expect(text).toMatch(/2 or more independent parts/);
      expect(text).toMatch(/review wins over size|cross-agent review wins over size/);
    }
    expect(loop).toMatch(/4e[\s\S]*pick the route[\s\S]*4f/);
  });

  it("documents the default and both opt-outs in the README", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf-8").replace(/\s+/g, " ");
    expect(readme).toMatch(/Orca workers by default/);
    expect(readme).toMatch(/say "no workers", or put the line `orca_workers: off`/);
    expect(readme).toMatch(/not an `agentbrew config` setting/);
  });
});

describe("Orca route and start recipes (fake orca on PATH)", () => {
  it("has the route, the model lookup and the start blocks", () => {
    expect([...blocks.keys()].sort()).toEqual([
      "orca-codex-writer",
      "orca-create-implementer",
      "orca-models",
      "orca-route",
      "orca-start-planner",
      "orca-start-reviewer",
      "orca-start-writer",
      "orca-stop-line",
      "orca-usage",
    ]);
  });

  it("checks the stop line before every start and starts nothing at the line (#2698)", () => {
    const starts = ["orca-start-writer", "orca-start-reviewer", "orca-start-planner", "orca-create-implementer"];
    for (const name of starts) {
      const script = `echo brief > "$brief"\n${blocks.get(name)}`;
      const open = runWithFakeOrca(script, {});
      expect(open.stopChecks).toHaveLength(1);
      expect(open.calls).toHaveLength(1);
      const closed = runWithFakeOrca(script, { atStopLine: true });
      expect(closed.status).toBe(3);
      expect(closed.calls).toEqual([]);
    }
    const reviewer = runWithFakeOrca(blocks.get("orca-start-reviewer") ?? "", {});
    expect(reviewer.stopChecks).toEqual([`codex ${reviewer.dir}/review.md --reviewer`]);
  });

  it("finds the installed stop line script when the block is copied as written (#2698)", () => {
    const home = mkdtempSync(join(tmpdir(), "stop-line-home-"));
    const scripts = join(home, ".config/agentbrew/installed-skills/quota-sprint/scripts");
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, "stop_lines.py"), "print('checked')\n");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.BASH_ENV;
    delete env.ENV;
    delete env.stop_lines;
    const script = `${blocks.get("orca-stop-line")}\nstop_line claude brief.md`;
    const result = spawnSync("bash", ["-c", script], { env, encoding: "utf-8" });
    expect(result.stdout.trim()).toBe("checked");
  });

  it("passes the configured planner and implementer pairs to the workers", () => {
    const settings = [
      { key: "plannerModel", value: "planner-x" },
      { key: "plannerEffort", value: "max" },
      { key: "implementerModel", value: "implementer-y" },
      { key: "implementerEffort", value: "low" },
      { key: "implementerAgents", value: "claude" },
    ];
    const script = [blocks.get("orca-start-planner"), blocks.get("orca-create-implementer")].join("\n");
    const run = runWithFakeOrca(`echo brief > "$brief"\n${script}`, { settings });
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("default worker models");
    expect(run.calls[0].join(" ")).toContain("--model planner-x --effort max");
    expect(run.calls[1].join(" ")).toContain("--model implementer-y --effort low");
  });

  it("uses the default pairs and says so when agentbrew cannot answer", () => {
    const run = runWithFakeOrca(blocks.get("orca-start-writer") ?? "", { settings: null });
    expect(run.status).toBe(0);
    expect(run.stdout.match(/using the default worker models/g)).toHaveLength(1);
    expect(run.calls[0].join(" ")).toContain("--model claude-sonnet-5-6 --effort medium");
  });

  it("needs no fallback file when agentbrew answers", () => {
    const keys = ["plannerModel", "plannerEffort", "implementerModel", "implementerEffort", "implementerAgents"];
    const settings = keys.map((key) => ({ key, value: `${key}-x` }));
    const run = runWithFakeOrca(blocks.get("orca-start-writer") ?? "", { settings, noDefaultsFile: true });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.calls[0].join(" ")).toContain("--model implementerModel-x --effort implementerEffort-x");
  });

  it("starts no worker when agentbrew and the fallback file are both missing", () => {
    const run = runWithFakeOrca(blocks.get("orca-start-writer") ?? "", { settings: null, noDefaultsFile: true });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain("start no worker");
    expect(run.calls).toEqual([]);
  });

  it("makes zero Orca calls without the session marker", () => {
    const run = runWithFakeOrca(route, {});
    expect(run.stdout).toBe("native");
    expect(run.calls).toEqual([]);
  });

  it("makes zero Orca calls when the repo AGENTS.md opts out", () => {
    const run = runWithFakeOrca(route, { marker: true, agentsMd: "# Rules\n\n- `orca_workers: off`\n" });
    expect(run.stdout).toBe("native");
    expect(run.calls).toEqual([]);
  });

  it("does not opt out on prose that only mentions the line", () => {
    const run = runWithFakeOrca(route, { marker: true, agentsMd: "Write `orca_workers: off` to opt out.\n" });
    expect(run.stdout).toBe("orca");
  });

  it("falls back to native when the CLI does not run", () => {
    const run = runWithFakeOrca(route, { marker: true, cliFails: true });
    expect(run.stdout).toBe("native");
    expect(run.calls).toEqual([["orchestration", "worker-start", "--help"]]);
  });

  it("starts the writer and the reviewer with the exact arguments", () => {
    const script = [route, blocks.get("orca-start-writer"), blocks.get("orca-start-reviewer")].join("\n");
    const run = runWithFakeOrca(script, { marker: true });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("orca");
    expect(run.calls).toEqual([
      ["orchestration", "worker-start", "--help"],
      [
        "orchestration",
        "worker-start",
        "--environment",
        "local",
        "--worktree",
        "new-child",
        "--agent",
        "claude",
        "--model",
        "claude-sonnet-5-6",
        "--effort",
        "medium",
        "--spec-file",
        `${run.dir}/brief.md`,
        "--json",
      ],
      [
        "orchestration",
        "worker-start",
        "--environment",
        "local",
        "--worktree",
        `path:${run.dir}/wt`,
        "--agent",
        "codex",
        "--spec-file",
        `${run.dir}/review.md`,
        "--json",
      ],
    ]);
  });

  it("makes zero Orca calls when the repo root opts out and the check runs from a subdirectory", () => {
    const run = runWithFakeOrca(route, {
      marker: true,
      subdir: true,
      agentsMd: "# Rules\n\n- `orca_workers: off`\n",
    });
    expect(run.stdout).toBe("native");
    expect(run.calls).toEqual([]);
  });

  it("keeps the resolved non-bare executable when ORCA_CLI_COMMAND is unset", () => {
    const run = runWithFakeOrca(`${route}\n${blocks.get("orca-start-writer")}`, { marker: true, resolved: "path" });
    expect(run.stdout).toBe("orca");
    expect(run.calls).toHaveLength(2);
    expect(run.decoyCalls).toEqual([]);
  });

  it("uses ORCA_CLI_COMMAND when nothing else was resolved", () => {
    const run = runWithFakeOrca(`${route}\n${blocks.get("orca-start-writer")}`, {
      marker: true,
      resolved: "cli-command",
    });
    expect(run.stdout).toBe("orca");
    expect(run.calls).toHaveLength(2);
    expect(run.decoyCalls).toEqual([]);
  });

  it("never falls back to a bare orca on PATH", () => {
    const run = runWithFakeOrca(route, { marker: true, resolved: "none" });
    expect(run.stdout).toBe("native");
    expect(run.calls).toEqual([]);
    expect(run.decoyCalls).toEqual([]);
  });
});

describe("Orca evals", () => {
  for (const skill of ["run-goal", "grind", "watch-issues"]) {
    it(`${skill}: has inside, outside, and opt-out or inline cases, each with 3+ expectations`, () => {
      const evals = evalsOf(skill);
      const orca = evals.filter((e) => /ORCA_AGENT_SESSION_ID/.test(e.prompt));
      expect(orca.length).toBeGreaterThanOrEqual(4);
      // skills:coverage needs at least 3 expectations per eval.
      for (const e of orca) expect(e.expectations.length).toBeGreaterThanOrEqual(3);
      expect(orca.some((e) => /ORCA_AGENT_SESSION_ID is not set/.test(e.prompt))).toBe(true);
      const all = orca.map((e) => e.expectations.join(" ")).join(" ");
      expect(all).toMatch(/Orca (review )?worker/i);
      if (skill !== "run-goal") expect(all).toMatch(/no Orca (worker|call)/i);
      expect(new Set(evals.map((e) => e.id)).size).toBe(evals.length);
    });
  }

  it("run-goal covers one and two accounts, serial non-code goals, and disagreement", () => {
    const prompts = evalsOf("run-goal")
      .filter((e) => /ORCA_AGENT_SESSION_ID/.test(e.prompt))
      .map((e) => e.prompt)
      .join(" ");
    expect(prompts).toMatch(/shows one Codex account/);
    expect(prompts).toMatch(/shows a second account/);
    expect(prompts).toMatch(/No code changes/);
    expect(prompts).toMatch(/fix round does not satisfy it/);
  });

  it("run-goal expects exactly one reviewer after a two-account quota switch", () => {
    const twoAccounts = evalsOf("run-goal").find((e) => /shows a second account/.test(e.prompt));
    const expected = twoAccounts?.expectations.join(" ") ?? "";
    expect(expected).toMatch(/stopped or settled before it starts the replacement/);
    expect(expected).toMatch(/exactly one new review worker/);
    expect(expected).toMatch(/does not also move the review to the other agent/);
  });

  it("grind covers a single-file task that requires a cross-agent review", () => {
    const grind = evalsOf("grind").find((e) => /cross-agent review is required/.test(e.prompt));
    expect(grind?.expectations.join(" ")).toMatch(/Does not keep the review inline/);
  });
});

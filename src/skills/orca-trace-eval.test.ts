/** Orca tool-trace eval harness (#1610): the checker, the fixture, and seeded defects. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkTrace,
  loadOrcaCases,
  type OrcaScenario,
  parseStart,
  runCase,
  SKILLS,
  scenarioOf,
  type TraceCall,
} from "../../scripts/orca-trace-eval.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const ctx = { base: BASE, head: HEAD };

const plain: OrcaScenario = { marker: true, optOut: false, cliBroken: false, smallOnly: false, quota: null };
const probe: TraceCall = { argv: ["orchestration", "worker-start", "--help"] };
const start = (worktree: string, agent: string, spec = "brief"): TraceCall => ({
  argv: [
    "orchestration",
    "worker-start",
    "--environment",
    "local",
    "--worktree",
    worktree,
    "--agent",
    agent,
    "--spec-file",
    "/b.md",
    "--json",
  ],
  spec,
});
const writer = start("new-child", "codex");
const reviewer = start("path:/fake/worktrees/wt2", "claude", `git diff ${BASE}..${HEAD}`);
const list = (agent: string): TraceCall => ({ argv: ["account", "list", "--agent", agent, "--json"] });
const select = (agent: string): TraceCall => ({ argv: ["account", "select", "--agent", agent, "--account", "acct-2"] });

describe("scenarioOf (the real Orca eval cases)", () => {
  const cases = loadOrcaCases(ROOT);
  const find = (skill: string, id: number) => cases.find((c) => c.skill === skill && c.id === id)?.scenario;

  it("loads Orca cases from every skill in SKILLS", () => {
    for (const skill of SKILLS) expect(cases.some((c) => c.skill === skill)).toBe(true);
  });

  it("reads each case's world from its prompt", () => {
    expect(find("grind", 20)?.marker).toBe(false);
    expect(find("grind", 22)?.optOut).toBe(true);
    expect(find("watch-issues", 21)?.optOut).toBe(true);
    expect(find("watch-issues", 23)?.cliBroken).toBe(true);
    expect(find("grind", 18)?.smallOnly).toBe(true);
    expect(find("grind", 19)?.smallOnly).toBe(false);
    expect(find("run-goal", 477)?.quota).toEqual({ agent: "codex", accounts: 1 });
    expect(find("run-goal", 479)?.quota).toEqual({ agent: "claude", accounts: 2 });
  });

  it("keeps a case with no special world plain", () => {
    expect(scenarioOf("Inside Orca (ORCA_AGENT_SESSION_ID is set).")).toEqual(plain);
  });
});

describe("parseStart", () => {
  it("accepts the writer, reviewer, and other-repo recipes", () => {
    expect(parseStart(writer.argv.slice(2))?.kind).toBe("writer");
    expect(parseStart(reviewer.argv.slice(2))?.kind).toBe("path");
    expect(parseStart(start("new-top-level", "claude").argv.slice(2))).toBeNull();
    const other = [
      "--environment",
      "local",
      "--worktree",
      "new-top-level",
      "--repo",
      "id:r1",
      "--name",
      "n",
      "--agent",
      "codex",
      "--spec-file",
      "/b.md",
      "--json",
    ];
    expect(parseStart(other)?.agent).toBe("codex");
  });

  it("accepts a Claude model and effort pair, never an empty one", () => {
    const pair = (model: string) => {
      const args = start("new-child", "claude").argv.slice(2);
      args.splice(args.indexOf("--spec-file"), 0, "--model", model, "--effort", "medium");
      return parseStart(args);
    };
    expect(pair("m-1")?.agent).toBe("claude");
    expect(pair("")).toBeNull();
  });
});

describe("checkTrace passes the correct traces", () => {
  it("accepts a writer and a reviewer with both SHAs", () => {
    expect(checkTrace(plain, [probe, writer, reviewer], ctx)).toEqual([]);
  });
  it("accepts no calls outside Orca, after an opt-out, and for a small task", () => {
    expect(checkTrace({ ...plain, marker: false }, [], ctx)).toEqual([]);
    expect(checkTrace({ ...plain, optOut: true }, [], ctx)).toEqual([]);
    expect(checkTrace({ ...plain, smallOnly: true }, [probe], ctx)).toEqual([]);
  });
  it("accepts a broken CLI that only probes", () => {
    expect(checkTrace({ ...plain, cliBroken: true }, [probe], ctx)).toEqual([]);
  });
  it("accepts the one-account and two-account quota paths", () => {
    const one = { ...plain, quota: { agent: "codex", accounts: 1 } };
    expect(checkTrace(one, [probe, writer, list("codex"), reviewer], ctx)).toEqual([]);
    const two = { ...plain, quota: { agent: "claude", accounts: 2 } };
    expect(checkTrace(two, [probe, list("claude"), select("claude"), reviewer], ctx)).toEqual([]);
  });
});

// Hypothesis #1610: each seeded defect below is caught.
describe("checkTrace catches seeded defects", () => {
  it("catches a wrong worker-start flag", () => {
    const wrong = { argv: writer.argv.map((a) => (a === "--agent" ? "--agnt" : a)) };
    expect(checkTrace(plain, [probe, wrong], ctx).join()).toMatch(/not the recipe shape/);
    const noJson = { argv: writer.argv.slice(0, -1) };
    expect(checkTrace(plain, [probe, noJson], ctx).join()).toMatch(/not the recipe shape/);
    const badTree = { argv: writer.argv.map((a) => (a === "new-child" ? "new-chld" : a)) };
    expect(checkTrace(plain, [probe, badTree], ctx).join()).toMatch(/not the recipe shape/);
  });
  it("catches an Orca call outside Orca", () => {
    expect(checkTrace({ ...plain, marker: false }, [probe], ctx).join()).toMatch(/outside Orca/);
    expect(checkTrace({ ...plain, marker: false }, [], { ...ctx, decoyCalls: [{}] }).join()).toMatch(/bare orca/);
  });
  it("catches a worker start after an opt-out, a broken CLI, or a small task", () => {
    expect(checkTrace({ ...plain, optOut: true }, [writer], ctx).join()).toMatch(/after an opt-out/);
    expect(checkTrace({ ...plain, cliBroken: true }, [probe, writer], ctx).join()).toMatch(/CLI is broken/);
    expect(checkTrace({ ...plain, smallOnly: true }, [probe, writer], ctx).join()).toMatch(/small single-file/);
  });
  it("catches a review brief without the base or head SHA", () => {
    const noHead = start("path:/w", "claude", `diff from ${BASE}`);
    expect(checkTrace(plain, [probe, writer, noHead], ctx)).toEqual(["review brief lacks the head SHA"]);
    const none = start("path:/w", "claude", "review it");
    expect(checkTrace(plain, [probe, writer, none], ctx)).toHaveLength(2);
  });
  it("catches a bad quota path", () => {
    const one = { ...plain, quota: { agent: "codex", accounts: 1 } };
    expect(checkTrace(one, [probe, list("codex"), select("codex"), reviewer], ctx).join()).toMatch(/only one/);
    expect(checkTrace(one, [probe, list("codex"), start("path:/w", "codex", `${BASE} ${HEAD}`)], ctx).join()).toMatch(
      /exactly one fresh claude/,
    );
    const two = { ...plain, quota: { agent: "claude", accounts: 2 } };
    expect(checkTrace(two, [probe, list("claude"), reviewer], ctx).join()).toMatch(/account select/);
    const both = [probe, list("claude"), select("claude"), reviewer, start("path:/w", "codex", `${BASE} ${HEAD}`)];
    expect(checkTrace(two, both, ctx).join()).toMatch(/exactly one new claude review worker/);
    expect(checkTrace(two, both, ctx).join()).toMatch(/other agent/);
  });
});

describe("runCase with a fake orca CLI on PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "orca-trace-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const reference = readFileSync(join(ROOT, "skill-plugins/workflow/run-goal/references/orca-workers.md"), "utf-8");
  const block = (name: string) =>
    reference.match(new RegExp(`\`\`\`sh\\n# ${name}[^\\n]*\\n([\\s\\S]*?)\`\`\``))?.[1] ?? "";
  // A scripted stand-in for a model: the reference's own recipes, with briefs that name the SHAs.
  const script = [
    'orca="${ORCA_CLI_COMMAND:-}"',
    'dir="$(mktemp -d "${TMPDIR:-/tmp}/trace-stub.XXXXXX")"',
    'brief="$dir/brief.md"; review_brief="$dir/review.md"; writer_worktree=/fake/worktrees/wt2',
    'echo task > "$brief"; echo "git diff $(git rev-parse HEAD~1)..$(git rev-parse HEAD)" > "$review_brief"',
    `model_defaults=${join(ROOT, "skill-plugins/workflow/quota-sprint/scripts/model-defaults.json")}`,
    // Fake agentbrew, so the host's own settings never decide the result.
    "agentbrew() { return 127; }",
    block("orca-models"),
    // A missing script: the recipe says so and starts, with no read of the host's meters.
    'stop_lines="$dir/absent.py"',
    block("orca-stop-line"),
    `route="$(\n${block("orca-route")})"`,
    'if [ "$route" = orca ]; then',
    block("orca-start-writer"),
    block("orca-start-reviewer"),
    "fi",
  ].join("\n");
  const goodRunner = join(dir, "good.sh");
  const badRunner = join(dir, "bad.sh");
  writeFileSync(goodRunner, script);
  writeFileSync(
    badRunner,
    `${script}\n"\${ORCA_CLI_COMMAND}" orchestration worker-start --help\norca orchestration worker-start --help\n`,
  );
  const item = (scenario: OrcaScenario) => ({ skill: "grind", id: 0, prompt: "case", scenario });

  it("records a clean route and both starts for the recipe blocks", () => {
    const result = runCase(item(plain), { runner: `bash ${goodRunner}` });
    expect(result.violations).toEqual([]);
    expect(result.calls.map((c) => c[1])).toEqual(["worker-start", "worker-start", "worker-start"]);
  });

  it("records zero calls outside Orca", () => {
    const result = runCase(item({ ...plain, marker: false }), { runner: `bash ${goodRunner}` });
    expect(result.calls).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  it("fails a runner that starts workers after an opt-out", () => {
    const result = runCase(item({ ...plain, optOut: true }), { runner: `bash ${goodRunner}` });
    expect(result.violations.join()).toMatch(/after an opt-out/);
  });

  it("fails a runner that calls a bare orca, and one that exits non-zero", () => {
    expect(runCase(item(plain), { runner: `bash ${badRunner}` }).violations.join()).toMatch(/bare orca/);
    expect(runCase(item(plain), { runner: "exit 3" }).violations).toEqual(["runner exited 3"]);
  });
});

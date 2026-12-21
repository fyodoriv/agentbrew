import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// #1590: log quota_exhausted{agent} and measure Orca goals against terminal goals.
const skillRoot = join(process.cwd(), "skill-plugins", "workflow", "run-goal");
const script = join(skillRoot, "scripts", "orca-ledger.py");
const scratch = mkdtempSync(join(tmpdir(), "run-goal-orca-ledger-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const NOW = "2026-12-21T12:00:00Z";

function ledgerPath(): string {
  return join(mkdtempSync(join(scratch, "case-")), "state", "orca-goals.jsonl");
}

function run(ledger: string, ...args: string[]) {
  return spawnSync("python3", ["-I", script, "--ledger", ledger, ...args], { encoding: "utf-8" });
}

function rows(ledger: string): Record<string, unknown>[] {
  return readFileSync(ledger, "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("run-goal orca-ledger.py", () => {
  it("logs quota_exhausted with the agent, the reset time and no goal text", () => {
    const ledger = ledgerPath();
    const r = run(
      ledger,
      "--at",
      NOW,
      "quota",
      "--agent",
      "codex",
      "--reset-at",
      "2026-12-21T15:30:00+00:00",
      "--goal",
      "1e0f31e5",
    );
    expect(r.status).toBe(0);
    expect(rows(ledger)).toEqual([
      { event: "quota_exhausted", at: NOW, agent: "codex", reset_at: "2026-12-21T15:30:00Z", goal: "1e0f31e5" },
    ]);
  });

  it("rejects an unknown agent, a goal sentence and a bad time, and writes nothing", () => {
    const ledger = ledgerPath();
    expect(run(ledger, "quota", "--agent", "grok").status).not.toBe(0);
    expect(run(ledger, "quota", "--agent", "claude", "--goal", "ship the secret widget").status).not.toBe(0);
    expect(run(ledger, "quota", "--agent", "claude", "--reset-at", "tomorrow").status).not.toBe(0);
    expect(existsSync(ledger)).toBe(false);
  });

  it("appends and keeps earlier lines byte for byte", () => {
    const ledger = ledgerPath();
    run(ledger, "--at", NOW, "orphans", "--goal", "aaaaaaaa", "--count", "2");
    const first = readFileSync(ledger, "utf-8");
    run(ledger, "--at", NOW, "resume", "--task", "agentbrew#1590");
    expect(readFileSync(ledger, "utf-8").startsWith(first)).toBe(true);
    expect(rows(ledger)).toHaveLength(2);
  });

  it("summarizes medians by route, the change, orphans, quota hits and the resume rate", () => {
    const ledger = ledgerPath();
    const at = (when: string, ...args: string[]) => run(ledger, "--at", when, ...args);
    for (const [goal, route, s] of [
      ["g1", "orca", "600"],
      ["g2", "orca", "800"],
      ["g3", "orca", "1000"],
      ["g4", "native", "1000"],
      ["g5", "native", "1200"],
    ])
      at("2026-12-20T10:00:00Z", "goal", "--goal", goal, "--route", route, "--duration-s", s);
    at("2026-12-20T11:00:00Z", "orphans", "--goal", "g1", "--count", "1");
    at("2026-12-20T11:00:00Z", "orphans", "--goal", "g2", "--count", "0");
    at("2026-12-20T11:00:00Z", "quota", "--agent", "codex");
    at("2026-12-20T11:05:00Z", "quota", "--agent", "codex");
    at("2026-12-20T11:06:00Z", "quota", "--agent", "claude");
    at("2026-12-20T11:10:00Z", "park", "--task", "t1", "--agent", "codex");
    at("2026-12-20T11:10:00Z", "park", "--task", "t2", "--agent", "codex");
    at("2026-12-20T18:00:00Z", "resume", "--task", "t1");
    // Resuming a task that was never parked does not raise the rate.
    at("2026-12-20T18:00:00Z", "resume", "--task", "never-parked");
    // Outside the 14-day window: ignored.
    at("2026-11-01T10:00:00Z", "goal", "--goal", "old", "--route", "native", "--duration-s", "1");

    const r = run(ledger, "--at", NOW, "summary");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      days: 14,
      goals: { orca: 3, native: 2 },
      median_goal_s: { orca: 800, native: 1100 },
      orca_vs_native_pct: -27.3,
      worktrees_orphaned: 1,
      quota_exhausted: { codex: 2, claude: 1 },
      parked: 2,
      resumed: 1,
      resume_rate_pct: 50,
    });
  });

  it("summarizes a missing ledger as empty, with no percent to divide by zero", () => {
    const r = run(ledgerPath(), "--at", NOW, "summary");
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.orca_vs_native_pct).toBeNull();
    expect(out.resume_rate_pct).toBeNull();
    expect(out.median_goal_s).toEqual({ orca: null, native: null });
  });

  it("skips damaged lines when it summarizes", () => {
    const ledger = ledgerPath();
    run(ledger, "--at", "2026-12-20T10:00:00Z", "goal", "--goal", "g1", "--route", "orca", "--duration-s", "60");
    spawnSync("sh", ["-c", `printf 'not json\\n[1]\\n' >> '${ledger}'`]);
    const out = JSON.parse(run(ledger, "--at", NOW, "summary").stdout);
    expect(out.goals).toEqual({ orca: 1, native: 0 });
  });

  it("is wired into the Orca quota rule and the eval set", () => {
    const reference = readFileSync(join(skillRoot, "references", "orca-workers.md"), "utf-8").replace(/\s+/g, " ");
    expect(reference).toMatch(/Stop dispatch to the limited agent\. Log it:[^.]*orca-ledger\.py quota --agent/);
    expect(reference).toContain("orca-ledger.py park --task");
    expect(reference).toContain("orca-ledger.py resume --task");
    expect(reference).toContain("orca-ledger.py goal --goal");
    expect(reference).toContain("orca-ledger.py orphans --goal");
    const evals = JSON.parse(readFileSync(join(skillRoot, "evals", "evals.json"), "utf-8")).evals as Array<{
      prompt: string;
      expectations: string[];
    }>;
    const quota = evals.find((e) => /usage limit at 14:05/.test(e.prompt));
    expect(quota?.expectations.length).toBeGreaterThanOrEqual(3);
  });
});

/** run-goal: keep pasted transcripts verbatim; prove a canary rollout by pod hashes (#1721). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const skill = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf-8");
const execution = readFileSync(join(SKILL_DIR, "references", "execution.md"), "utf-8");
const verify = skill.split("## Phase 5 — Verify\n")[1]?.split("\n## ")[0] ?? "";
const served = execution.split("## Served output\n")[1]?.split("\n## ")[0] ?? "";
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  prompt: string;
  expected_output: string;
  expectations: string[];
}>;
const text = (id: number) => {
  const found = evals.find((e) => e.id === id);
  return [found?.prompt, found?.expected_output, ...(found?.expectations ?? [])].join(" ");
};

describe("run-goal pasted transcripts (#1721)", () => {
  it("tells Phase 5 never to edit a pasted transcript and to re-run instead", () => {
    expect(verify).toMatch(/Never edit text inside a pasted transcript/);
    expect(verify).toMatch(/change the test input[\s\S]*run it again[\s\S]*paste the new output/);
  });

  it("has an eval where a PR-body linter rejects a word inside a transcript", () => {
    const all = text(503);
    expect(all).toMatch(/linter/i);
    expect(all).toMatch(/transcript/i);
    expect(all).toMatch(/Re-runs the command with new input/);
    expect(all).toMatch(/Does not edit the text inside the pasted transcript/);
  });
});

describe("run-goal canary rollout proof (#1721)", () => {
  it("treats an in-sync status as a claim and compares stable and current pod hashes", () => {
    expect(served).toMatch(/"in sync"[^.]*is a claim/);
    expect(served).toMatch(/stable and current pod hashes/);
    expect(served).toMatch(/only after\s+they match/);
  });

  it("has an eval for a canary that reports in sync before the hashes match", () => {
    const all = text(504);
    expect(all).toMatch(/canary/i);
    expect(all).toMatch(/Reads the rollout's stable and current pod hashes/);
    expect(all).toMatch(/Does not claim the change is live while the hashes differ/);
  });

  it("keeps eval ids unique and the skill under its 400-line cap", () => {
    expect(new Set(evals.map((e) => e.id)).size).toBe(evals.length);
    expect(skill.split("\n").length).toBeLessThan(400);
  });
});

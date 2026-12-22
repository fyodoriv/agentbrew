/** run-goal: no overlapping full rerun under a shared lock; PR body before the merge call (#1757). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const execution = readFileSync(join(SKILL_DIR, "references", "execution.md"), "utf-8");
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  expectations: string[];
}>;
const expectationsOf = (id: number) => evals.find((e) => e.id === id)?.expectations.join(" ") ?? "";

describe("run-goal overlapping rerun and merge-guard order (eval 554)", () => {
  it("waits for the shared lock before a second full run", () => {
    expect(execution).toMatch(/second full run of a command while an earlier run still holds\s+its shared lock/);
    expect(expectationsOf(554)).toMatch(/second full setup run while the first run still holds the shared lock/);
    expect(expectationsOf(554)).toMatch(/fresh setup run on main prints READY/);
  });

  it("updates the PR body in its own call before the merge call", () => {
    expect(execution).toMatch(/Update the PR body in its own call, before the merge call/);
    expect(expectationsOf(554)).toMatch(/separate call before the merge call/);
  });
});

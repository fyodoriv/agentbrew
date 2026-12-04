/** run-goal: keep research fixtures beside the answer; label partly verified rows honestly (#483). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const judges = readFileSync(join(SKILL_DIR, "references", "goal-judges.md"), "utf-8");
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  prompt: string;
  expectations: string[];
}>;

describe("run-goal research fixtures (#483)", () => {
  it("tells the runner where fixtures live and how to label rows", () => {
    expect(judges).toMatch(/put its fixtures beside the judged file/);
    expect(judges).toMatch(/end the log with an exit line/);
    expect(judges).toMatch(/One dry-run part makes the row "partly verified"/);
  });

  it("has an eval for a research pick backed by live fixtures", () => {
    const found = evals.find((e) => e.id === 483);
    expect(found).toBeDefined();
    const expectations = found?.expectations.join(" ") ?? "";
    expect(expectations).toMatch(/next to the judged answer file/);
    expect(expectations).toMatch(/explicit exit line/);
    expect(expectations).toMatch(/partly verified/);
    expect(expectations).toMatch(/from the labelled rows/);
  });

  it("keeps eval ids unique", () => {
    expect(new Set(evals.map((e) => e.id)).size).toBe(evals.length);
  });
});

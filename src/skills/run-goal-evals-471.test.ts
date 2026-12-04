/** run-goal: pin the baseline's commit and scope; report a missed research target (#471). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const skill = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf-8");
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  prompt: string;
  expectations: string[];
}>;

describe("run-goal baseline scope (#471)", () => {
  it("tells Phase 2 to pin the baseline and name both scopes", () => {
    expect(skill).toMatch(/Pin it to a commit, and name its scope/);
    expect(skill).toMatch(/name both scopes in the\s+contract/);
    expect(skill).toMatch(/never\s+rescales the target/);
  });

  it("has an eval for a wider intake set than the metric command", () => {
    const found = evals.find((e) => e.id === 471);
    expect(found).toBeDefined();
    const expectations = found?.expectations.join(" ") ?? "";
    expect(expectations).toMatch(/Pins the baseline to a commit/);
    expect(expectations).toMatch(/both scopes/);
    expect(expectations).toMatch(/one shared script/);
    expect(expectations).toMatch(/without rescaling the target/);
  });

  it("keeps eval ids unique and the skill under 500 lines", () => {
    expect(new Set(evals.map((e) => e.id)).size).toBe(evals.length);
    expect(skill.split("\n").length).toBeLessThan(500);
  });
});

/** watch-issues: a second vendor reviews a change before each merge (#1549). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "watch-issues");
const read = (...parts: string[]) => readFileSync(join(SKILL, ...parts), "utf-8");
const evals = JSON.parse(read("evals", "evals.json")).evals as Array<{ prompt: string; expectations: string[] }>;

describe("watch-issues second review (#1549)", () => {
  it("names the review step before a merge", () => {
    const skill = read("SKILL.md").replace(/\s+/g, " ");
    expect(skill).toMatch(/Before each merge, \[a second vendor reviews it\]\(references\/second-review\.md\)/);
    expect(skill).toMatch(/`cross-review-pending`: no merge/);
  });

  it("falls back to a fresh chat of the same vendor and says so", () => {
    const reference = read("references", "second-review.md");
    expect(reference).toMatch(/codex review --base "\$base"/);
    expect(reference).toMatch(/fresh chat of the writer's vendor/);
    expect(reference).toMatch(/same-vendor review: no second vendor signed in/);
  });

  it("has an eval for a machine with no second vendor", () => {
    const found = evals.find((e) => /codex login status` exits 1/.test(e.prompt));
    expect(found?.expectations).toHaveLength(3);
  });
});

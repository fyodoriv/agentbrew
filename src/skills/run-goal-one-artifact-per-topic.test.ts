import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
// Flatten line wraps so a phrase matches wherever the markdown breaks it.
const read = (...parts: string[]) => readFileSync(join(root, ...parts), "utf8").replace(/\s+/g, " ");
const skill = read("SKILL.md");
const report = read("references", "goal-report.md");
const contract = read("references", "goal-contract.md");
const section = report.split("## One artifact per topic")[1]?.split(" ## ")[0] ?? "";
const evals = JSON.parse(readFileSync(join(root, "evals", "evals.json"), "utf8")).evals as Array<{
  id: number;
  prompt: string;
  expected_output: string;
  expectations: string[];
}>;

describe("run-goal keeps one canonical artifact per topic (#1722)", () => {
  it("points from the order of work to the rule", () => {
    expect(skill).toMatch(/one Artifact per topic: search before you publish, and edit in place/);
    expect(skill).toContain("references/goal-report.md#one-artifact-per-topic");
  });

  it("searches first, edits in place, and asks once per duplicate", () => {
    expect(section).toMatch(/search the owner's artifacts for the same topic[\s\S]*ticket or issue key/);
    expect(section).toMatch(/edit it in place[\s\S]*Do not create another Artifact for the same topic/);
    expect(section).toMatch(/ask once which to delete\. Delete only with a yes for each item/);
    expect(section).toMatch(/link only that one/);
  });

  it("records the canonical artifact in the contract", () => {
    expect(contract).toMatch(/\*\*Report artifact\*\*: <id or link of the one canonical Artifact per topic/);
  });

  it("has eval 553 for a goal whose scope changes mid-run", () => {
    const fixture = evals.find(({ id }) => id === 553);
    expect(fixture?.prompt).toMatch(/scope then changes twice[\s\S]*new gaps[\s\S]*new proof/);
    const expected = fixture?.expectations.join(" ") ?? "";
    expect(expected).toMatch(/edits the existing Artifact in place/);
    expect(expected).toMatch(/creates no new Artifact for the same topic/);
    expect(expected).toMatch(/asks once to delete it, with a yes per item/);
  });
});

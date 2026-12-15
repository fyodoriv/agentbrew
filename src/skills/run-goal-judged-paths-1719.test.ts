/** run-goal: judged paths added between judge rounds reach the next round (#1719). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  prompt: string;
  expectations: string[];
}>;
const judgesDoc = readFileSync(join(SKILL_DIR, "references", "goal-judges.md"), "utf-8").replace(/\s+/g, " ");

describe("run-goal judged paths (#1719)", () => {
  it("has an eval for /goal deliver on a merged PR plus a saved chat draft", () => {
    const cases = evals.filter((e) => /\/goal deliver/.test(e.prompt) && /chat draft/i.test(e.prompt));
    expect(cases).toHaveLength(1);
    const text = cases[0]?.expectations.join(" ") ?? "";
    expect(text).toMatch(/saver read-back/i);
    expect(text).toMatch(/merge approval/i);
    expect(text).toMatch(/Judged paths: before the first judge prompt/);
  });

  it("documents that the judged-paths list grows but never shrinks", () => {
    expect(judgesDoc).toMatch(/can grow mid-goal but never shrink/);
    expect(judgesDoc).not.toMatch(/never reaches the list/);
  });
});

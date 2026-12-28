/** run-goal: fact-check the exact text before a write to a shared sheet (#1320). */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const cases = readdirSync(join(SKILL_DIR, "evals", "cases")).map(
  (file) =>
    JSON.parse(readFileSync(join(SKILL_DIR, "evals", "cases", file), "utf-8")) as {
      prompt: string;
      expectations: string[];
    },
);

describe("run-goal shared sheet writes (#1320)", () => {
  it("checks the exact text before the write and keeps a snapshot", () => {
    const text = readFileSync(join(SKILL_DIR, "references", "execution.md"), "utf-8");
    expect(text).toMatch(/A shared sheet or doc: save a snapshot first/);
    expect(text).toMatch(/exact text before the write, not after it/);
  });

  it("has an eval for a run that wrote first and judged later", () => {
    const found = cases.find((c) => /shared team goals sheet/.test(c.prompt));
    expect(found?.expectations).toHaveLength(3);
  });
});

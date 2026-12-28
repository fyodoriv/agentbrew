/** run-goal: which rule wins when a repo rule limits retro writes (#1441). */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const read = (...parts: string[]) => readFileSync(join(SKILL_DIR, ...parts), "utf-8");
const cases = readdirSync(join(SKILL_DIR, "evals", "cases")).map(
  (file) => JSON.parse(read("evals", "cases", file)) as { prompt: string; expectations: string[] },
);

describe("run-goal retro against a repo rule (#1441)", () => {
  it("states the rule with its two sources", () => {
    const retro = read("references", "retro.md");
    const rule = retro.slice(retro.indexOf("### A repo rule limits retro writes"));
    expect(rule).toMatch(/\*\*owner's standing approval\*\*/);
    expect(rule).toMatch(/\*\*goal repo's rules\*\*/);
    expect(rule).toMatch(/The standing approval wins/);
    expect(rule).toMatch(/forbid work outside its folder/);
    expect(rule).toMatch(/task TASKS\.md#<id>, write not attempted: <rule>/);
  });

  it("points to the rule from the retro phase", () => {
    expect(read("SKILL.md")).toMatch(/references\/retro\.md#a-repo-rule-limits-retro-writes/);
  });

  it("has an eval for a repo rule that keeps retro updates in its TASKS.md", () => {
    const found = cases.find((c) => /never edit a skill source or another repo/.test(c.prompt));
    expect(found?.expectations).toHaveLength(3);
  });
});

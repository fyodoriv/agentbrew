/** Skill rules from retro notes: each sits at its owner and has an eval case. */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const WORKFLOW = join(ROOT, "skill-plugins", "workflow");
// Flatten line wraps so a phrase matches wherever the markdown breaks it.
const read = (path: string) => readFileSync(join(ROOT, path), "utf-8").replace(/\s+/g, " ");

const rules: [string, string, string][] = [
  ["long test", "run-goal/references/execution.md", "longer than 10 minutes in the background from the first try"],
  ["zero tests", "run-goal/references/execution.md", "read the count of tests run before you quote a pass"],
  ["set -e", "run-goal/references/execution.md", "`set -e` ignores a failed command before `&&` or `||`"],
  ["random test", "run-goal/references/execution.md", "use a release build when a debug build hits the time limit"],
  ["screenshots", "run-goal/references/execution.md", "a shot of the wrong view looks like proof until you read it"],
  ["owner command", "run-goal/references/execution.md", "Run the owner's exact command, word for word"],
  ["leftover browser", "run-goal/references/execution.md", "temporary Playwright profile and parent process 1"],
  ["each or all", "run-goal/references/goal-contract.md", "list every matching surface before you build"],
  ["release windows", "run-goal/references/goal-contract.md", "branch checks, installed checks and real usage windows"],
  ["measure window", "task-command-center/SKILL.md", "A measurement window that has not elapsed is not a dependency"],
  ["trust prompt", "quota-sprint/SKILL.md", "no quota reset clears it"],
  [
    "sticky tab bar",
    "ui-ux-rankings/references/comfort-patterns.md",
    "tall card title can hide under a sticky tab bar",
  ],
];

const cases = readdirSync(join(WORKFLOW, "run-goal", "evals", "cases")).map((file) =>
  readFileSync(join(WORKFLOW, "run-goal", "evals", "cases", file), "utf-8"),
);
const evals = (skill: string) => read(join("skill-plugins", "workflow", skill, "evals", "evals.json"));

describe("retro note rules", () => {
  it.each(rules)("states the %s rule in %s", (_name, path, phrase) => {
    expect(read(join("skill-plugins", "workflow", path))).toContain(phrase);
  });

  it("tells /verify that the Stop hook misses a wrapped gate", () => {
    expect(read("commands/verify.md")).toContain("also run the fast gate alone, unpiped, in the foreground");
  });

  it.each([
    ["long test", /40 minutes/],
    ["gate reading", /0 tests/],
    ["proof", /wrong view/],
    ["contract lists", /every card/],
    ["leftover browser", /parent process 1/],
  ])("has a run-goal eval case for %s", (_name, pattern) => {
    expect(cases.some((entry) => pattern.test(entry))).toBe(true);
  });

  it.each([
    ["task-command-center", /measurement window/],
    ["quota-sprint", /trust prompt/],
    ["ui-ux-rankings", /sticky tab bar/],
  ])("has a %s eval for its new rule", (skill, pattern) => {
    expect(evals(skill)).toMatch(pattern);
  });
});

/** Skill rules from retro notes: each sits at its owner and has an eval case. */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const WORKFLOW = join(ROOT, "skill-plugins", "workflow");
// Flatten line wraps so a phrase matches wherever the markdown breaks it.
const read = (path: string) => readFileSync(join(ROOT, path), "utf-8").replace(/\s+/g, " ");

// Each phrase holds the action of its rule, so a rule that loses its action fails.
const rules: [string, string, string][] = [
  [
    "long test",
    "run-goal/references/execution.md",
    "Start a test run that can take longer than 10 minutes in the background from the first try.",
  ],
  ["zero tests", "run-goal/references/execution.md", "read the count of tests run before you quote a pass"],
  [
    "set -e",
    "run-goal/references/execution.md",
    "In a merge script, test each check with `if`: `set -e` ignores a failed command before `&&` or `||`.",
  ],
  [
    "random test",
    "run-goal/references/execution.md",
    "Finish a long random test before a judge reads its result; use a release build when a debug build hits the time limit.",
  ],
  [
    "screenshots",
    "run-goal/references/execution.md",
    "Take the before and after shots before the merge, except where the repo's proof comes from the deployed site after the merge. Check that each shows the intended view: a shot of the wrong view looks like proof until you read it.",
  ],
  [
    "owner command",
    "run-goal/references/execution.md",
    "When you test the owner's command, run it word for word, on made-up data in the shape of the owner's current version, not a close copy of the command.",
  ],
  [
    "leftover browser",
    "run-goal/references/execution.md",
    "look for a headless Chrome with a temporary Playwright profile and parent process 1, also when its worktree still exists. Stop only one that your own run started.",
  ],
  [
    "each or all",
    "run-goal/references/goal-contract.md",
    'For "every card" or "every request", list every matching surface before you build.',
  ],
  [
    "release windows",
    "run-goal/references/goal-contract.md",
    "In the first contract, keep branch checks, installed checks and real usage windows apart.",
  ],
  [
    "stale cache",
    "run-goal/references/parallel-workers.md",
    "For a cache task, put this in the worker spec: old or failed data must never look current, in any view.",
  ],
  [
    "fix brief",
    "run-goal/references/orca-workers.md",
    "A fix brief names the whole kind of fault, not only the case the reviewer showed.",
  ],
  [
    "measure window",
    "task-command-center/SKILL.md",
    "A measurement window that has not elapsed is not a dependency: class that issue as waiting to measure, not blocked.",
  ],
  [
    "trust prompt",
    "quota-sprint/SKILL.md",
    "A worker stopped at a trust prompt waits for a person, not for quota: record it apart from usage pauses, because no quota reset clears it.",
  ],
  [
    "sticky tab bar",
    "ui-ux-rankings/references/comfort-patterns.md",
    "**Open a card after navigation and look at its title.** A tall card title can hide under a sticky tab bar. Keep one full-page shot as proof of the navigation.",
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
    expect(read("commands/verify.md")).toContain(
      "before the last reply, also run the selected gate alone and unpiped (see Select the gate).",
    );
  });

  it.each([
    ["long test", /40 minutes/],
    ["gate reading", /0 tests/],
    ["proof", /wrong view/],
    ["contract lists", /every card/],
    ["leftover browser", /parent process 1/],
    ["stale cache", /never looks current/],
    ["fix brief", /whole kind of fault/],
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

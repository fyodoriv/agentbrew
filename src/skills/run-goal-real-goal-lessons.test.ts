/** run-goal: lessons from real goals (#908, #1551, #1554, #1653-#1655, #1666, #1517). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadEvals } from "./validate.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SKILL = join(ROOT, "skill-plugins", "workflow", "run-goal");
// Flatten line wraps so a phrase matches wherever the text breaks it.
const flat = (path: string) => readFileSync(path, "utf-8").replace(/\s+/g, " ");

const skill = flat(join(SKILL, "SKILL.md"));
const execution = flat(join(SKILL, "references", "execution.md"));
const hook = flat(join(ROOT, "hooks", "checks", "goal-set-loads-run-goal.sh"));
const evals = loadEvals(SKILL) as unknown as Array<{ prompt: string; expectations?: string[] }>;

describe("run-goal goal check lines (#908)", () => {
  it("asks for a line only when a criterion changes and at the end", () => {
    expect(skill).toMatch(/Print a goal check line only when a criterion changes, and at the end/);
    expect(hook).toMatch(/Goal check line with evidence when a criterion changes, and for each criterion at the end/);
  });

  it("asks for no line per turn or after each criterion", () => {
    expect(skill).not.toMatch(/goal-check line per turn|After each done-criterion|after each done-criterion/);
  });
});

describe("run-goal research and test loops (#1551, #1554)", () => {
  it("renders a price page before the price counts as unverified", () => {
    expect(execution).toMatch(/price page that fetches as only a title.*before you write "not verified"/);
  });

  it("passes a file list to a runner through xargs", () => {
    expect(execution).toMatch(/`xargs < listfile`/);
  });
});

describe("run-goal eval cases from real goals", () => {
  it.each([
    ["#908", /two criteria are still unchanged/],
    ["#1551", /pricing page fetch returns only the page title/],
    ["#1554", /always-loaded rules block .* character budget/],
    ["#1653", /ECONNREFUSED/],
    ["#1654", /edit the live status page/],
    ["#1655", /build reports SUCCESS/],
    ["#1666", /scope question .* got no answer/],
    ["#1517", /fix hint names an app/],
  ])("has a case for %s with a refusal line", (_issue, prompt) => {
    const found = evals.filter((entry) => prompt.test(entry.prompt));
    expect(found).toHaveLength(1);
    expect(found[0].expectations?.join(" ")).toMatch(/Does not/);
  });
});

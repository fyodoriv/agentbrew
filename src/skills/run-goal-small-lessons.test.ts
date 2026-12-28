/** run-goal: small lessons (#1870, #1346, #933, #1539, #1010, #1366). */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validateEvals } from "./validate.js";

const SKILL = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
// Flatten line wraps so a phrase matches wherever the markdown breaks it.
const read = (name: string) => readFileSync(join(SKILL, "references", name), "utf-8").replace(/\s+/g, " ");
const cases = readdirSync(join(SKILL, "evals", "cases")).map(
  (file) => JSON.parse(readFileSync(join(SKILL, "evals", "cases", file), "utf-8")) as { prompt: string },
);
const hasCase = (pattern: RegExp) => cases.some((entry) => pattern.test(entry.prompt));

const execution = read("execution.md");

describe("run-goal small lessons", () => {
  it("has eval cases that the skill validator accepts", () => {
    expect(validateEvals(SKILL).filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("tries Orca calls in the sandbox first (#1870)", () => {
    const orca = read("orca-workers.md");
    const judges = read("goal-judges.md");
    expect(orca).toMatch(/Try Orca calls in the sandbox first/);
    expect(orca).toMatch(/On `runtime_access_denied` \(EPERM\), run that call outside/);
    expect(judges).toMatch(/outside it only on `runtime_access_denied`/);
    for (const text of [orca, judges]) {
      expect(text).not.toMatch(/Do not retry them in the sandbox|cannot be reached inside it|like the Orca calls/);
    }
    expect(hasCase(/runtime_access_denied/)).toBe(true);
  });

  it("reads owner comments before a status change and reads back a create (#1346)", () => {
    expect(execution).toMatch(/Before you change a ticket's status, read the owner's latest comments/);
    expect(execution).toMatch(/After a create, read every field back/);
    expect(hasCase(/owner comment/)).toBe(true);
    expect(hasCase(/read back/)).toBe(true);
  });

  it("supervises every worker in one pass (#933)", () => {
    expect(execution).toMatch(/one pass over all of them about every 15 minutes and after each report/);
    expect(execution).toMatch(/Nudge one that is silent for 10 minutes with work left/);
    expect(execution).toMatch(/Start no new background program/);
    expect(hasCase(/three worker sessions/)).toBe(true);
  });

  it("records the three delivery-run lessons (#1539)", () => {
    expect(execution).toContain("`gh pr view <n> --json isDraft,mergeable,statusCheckRollup`");
    expect(execution).toMatch(/read the CI job itself/);
    expect(execution).toMatch(/name both rules and ask the user once/);
    expect(hasCase(/all PRs green/)).toBe(true);
    expect(hasCase(/shows "scheduled"/)).toBe(true);
    expect(hasCase(/Two rules block the wrap-up/)).toBe(true);
  });

  it("asks which constraints are fixed on a decision goal (#1010)", () => {
    const intake = read("goal-intake.md");
    expect(intake).toMatch(/ask in the first question round which items are fixed/);
    expect(intake).toMatch(/"nothing is fixed" as the default/);
    expect(hasCase(/best three of these options/)).toBe(true);
  });

  it("never re-asks for a step the user already did (#1366)", () => {
    expect(execution).toMatch(/confirm it with a live read and do not ask again/);
    expect(hasCase(/Sent, why do you keep asking me/)).toBe(true);
  });
});

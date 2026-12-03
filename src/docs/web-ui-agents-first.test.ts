import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Pins the owner rule of 2026-12-02: the web UI and agents come first, and a
// CLI verb is optional (added only when it helps). Removing the wording from
// the scaffold skill, its checker, or its eval fails this test.
const root = process.cwd();
const skill = "skill-plugins/workflow/new-project";
const read = (path: string) => readFileSync(join(root, path), "utf-8");

describe("new-project keeps the web UI and agents first, CLI optional", () => {
  it("the skill says a shell start and a CLI verb are optional", () => {
    const text = read(`${skill}/SKILL.md`);
    const start = text.split("\n").find((line) => line.startsWith("| start |")) ?? "";
    const actions = text.split("\n").find((line) => line.startsWith("| actions |")) ?? "";
    expect(start).toContain("opens its web UI");
    expect(start).toContain("is optional, added only when it helps");
    expect(actions).toContain("every action runs in the web UI and through an agent");
    expect(actions).toContain("A CLI verb is optional: add one only when it helps");
    expect(actions).not.toMatch(/CLI, agent, and UI/);
  });

  it("the setup checker asks for an agent action list, not a CLI verb per action", () => {
    const check = read(`${skill}/scripts/check-setup.sh`);
    expect(check).toContain("actions --json|/api/actions");
    expect(check).not.toMatch(/Every action through CLI/);
  });

  it("an eval states the wanted behaviour: no CLI verb only for parity", () => {
    const evals = JSON.parse(read(`${skill}/evals/evals.json`)) as {
      evals: { expected_output: string; expectations?: string[] }[];
    };
    const hit = evals.evals.find((e) => e.expected_output.includes("no CLI verbs just for parity"));
    expect(hit, "eval for the CLI-optional rule").toBeDefined();
    expect(hit?.expectations?.join(" ")).toContain("never because it lacks a CLI verb");
  });
});

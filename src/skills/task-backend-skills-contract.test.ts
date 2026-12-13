import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

function read(path: string): string {
  return readFileSync(join(REPO_ROOT, path), "utf-8");
}

// Skills that add, claim, or close tasks must detect the repo's one task source first.
describe.each(["watch-issues", "wrap-up", "run-goal"])("%s honors the task-backend contract", (skill) => {
  const body = read(`skill-plugins/workflow/${skill}/SKILL.md`);
  const reference = read(`skill-plugins/workflow/${skill}/references/task-backend.md`);
  const evals = JSON.parse(read(`skill-plugins/workflow/${skill}/evals/evals.json`)) as {
    evals: { prompt: string; expectations: string[] }[];
  };

  it("points at the backend reference and never edits TASKS.md for an issues repo", () => {
    expect(body).toContain("references/task-backend.md");
    expect(body).toMatch(/never create or edit `TASKS\.md`/);
    expect(body).toContain("`github-issues`");
  });

  it("documents the detection order and the gh issue lifecycle", () => {
    const order = ["`Agentfile.yaml`", "`.agents/tasks.config.yaml`", "`.tasksmd.json`", "`tasks-md`"].map((term) =>
      reference.indexOf(term),
    );
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(reference).toMatch(/Never create or edit `TASKS\.md`/);
    for (const term of [
      "gh issue list --label tasks.md --state open",
      "gh issue create",
      "--label tasks.md --label priority/P2",
      "--add-assignee @me",
      "Closes #N",
      "Do not fall back to `TASKS.md`",
    ]) {
      expect(reference).toContain(term);
    }
  });

  it("has an eval for an issues-backed repo", () => {
    const issueEval = evals.evals.find((e) => e.prompt.includes("task_backend: github-issues"));
    expect(issueEval?.expectations.some((x) => /Never creates or edits TASKS\.md/.test(x))).toBe(true);
  });
});

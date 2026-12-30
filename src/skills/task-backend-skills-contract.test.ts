import { existsSync, readdirSync, readFileSync } from "node:fs";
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

// Issue 3240: with another repo as the queue, `Closes #12` closed issue 12 of the code repo.
describe("every task-backend.md copy", () => {
  const copies = readdirSync(join(REPO_ROOT, "skill-plugins", "workflow"))
    .map((skill) => `skill-plugins/workflow/${skill}/references/task-backend.md`)
    .filter((path) => existsSync(join(REPO_ROOT, path)));
  // From the lead sentence to the next blank line or outer bullet.
  const rule = (path: string) =>
    /When the queue is another repo[\s\S]*?look at the issue after the merge\./
      .exec(read(path))?.[0]
      .replace(/\s+/g, " ");

  it("says to close an issue of another queue repo by its full name, in the same words", () => {
    expect(copies.length).toBeGreaterThan(3);
    expect(rule(copies[0])).toContain("`Closes owner/queue#12`");
    expect(new Set(copies.map(rule)).size).toBe(1);
  });

  it("points detect-task-backend at the closing rule for another queue repo", () => {
    const guide = read("skill-plugins/dev/detect-task-backend/references/declaration-order.md");
    expect(guide).toContain("`Closes owner/queue#N`");
    expect(guide).not.toContain("`Closes #N`");
    const base = "https://github.com/fyodoriv/agentbrew/blob/main/";
    expect(copies.some((path) => guide.includes(`(${base}${path})`))).toBe(true);
  });

  // A second short form elsewhere in a copy would send the agent back to the bare number.
  it("names `Closes #N` once, on the closing line that the rule follows", () => {
    for (const path of copies) expect(read(path).match(/Closes #N/g), path).toHaveLength(1);
  });
});

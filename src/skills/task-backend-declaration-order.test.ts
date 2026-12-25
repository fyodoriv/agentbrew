import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SKILLS_ROOT = join(import.meta.dirname, "..", "..", "skill-plugins");

// Repos declare `task_backend` in Agentfile.yaml. A skill that reads only the
// tasks CLI file picks TASKS.md in a GitHub Issues repo (#2759).
describe("skill texts read the task backend from Agentfile.yaml first", () => {
  const texts = readdirSync(SKILLS_ROOT, { recursive: true, encoding: "utf-8" }).filter((path) => path.endsWith(".md"));
  const read = (path: string) => readFileSync(join(SKILLS_ROOT, path), "utf-8");

  it("never names .tasksmd.json before Agentfile.yaml", () => {
    const wrong = texts.filter((path) => {
      const text = read(path);
      const cliFile = text.indexOf(".tasksmd.json");
      const agentfile = text.indexOf("Agentfile.yaml");
      return cliFile > -1 && (agentfile === -1 || agentfile > cliFile);
    });
    expect(wrong).toEqual([]);
  });

  // The `detect-task-backend` skill is not installed everywhere (#2770), so each text carries the order.
  it.each([
    "dev/detect-task-backend/SKILL.md",
    "workflow/companion-competitor-watch/SKILL.md",
    "workflow/companion-docs-sync/SKILL.md",
    "workflow/companion-skill-curate/SKILL.md",
    "workflow/companion-task-groom/SKILL.md",
    "workflow/companion-test-gaps/SKILL.md",
    "workflow/grind/SKILL.md",
    "workflow/grind/references/task-backend.md",
    "workflow/grind/references/the-loop.md",
    "workflow/project-audit/SKILL.md",
    "workflow/sweep/SKILL.md",
    "workflow/sweep/references/process.md",
    "workflow/sweep/references/task-backend.md",
    "workflow/task-command-center/SKILL.md",
    "workflow/to-issues/SKILL.md",
  ])("%s gives the full order", (path) => {
    expect(read(path)).toMatch(
      /`Agentfile\.yaml`,\s+then\s+`\.agents\/tasks\.config\.yaml`,\s+then\s+`\.tasksmd\.json`,\s+else\s+`(TASKS\.md|tasks-md)`/,
    );
  });

  it("tells the owner text to honor the declared repository and Jira project", () => {
    const owner = read("dev/detect-task-backend/references/declaration-order.md");
    expect(owner).toContain("`--repo <repo>`");
    expect(owner).toContain("`jira_project:`");
  });
});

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

  it("keeps the whole order in the owner text", () => {
    const owner = read("dev/detect-task-backend/references/declaration-order.md");
    const order = ["`Agentfile.yaml`", "`.agents/tasks.config.yaml`", "`.tasksmd.json`", "`tasks-md`"].map((term) =>
      owner.indexOf(term),
    );
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(read("dev/detect-task-backend/SKILL.md")).toContain("references/declaration-order.md");
  });
});

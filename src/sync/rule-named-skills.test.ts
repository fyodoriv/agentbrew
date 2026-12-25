import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyAgentfile } from "../agentfile-apply.js";
import { defaultState, loadState, saveState } from "../state.js";
import { expandHome } from "../utils.js";
import { ruleSkillNames } from "./rule-skill-names.js";
import { findRuleSkillsNotDeployed, syncSkills } from "./skills-sync.js";

// A project Agentfile that lists the built-in folder as a source must not turn
// the built-in skills off in the user's agents (#2770).
describe("built-in skills and a project Agentfile", () => {
  let repo: string;
  let home: string;
  const previous = process.env.AGENTBREW_DIR;
  const claudeSkills = () => expandHome("~/.claude/skills");

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "project-agentfile-"));
    home = mkdtempSync(join(tmpdir(), "global-agentfile-"));
    for (const name of ["named-by-rule", "unused"]) {
      const dir = join(repo, "skill-plugins", "dev", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Demo.\n---\n`);
    }
    mkdirSync(join(repo, "templates"));
    writeFileSync(join(repo, "templates", "AGENTS.md"), "Use `named-by-rule` for queues and `ghost` for the rest.\n");
    writeFileSync(join(repo, "Agentfile.yaml"), "sources:\n  - ./skill-plugins/dev\n");
    writeFileSync(join(home, "Agentfile.yaml"), "skills: []\n");
    mkdirSync(expandHome("~/.claude"), { recursive: true });
    process.env.AGENTBREW_DIR = repo;
    saveState(defaultState());
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.AGENTBREW_DIR;
    else process.env.AGENTBREW_DIR = previous;
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(claudeSkills(), { recursive: true, force: true });
  });

  // The order of `agentbrew sync`: the global Agentfile, then the project one.
  async function syncFrom(project?: string): Promise<string[]> {
    applyAgentfile(home, { quiet: true, authoritative: true });
    if (project) applyAgentfile(project, { quiet: true });
    // Old links would hide a skill that this sync does not deploy.
    rmSync(claudeSkills(), { recursive: true, force: true });
    await syncSkills({ quiet: true });
    return existsSync(claudeSkills()) ? readdirSync(claudeSkills()).sort() : [];
  }

  it("gives the same user skills from the project folder and from home", async () => {
    const fromHome = await syncFrom();
    const fromProject = await syncFrom(repo);

    expect(fromHome).toEqual(["named-by-rule", "unused"]);
    expect(fromProject).toEqual(fromHome);
  });

  it("reports a known skill that the rules name and sync would not deploy", async () => {
    await syncFrom(repo);

    expect([...ruleSkillNames(repo)]).toContain("named-by-rule");
    expect(findRuleSkillsNotDeployed(loadState() ?? undefined, ["ghost"])).toEqual(["ghost"]);
  });

  it("does not report a skill that the person turned off", async () => {
    await syncFrom();
    const state = { ...loadState(), skillsOff: { ghost: "2026-12-24" } } as never;

    expect(findRuleSkillsNotDeployed(state, ["ghost"])).toEqual([]);
  });
});

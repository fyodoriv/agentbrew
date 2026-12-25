import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../state.js", () => ({ loadState: vi.fn() }));

import { loadState } from "../state.js";
import { ruleSkillNames } from "./rule-skill-names.js";
import { collectSkills, findRuleSkillsNotDeployed, getSkillSources } from "./skills-sync.js";

// A source entry for the built-in folder selects by name. It must not hide the
// built-in skills that the rules or an Agentfile name (#2770).
describe("built-in skills behind a source entry", () => {
  let repo: string;
  let dev: string;
  const previous = process.env.AGENTBREW_DIR;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "rule-skills-"));
    dev = join(repo, "skill-plugins", "dev");
    for (const name of ["named-by-rule", "in-agentfile", "installed", "unused"]) {
      mkdirSync(join(dev, name), { recursive: true });
      writeFileSync(join(dev, name, "SKILL.md"), `---\nname: ${name}\ndescription: Demo.\n---\n`);
    }
    mkdirSync(join(repo, "templates"));
    writeFileSync(join(repo, "templates", "AGENTS.md"), "Use `named-by-rule` for queues and `ghost` for the rest.\n");
    process.env.AGENTBREW_DIR = repo;
    vi.mocked(loadState).mockReturnValue({
      sources: [{ url: dev, type: "local", skillsInstalled: ["installed"] }],
      agentfileSkills: ["in-agentfile"],
      agents: [{ name: "claude-code", detected: true }],
    } as never);
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.AGENTBREW_DIR;
    else process.env.AGENTBREW_DIR = previous;
    rmSync(repo, { recursive: true, force: true });
  });

  it("reads the names in backticks from the rules", () => {
    expect([...ruleSkillNames(repo)]).toContain("named-by-rule");
  });

  it("reports a known skill that the rules name and sync would not deploy", () => {
    expect(findRuleSkillsNotDeployed(loadState() ?? undefined, ["ghost"])).toEqual(["ghost"]);
  });

  it("does not report a skill that the person turned off", () => {
    const state = { ...loadState(), skillsOff: { ghost: "2026-12-24" } } as never;
    expect(findRuleSkillsNotDeployed(state, ["ghost"])).toEqual([]);
  });

  it("drops a skill when the rules no longer name it", () => {
    writeFileSync(join(repo, "templates", "AGENTS.md"), "No names here.\n");
    const builtIn = getSkillSources().find((source) => source.path === dev);
    expect([...(builtIn?.installedSkillNames ?? [])].sort()).toEqual(["in-agentfile", "installed"]);
  });

  it("deploys the named, listed and installed skills, and no other", () => {
    const scanned = getSkillSources().map((source) => ({
      label: source.label,
      skillPaths: source
        .scanner(source.path)
        .filter((path) => source.installedSkillNames?.has(path.split("/").at(-1) ?? "") ?? true),
    }));
    expect([...collectSkills(scanned, new Map()).skills.keys()].sort()).toEqual([
      "in-agentfile",
      "installed",
      "named-by-rule",
    ]);
  });
});

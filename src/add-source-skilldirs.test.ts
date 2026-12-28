import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findSkillParentDirs } from "./add-source.js";
import { findSkillDirInCache, scanDirectoryForSkills } from "./catalog/index-source.js";
import { scanSkillDirs } from "./sync/skills-sync.js";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "agentbrew-skill-dirs-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("findSkillParentDirs", () => {
  it("finds skills at repo root", () => {
    mkdirSync(join(tmp, "my-skill"));
    writeFileSync(join(tmp, "my-skill", "SKILL.md"), "# Skill");

    const dirs = findSkillParentDirs(tmp);
    expect(dirs).toEqual([tmp]);
  });

  it("finds skills in skills/ subdirectory", () => {
    mkdirSync(join(tmp, "skills", "my-skill"), { recursive: true });
    writeFileSync(join(tmp, "skills", "my-skill", "SKILL.md"), "# Skill");

    const dirs = findSkillParentDirs(tmp);
    expect(dirs).toContain(join(tmp, "skills"));
  });

  it("finds skills in deep non-standard paths", () => {
    mkdirSync(join(tmp, "src", "scaffold", "client", "skills", "alert"), { recursive: true });
    writeFileSync(join(tmp, "src", "scaffold", "client", "skills", "alert", "SKILL.md"), "# Skill");

    const dirs = findSkillParentDirs(tmp);
    expect(dirs).toContain(join(tmp, "src", "scaffold", "client", "skills"));
  });

  it("finds multiple skill parent directories (e.g. minsky orchestrator + enterprise)", () => {
    mkdirSync(join(tmp, "skill-plugins", "orchestrator", "research"), { recursive: true });
    writeFileSync(join(tmp, "skill-plugins", "orchestrator", "research", "SKILL.md"), "# Skill");
    mkdirSync(join(tmp, "skill-plugins", "enterprise", "review"), { recursive: true });
    writeFileSync(join(tmp, "skill-plugins", "enterprise", "review", "SKILL.md"), "# Skill");

    const dirs = findSkillParentDirs(tmp);
    expect(dirs).toHaveLength(2);
    expect(dirs).toContain(join(tmp, "skill-plugins", "orchestrator"));
    expect(dirs).toContain(join(tmp, "skill-plugins", "enterprise"));
  });

  it("finds skills in hidden .agents/skills/ directory at depth 0", () => {
    mkdirSync(join(tmp, ".agents", "skills", "deploy"), { recursive: true });
    writeFileSync(join(tmp, ".agents", "skills", "deploy", "SKILL.md"), "# Skill");

    const dirs = findSkillParentDirs(tmp);
    expect(dirs).toContain(join(tmp, ".agents", "skills"));
  });

  it("returns empty array when no skills found", () => {
    mkdirSync(join(tmp, "src"));
    writeFileSync(join(tmp, "src", "index.ts"), "// code");

    expect(findSkillParentDirs(tmp)).toEqual([]);
  });

  it("skips the test fixtures of an agentbrew checkout, not those of another repo", () => {
    const fixtureSource = join(tmp, "real-e2e", "fixtures", "case", "source-repo");
    mkdirSync(join(fixtureSource, "fixture-skill"), { recursive: true });
    writeFileSync(join(fixtureSource, "fixture-skill", "SKILL.md"), "# No frontmatter");
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "other" }));
    expect(findSkillParentDirs(tmp)).toEqual([fixtureSource]);
    expect(scanSkillDirs(fixtureSource)).toHaveLength(1);
    expect(scanDirectoryForSkills(tmp).map((item) => item.name)).toEqual(["fixture-skill"]);
    expect(findSkillDirInCache(tmp, "fixture-skill")).toBe(join(fixtureSource, "fixture-skill"));

    writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "agentbrew" }));
    expect(findSkillParentDirs(tmp)).toEqual([]);
    expect(scanSkillDirs(fixtureSource)).toEqual([]);
    expect(scanSkillDirs(tmp)).toEqual([]);
    expect(scanDirectoryForSkills(tmp)).toEqual([]);
    expect(findSkillDirInCache(tmp, "fixture-skill")).toBeUndefined();

    // A real skill with the same name, deeper than the fixture, still counts.
    const real = join(tmp, "teams", "a", "b", "c", "d", "fixture-skill");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "SKILL.md"), "# Real");
    expect(scanSkillDirs(tmp)).toEqual([real]);
    expect(findSkillDirInCache(tmp, "fixture-skill")).toBe(real);
  });

  it("skips node_modules and .git", () => {
    mkdirSync(join(tmp, "node_modules", "pkg", "skills", "bad"), { recursive: true });
    writeFileSync(join(tmp, "node_modules", "pkg", "skills", "bad", "SKILL.md"), "# Bad");
    mkdirSync(join(tmp, ".git", "hooks"), { recursive: true });

    expect(findSkillParentDirs(tmp)).toEqual([]);
  });
});

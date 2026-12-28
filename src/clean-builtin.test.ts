import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAgentfile, globalAgentfileDir, loadAgentfile } from "./agentfile.js";
import { clean } from "./clean.js";
import { saveState } from "./state.js";
import { syncSkills } from "./sync/skills-sync.js";
import type { AgentBrewState } from "./types.js";
import { expandHome } from "./utils.js";

let packageRoot: string;
let builtIn: string;

const deployed = (name: string): boolean => existsSync(expandHome(`~/.claude/skills/${name}/SKILL.md`));

function packageSkill(name: string): string {
  const dir = join(builtIn, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test skill ${name}.\n---\n`);
  return dir;
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  packageRoot = mkdtempSync(join(tmpdir(), "clean-builtin-"));
  builtIn = join(packageRoot, "skill-plugins", "dev");
  process.env.AGENTBREW_DIR = packageRoot;
  rmSync(globalAgentfileDir(), { recursive: true, force: true });
  rmSync(expandHome("~/.claude"), { recursive: true, force: true });
  mkdirSync(expandHome("~/.claude/skills"), { recursive: true });
  saveState({ agents: [{ name: "claude-code", detected: true }] } as unknown as AgentBrewState);
});

afterEach(() => {
  if (existsSync(builtIn)) for (const dir of [builtIn, join(builtIn, "shipped")]) chmodSync(dir, 0o755);
  delete process.env.AGENTBREW_DIR;
  rmSync(packageRoot, { recursive: true, force: true });
});

describe("removing a skill that ships with agentbrew", () => {
  it.each([
    ["a writable", 0o755],
    ["a read-only", 0o555],
  ])("keeps the file and turns the skill off in %s package folder", async (_label, mode) => {
    const shipped = packageSkill("shipped");
    packageSkill("kept");
    await syncSkills({ quiet: true });
    expect(deployed("shipped")).toBe(true);
    for (const dir of [shipped, builtIn]) chmodSync(dir, mode);

    await clean("shipped", { type: "skill", yes: true });

    expect(existsSync(join(shipped, "SKILL.md"))).toBe(true);
    expect(Object.keys(loadAgentfile(globalAgentfileDir())?.skillsOff ?? {})).toEqual(["shipped"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("skillsOff"));

    // The next sync reads the Agentfile and must not bring the skill back.
    applyAgentfile(globalAgentfileDir(), { authoritative: true, quiet: true });
    await syncSkills({ quiet: true });
    expect(deployed("shipped")).toBe(false);
    expect(deployed("kept")).toBe(true);
  });

  it("adds to a skillsOff list that the person wrote as a list", async () => {
    packageSkill("shipped");
    mkdirSync(globalAgentfileDir(), { recursive: true });
    writeFileSync(join(globalAgentfileDir(), "Agentfile.yaml"), "skillsOff:\n  - other\n");

    await clean("shipped", { type: "skill", yes: true });

    expect(Object.keys(loadAgentfile(globalAgentfileDir())?.skillsOff ?? {})).toEqual(["other", "shipped"]);
  });
});

import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkBrokenSymlinks } from "./skills.js";

// Real files under the scratch HOME that vitest.isolated-home.ts sets per test file.
describe("checkBrokenSymlinks with a symlinked skills folder (#1920)", () => {
  it("flags only a dangling link into a managed source", () => {
    const home = homedir();
    const realSkillsDir = join(home, "dotfiles", "claude", "skills");
    mkdirSync(realSkillsDir, { recursive: true });
    mkdirSync(join(home, "dotfiles", "my-skills", "mine"), { recursive: true });
    writeFileSync(join(home, "dotfiles", "my-skills", "mine", "SKILL.md"), "# mine");
    mkdirSync(join(home, ".claude"), { recursive: true });
    // ~/.claude/skills -> ~/dotfiles/claude/skills, a common dotfiles setup.
    symlinkSync(realSkillsDir, join(home, ".claude", "skills"));
    // Relative targets resolve against the real folder, not ~/.claude/skills.
    symlinkSync("../../my-skills/mine", join(realSkillsDir, "mine"));
    symlinkSync("../../my-skills/offline", join(realSkillsDir, "offline"));
    symlinkSync("../../../.agents/skills/gone", join(realSkillsDir, "gone"));

    const details = checkBrokenSymlinks().map((item) => item.detail);

    expect(details).toContain("broken symlink: gone");
    expect(details).not.toContain("broken symlink: offline");
    expect(details).not.toContain("broken symlink: mine");
  });
});

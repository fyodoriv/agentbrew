import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { beforeAll, expect, it, vi } from "vitest";
import { checkBrokenSymlinks } from "./drift-checks/skills.js";
import { pluginsRoot } from "./plugins/store.js";
import { loadState, saveState } from "./state.js";
import { status } from "./status.js";

beforeAll(() => {
  saveState({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
});

async function output(json = false, verbose = false) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await status({ json, verbose });
    return stripVTControlCharacters(log.mock.calls.flat().join("\n"));
  } finally {
    log.mockRestore();
  }
}

it("#3123 names the kept plugin folder and prints its exact removal command without deleting it", async () => {
  const kept = join(pluginsRoot(), ".replaced-demo-tool-123-1700000000000");
  mkdirSync(kept, { recursive: true });
  mkdirSync(join(pluginsRoot(), ".replaced-unrelated"));
  symlinkSync(kept, join(pluginsRoot(), ".replaced-link-123-1700000000000"));
  const text = await output();
  expect(text).toContain(`rm -r -- '${kept}'`);
  expect(text).not.toContain(".replaced-unrelated");
  expect(text).not.toContain(".replaced-link");
  expect(existsSync(kept)).toBe(true);
});

it("#3123 names the damaged lock and still reports managed broken links", async () => {
  const home = homedir();
  const skills = join(home, ".claude", "skills");
  mkdirSync(skills, { recursive: true });
  symlinkSync(join(home, ".agents", "skills", "gone"), join(skills, "gone"));
  symlinkSync(join(home, "offline"), join(skills, "personal"));
  const lock = join(home, ".config", "agentbrew", "agentbrew.lock");
  writeFileSync(lock, "plugins: [");
  const details = checkBrokenSymlinks().map((item) => item.detail);
  expect.soft(details).toContain("broken symlink: gone");
  expect(details).not.toContain("broken symlink: personal");
  const text = await output();
  expect(text).toContain(lock);
  expect(text).toContain("broken symlink: gone");
});

function localSkillWithBrokenLock() {
  const path = join(homedir(), "local-skills");
  mkdirSync(join(path, "demo"), { recursive: true });
  writeFileSync(join(path, "demo", "SKILL.md"), "# Demo");
  saveState({
    agents: [],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
    skillSourceDirs: [{ label: "local", path }],
  });
  writeFileSync(join(homedir(), ".config", "agentbrew", "agentbrew.lock"), "plugins: [");
}

it("#3123 counts local skills and labels the partial total on the same line", async () => {
  localSkillWithBrokenLock();
  vi.stubEnv("AGENTBREW_DIR", join(homedir(), "empty-builtins"));
  try {
    expect(await output()).toMatch(/Skills: +1 in library across 1 sources?.*plugin skills not counted/);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("#3123 returns JSON with local skills and an unreadable lock warning", async () => {
  localSkillWithBrokenLock();
  const data = JSON.parse(await output(true));
  expect(data.pluginUpdateWarnings).toContainEqual(expect.stringMatching(/Cannot read .*agentbrew\.lock/));
  expect(data.skills).toContainEqual({ source: "local", names: ["demo"] });
});

it("#3142 lists local skills in the verbose form and says plugin skills are not counted", async () => {
  localSkillWithBrokenLock();
  saveState({ ...loadState()!, skillsOff: { "plugin-only": "not needed" } });
  vi.stubEnv("AGENTBREW_DIR", join(homedir(), "empty-builtins"));
  try {
    const text = await output(false, true);
    expect(text).toMatch(/Skills \(1\) — 1 from local, plugin skills not counted/);
    expect(text).toMatch(/local: +demo/);
    expect(text).toContain("Fix the file, then run the command again.");
    expect(text).toContain("plugin-only — not needed");
    expect(text).not.toContain("matches no skill");
  } finally {
    vi.unstubAllEnvs();
  }
});

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { addSource } from "../add-source.js";
import * as index from "../catalog/index-source.js";
import { copySkillFromCache } from "../catalog/install-skill.js";
import * as state from "../state.js";
import { collectStatusData } from "../status.js";
import { AGENT_DEFINITIONS, type AgentBrewState } from "../types.js";
import { refreshInstalledSkills } from "../update.js";
import { syncSkills } from "./skills-sync.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, cpSync: vi.fn(fs.cpSync) };
});
vi.mock("node:child_process", async (original) => {
  const child = await original<typeof import("node:child_process")>();
  return { ...child, execFileSync: vi.fn(child.execFileSync) };
});

it("keeps native URL installs readable through a full disk and retry", async () => {
  // vitest.isolated-home.ts creates and removes this test file's scratch home.
  const home = homedir();
  const agents = ["claude-code", "claude-desktop", "overlay-desktop"].map((name) => ({
    name,
    detected: true,
    skillsDir: join(home, name, "skills"),
  }));
  const data: AgentBrewState = { agents, sources: [], mcpServers: [], catalogVersion: "0.1.0" };
  vi.spyOn(state, "requireState").mockReturnValue(data);
  vi.spyOn(state, "loadState").mockReturnValue(data);
  vi.spyOn(state, "saveState").mockReturnValue(undefined);
  const cache = join(home, "checkout");
  const skill = join(cache, "skills", "scout");
  const file = join(skill, "SKILL.md");
  mkdirSync(skill, { recursive: true });
  writeFileSync(file, "version 1");
  vi.spyOn(index, "getSourceCacheDir").mockReturnValue(cache);
  vi.spyOn(index, "getSourceCachePath").mockReturnValue(cache);
  vi.spyOn(index, "indexSource").mockReturnValue([{ name: "scout", description: "Scout", type: "skill" }]);
  vi.mocked(execFileSync).mockImplementationOnce(() => {
    throw new Error("offline");
  });
  const original = AGENT_DEFINITIONS.slice();
  AGENT_DEFINITIONS.splice(0, original.length, ...agents);
  try {
    expect(await addSource("https://example.com/tools.git", { skill: "scout" })).toBe(true);
    expect(execFileSync).toHaveBeenCalledWith("npx", expect.any(Array), expect.any(Object));
    const installed = copySkillFromCache(cache, "scout");
    await syncSkills({ quiet: true });
    const links = agents.map((agent) => join(agent.skillsDir, "scout"));
    const read = () => links.map((link) => readFileSync(join(link, "SKILL.md"), "utf8"));
    expect(read()).toEqual(links.map(() => "version 1"));
    writeFileSync(file, "version 2");
    vi.mocked(cpSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("write"), { code: "ENOSPC" });
    });
    expect(() => refreshInstalledSkills(data.sources ?? [])).toThrow("Previous scout version kept");
    expect(read()).toEqual(links.map(() => "version 1"));
    refreshInstalledSkills(data.sources ?? []);
    expect(read()).toEqual(links.map(() => "version 2"));
    for (const link of links) expect(readlinkSync(link)).toBe(installed);
  } finally {
    AGENT_DEFINITIONS.splice(0, agents.length, ...original);
    vi.restoreAllMocks();
  }
});

it("reports the source whose bytes the agent reads until the replacement succeeds", async () => {
  const name = "disputed";
  const sources = ["first", "later"].map((url) => ({
    url,
    type: "url" as const,
    skillsInstalled: [name],
    availableItems: [],
    addedAt: "",
  }));
  const dirs = sources.map((source) => ({ label: source.url, path: index.getSourceCacheDir(source) }));
  for (const dir of dirs) {
    mkdirSync(join(dir.path, name), { recursive: true });
    writeFileSync(join(dir.path, name, "SKILL.md"), dir.label);
  }
  const agent = AGENT_DEFINITIONS.find((entry) => entry.name === "claude-code");
  if (!agent) throw new Error("Missing test agent");
  const data: AgentBrewState = {
    agents: [{ ...agent, detected: true }],
    sources,
    skillSourceDirs: dirs,
    mcpServers: [],
    catalogVersion: "0.1.0",
  };
  vi.spyOn(state, "requireState").mockReturnValue(data);
  vi.spyOn(state, "loadState").mockReturnValue(data);
  try {
    const installed = copySkillFromCache(dirs[0].path, name);
    await syncSkills({ quiet: true });
    const link = join(homedir(), ".agents", "skills", name);
    expect(readlinkSync(link)).toBe(installed);
    for (const dir of dirs) {
      copySkillFromCache(dir.path, name);
      const owner = collectStatusData()?.skillNameClashes.find((clash) => clash.skill === name)?.owner;
      expect(owner).toBe(dir.label);
      expect(readFileSync(join(link, "SKILL.md"), "utf8")).toBe(owner);
    }
  } finally {
    vi.restoreAllMocks();
  }
});

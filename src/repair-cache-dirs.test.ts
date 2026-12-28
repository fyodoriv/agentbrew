import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confirm } from "@inquirer/prompts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sourceCacheRoot } from "./catalog/index-source.js";
import * as catalog from "./catalog/types.js";
import { validateState } from "./core/state-manager.js";
import { repairCacheDirs } from "./repair-cache-dirs.js";
import * as storage from "./state.js";
import type { AgentBrewState } from "./types.js";

vi.mock("@inquirer/prompts", async (original) => ({
  ...(await original<typeof import("@inquirer/prompts")>()),
  confirm: vi.fn(),
}));

const known = { label: "known", path: join(sourceCacheRoot(), "sample_tools", "skills") };
const unknown = { label: "unknown", path: join(sourceCacheRoot(), "sample_tools_extra") };
const local = { label: "local", path: join(sourceCacheRoot(), "..", "local") };
let state: AgentBrewState;

beforeEach(() => {
  state = { agents: [], catalogVersion: "1", skillSourceDirs: [known, unknown, local] };
  vi.spyOn(storage, "saveState").mockImplementation((next) => {
    state = structuredClone(next);
    return undefined;
  });
  vi.spyOn(catalog, "loadCatalog").mockReturnValue({
    skills: [{ name: "demo", source: "sample/tools", description: "", category: "tools", recommended: false }],
    mcp_servers: [],
    rules: [],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(confirm).mockReset();
});

it("tracks a catalog checkout, drops only the unmatched entry and saves once across repeat runs", async () => {
  const skill = join(known.path, "demo");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# Demo");
  mkdirSync(unknown.path, { recursive: true });
  const marker = join(unknown.path, "keep.txt");
  writeFileSync(marker, "keep");

  expect(validateState(state)).toHaveLength(2);
  await repairCacheDirs(state, { interactive: false, approveCacheRepairs: true });
  expect(state.sources).toMatchObject([{ url: "sample/tools", type: "github", skillsInstalled: ["demo"] }]);
  expect(state.skillSourceDirs).toEqual([known, local]);
  expect(readFileSync(marker, "utf8")).toBe("keep");
  expect(validateState(state)).toEqual([]);
  await repairCacheDirs(state, { interactive: false, approveCacheRepairs: true });
  expect(storage.saveState).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
});

it("drops a saved test fixture folder without approval", async () => {
  const root = join(sourceCacheRoot(), "sample_tools_fixtures");
  const fixture = { label: "fixture", path: join(root, "real-e2e", "fixtures", "case") };
  mkdirSync(fixture.path, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "agentbrew" }));
  state.skillSourceDirs = [fixture, local];
  vi.spyOn(console, "error").mockImplementation(() => {});

  await repairCacheDirs(state, { interactive: false });

  expect(state.skillSourceDirs).toEqual([local]);
  expect(storage.saveState).toHaveBeenCalledTimes(1);
});

it("skips unattended repairs without explicit approval", async () => {
  const hint = vi.spyOn(console, "error").mockImplementation(() => {});
  await repairCacheDirs(state, { interactive: false });
  expect(hint).toHaveBeenCalledWith(expect.stringContaining("agentbrew status --fix --approve-cache-repairs"));
  expect(confirm).not.toHaveBeenCalled();
  expect(storage.saveState).not.toHaveBeenCalled();
  expect(validateState(state)).toHaveLength(2);
});

it("asks separately and respects a declined drop", async () => {
  vi.stubGlobal("process", { ...process, stdin: { isTTY: true }, stdout: { isTTY: true } });
  try {
    vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await repairCacheDirs(state, { interactive: true });
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("Drop 'unknown'") }),
    );
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("Track sample/tools") }),
    );
    expect(state.skillSourceDirs).toEqual([known, unknown, local]);
    expect(validateState(state)).toEqual([expect.stringContaining("unknown")]);
  } finally {
    vi.unstubAllGlobals();
  }
});

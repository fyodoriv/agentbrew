import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Install, apply and the sync after it run for real, in the scratch HOME. Only the
// sync modules that own neither a server nor a skill do nothing.
vi.mock("../sync/delivery-engines.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sync/delivery-engines.js")>()),
  syncRules: async () => undefined,
  syncHooks: async () => undefined,
}));
vi.mock("../sync/command-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sync/command-sync.js")>()),
  syncCommands: async () => undefined,
}));
vi.mock("../sync/agents-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sync/agents-sync.js")>()),
  syncAgentDefs: async () => undefined,
}));
vi.mock("../sync/model-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sync/model-sync.js")>()),
  syncModels: async () => undefined,
}));
vi.mock("../sync/instructions-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sync/instructions-sync.js")>()),
  syncInstructions: async () => undefined,
}));

import { addSource } from "../add-source.js";
import { getSourceCacheDir, resetSessionCache, sourceCacheRoot } from "../catalog/index-source.js";
import { installSummary } from "../catalog/install.js";
import { installSkill } from "../catalog/install-skill.js";
import { remove } from "../remove.js";
import { requireState, saveState } from "../state.js";
import { syncSkillsOrThrow } from "../sync/skills-sync.js";
import { fixtureGit } from "../test-utils/plugin-fixture.js";
import { registerInstallCommand } from "./cli-install.js";
import { buildTestProgram } from "./test-program.js";

const configDir = () => join(homedir(), ".config", "agentbrew");
const agentConfig = () => join(homedir(), ".kiro", "settings", "mcp.json");
const linkPath = (name: string) => join(homedir(), ".kiro", "skills", name);

interface State {
  mcpServers?: Array<{ name: string }>;
  sources?: Array<{ url: string; skillsInstalled: string[] }>;
}

const state = () => yaml.load(readFileSync(join(configDir(), "state.yaml"), "utf8")) as State;
const serverNames = () => (state().mcpServers ?? []).map((server) => server.name);
const sourceUrls = () => (state().sources ?? []).map((source) => source.url);

let savedArgv: string[];
let folder: string;
let project: string;

function makeSkill(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: A test skill.\n---\n\n# ${name}\n`);
  return dir;
}

async function agentbrew(...args: string[]): Promise<void> {
  process.argv = ["node", "agentbrew", ...args];
  await buildTestProgram(registerInstallCommand).parseAsync(process.argv);
}

beforeEach(() => {
  savedArgv = process.argv;
  process.exitCode = undefined;
  process.env.AGENTBREW_MCPM_BIN = join(homedir(), "no-mcpm-here");
  for (const dir of [configDir(), join(homedir(), ".kiro"), join(homedir(), ".agents")])
    rmSync(dir, { recursive: true, force: true });

  folder = mkdtempSync(join(homedir(), "my-skills-"));
  makeSkill(folder, "alpha");
  makeSkill(folder, "beta");

  project = mkdtempSync(join(homedir(), "project-"));
  makeSkill(join(project, "project-skills"), "gamma");
  writeFileSync(
    join(project, "Agentfile.yaml"),
    "mcp:\n  - name: project-server\n    command: node\nsources:\n  - ./project-skills\n",
  );
  vi.spyOn(process, "cwd").mockReturnValue(project);

  mkdirSync(configDir(), { recursive: true });
  mkdirSync(join(homedir(), ".kiro", "settings"), { recursive: true });
  mkdirSync(join(homedir(), ".kiro", "skills"), { recursive: true });
  writeFileSync(agentConfig(), '{ "mcpServers": {} }\n');
  saveState({
    agents: [{ name: "kiro", detected: true, skillsDir: join(homedir(), ".kiro", "skills"), mcpConfig: agentConfig() }],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
  } as never);
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  delete process.env.AGENTBREW_MCPM_BIN;
  vi.restoreAllMocks();
});

describe("an install that names one source changes only that source", () => {
  it("keeps installed links across removal and re-addition by git address", async () => {
    fixtureGit(folder, "init", "-q", "-b", "main");
    fixtureGit(folder, "add", "alpha");
    fixtureGit(folder, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init");
    const url = pathToFileURL(folder).href;
    saveState({ ...requireState()!, skillInstallMode: "native" });
    const other = makeSkill(join(sourceCacheRoot(), "other"), "neighbor");
    const manual = makeSkill(project, "manual");
    symlinkSync(other, linkPath("neighbor"));
    symlinkSync(manual, linkPath("manual"));

    expect(await addSource(url, { skill: "alpha" })).toBe(true);
    const cache = getSourceCacheDir(requireState()!.sources![0]);
    const check = (step: string) => {
      expect(existsSync(join(cache, "alpha", "SKILL.md")), step).toBe(true);
      expect(readlinkSync(linkPath("neighbor")), step).toBe(other);
      expect(readlinkSync(linkPath("manual")), step).toBe(manual);
      expect(existsSync(linkPath("alpha")), step).toBe(true);
      expect(readlinkSync(linkPath("alpha")), step).toBe(join(configDir(), "installed-skills", "alpha"));
    };
    await syncSkillsOrThrow();
    check("add and sync");
    expect(await remove(url, { yes: true })).toBe("source");
    expect(sourceUrls()).toEqual([]);
    check("remove");
    await syncSkillsOrThrow();
    check("sync after remove");
    resetSessionCache();
    expect(await addSource(url, {})).toBe(true);
    check("add again");
    await syncSkillsOrThrow();
    check("sync after adding again");
    expect(state().sources?.[0]?.skillsInstalled).toEqual(["alpha"]);
  });

  it("does not apply the Agentfile of the project it runs in", async () => {
    await agentbrew("install", folder, "--yes");

    expect(sourceUrls()).toEqual([folder]);
    expect(serverNames()).toEqual([]);
    expect(existsSync(linkPath("gamma"))).toBe(false);
  });

  it("keeps the link of a skill already linked from that folder", async () => {
    symlinkSync(join(folder, "alpha"), linkPath("alpha"));

    await agentbrew("install", folder, "--yes");

    expect(existsSync(linkPath("alpha"))).toBe(true);
    expect(readlinkSync(linkPath("alpha"))).toBe(join(folder, "alpha"));
    // The link is a selection. No other skill of the folder gets one.
    expect(state().sources?.[0]?.skillsInstalled).toEqual(["alpha"]);
    expect(existsSync(linkPath("beta"))).toBe(false);
  });

  it("records the linked skill for `add` too, which runs no sync", async () => {
    symlinkSync(join(folder, "alpha"), linkPath("alpha"));

    expect(await addSource(folder, {})).toBe(true);

    expect(state().sources?.[0]?.skillsInstalled).toEqual(["alpha"]);
  });

  it("records the linked skill when a catalog skill registers the folder", async () => {
    symlinkSync(join(folder, "beta"), linkPath("beta"));

    await installSkill(
      { name: "alpha", source: folder, description: "A test skill.", category: "dev", recommended: false },
      installSummary,
    );

    expect(state().sources?.find((source) => source.url === folder)?.skillsInstalled).toEqual(["alpha", "beta"]);
  });

  it("saves the source when one agent skills path cannot be read", async () => {
    const shared = join(homedir(), ".agents");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "skills"), "a plain file, not a folder\n");
    symlinkSync(join(folder, "alpha"), linkPath("alpha"));

    expect(await addSource(folder, {})).toBe(true);

    expect(state().sources?.[0]?.skillsInstalled).toEqual(["alpha"]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(join(shared, "skills")));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("then add the source again"));
  });

  it("records no skill for a link with another name or from another folder", async () => {
    symlinkSync(join(folder, "alpha"), linkPath("renamed"));
    symlinkSync(join(project, "project-skills", "gamma"), linkPath("gamma"));

    expect(await addSource(folder, {})).toBe(true);

    expect(state().sources?.[0]?.skillsInstalled).toEqual([]);
  });
});

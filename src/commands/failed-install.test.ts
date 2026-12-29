import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The commands run for real, in the scratch HOME. Off: the sync after a command,
// `npx` (it fails, as for a wrong name or no network) and the clone of a remote.
vi.mock("../sync-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sync-runner.js")>();
  return { ...actual, autoSync: vi.fn(async () => {}) };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const run = actual.execFileSync as (...args: unknown[]) => unknown;
  const execFileSync = (file: string, ...rest: unknown[]) => {
    if (file === "npx") throw new Error("Command failed: npx");
    return run(file, ...rest);
  };
  return { ...actual, execFileSync };
});
vi.mock("../catalog/index-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../catalog/index-source.js")>();
  return {
    ...actual,
    indexSource: (source: Parameters<typeof actual.indexSource>[0]) =>
      source.type === "local" ? actual.indexSource(source) : [],
  };
});

import { applyAgentfile } from "../agentfile.js";
import * as state from "../state.js";
import { saveState } from "../state.js";
import * as mcp from "../sync/mcp-sync-commands.js";
import { autoSync } from "../sync-runner.js";
import * as utils from "../utils.js";
import { registerCoreCommands } from "./cli-core.js";
import { registerInstallCommand } from "./cli-install.js";
import { registerMcpCommands } from "./cli-mcp.js";
import { buildTestProgram } from "./test-program.js";

const configDir = () => join(homedir(), ".config", "agentbrew");
const agentfile = () => join(configDir(), "Agentfile.yaml");
const stateFile = () => join(configDir(), "state.yaml");
const AGENTFILE = "# Agentfile\nsources:\n  - kept/repo\n";
let savedArgv: string[];

async function agentbrew(...args: string[]): Promise<void> {
  process.argv = ["node", "agentbrew", ...args];
  const program = buildTestProgram((p) => {
    registerInstallCommand(p);
    registerMcpCommands(p, autoSync);
    registerCoreCommands(p);
  });
  await program.parseAsync(process.argv);
}

const savedSources = () =>
  ((yaml.load(readFileSync(stateFile(), "utf8")) as { sources?: { url: string }[] }).sources ?? []).map((s) => s.url);

/** Everything that the command printed. */
const output = () =>
  [console.log, console.warn, console.error].flatMap((print) => vi.mocked(print).mock.calls.flat()).join("\n");

beforeEach(() => {
  savedArgv = process.argv;
  process.exitCode = undefined;
  vi.mocked(autoSync).mockClear();
  rmSync(configDir(), { recursive: true, force: true });
  mkdirSync(configDir(), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(mkdtempSync(join(homedir(), "project-")));
  saveState({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" } as never);
  writeFileSync(agentfile(), AGENTFILE);
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("an install of a source that fails", () => {
  it.each([
    ["a repository that npx cannot add", () => "user/no-such-repo"],
    ["a local folder that does not exist", () => join(homedir(), "no-such-folder")],
  ])("changes nothing and exits 1: %s", async (_case, source) => {
    const before = readFileSync(stateFile(), "utf8");

    await agentbrew("install", source(), "--yes");

    expect(process.exitCode).toBe(1);
    expect(readFileSync(agentfile(), "utf8")).toBe(AGENTFILE);
    expect(readFileSync(stateFile(), "utf8")).toBe(before);
    expect(autoSync).not.toHaveBeenCalled();
  });
});

it("rejects an invalid global skillsOff before registering an MCP server", async () => {
  writeFileSync(agentfile(), "skillsOff: 3\n");
  const register = vi.spyOn(mcp, "addMcpServer").mockResolvedValue(undefined);

  await expect(agentbrew("install", "demo", "--command", "node")).rejects.toThrow(/skillsOff/);

  expect(register).not.toHaveBeenCalled();
  expect(readFileSync(agentfile(), "utf8")).toBe("skillsOff: 3\n");
  expect(autoSync).not.toHaveBeenCalled();
});

it.each([
  ["install", "demo", "--git", "https://git.example.com/demo.git"],
  ["mcp", "add", "demo", "--git", "https://git.example.com/demo.git"],
  ["mcp", "update", "demo"],
])("rejects invalid skillsOff before starting Git for %s %s", async (...args) => {
  writeFileSync(agentfile(), "skillsOff: 3\n");
  const checkGit = vi.spyOn(utils, "checkGitAvailable").mockReturnValue(false);

  await expect(agentbrew(...args)).rejects.toThrow(/skillsOff/);
  expect(checkGit).not.toHaveBeenCalled();
  expect(readFileSync(agentfile(), "utf8")).toBe("skillsOff: 3\n");
});

it("does not list or sync a source when the state lock refuses the save", async () => {
  const folder = join(process.cwd(), "tools");
  mkdirSync(folder);
  writeFileSync(join(folder, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
  const save = vi.spyOn(state, "saveState").mockReturnValue(false);

  await agentbrew("install", "./tools", "--yes");

  expect(save).toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(output()).not.toContain("Source registered");
  expect(savedSources()).toEqual([]);
  expect(readFileSync(agentfile(), "utf8")).toBe(AGENTFILE);
  expect(autoSync).not.toHaveBeenCalled();
});

it("keeps a source declaration and skips sync when removal cannot be saved", async () => {
  const folder = join(process.cwd(), "tools");
  mkdirSync(folder);
  writeFileSync(agentfile(), "# Agentfile\n");
  await agentbrew("install", "./tools", "--yes");
  expect(savedSources()).toEqual([folder]);
  const before = readFileSync(agentfile(), "utf8");
  vi.mocked(autoSync).mockClear();
  vi.spyOn(state, "saveState").mockReturnValue(false);

  await agentbrew("remove", "./tools", "--yes");

  expect(process.exitCode).toBe(1);
  expect(output()).not.toContain("removed from tracking");
  expect(savedSources()).toEqual([folder]);
  expect(readFileSync(agentfile(), "utf8")).toBe(before);
  expect(autoSync).not.toHaveBeenCalled();
});

describe("a source folder that is typed as a relative path", () => {
  it("is saved as an absolute path, and `remove` finds it by the typed text", async () => {
    // No other source, so that applying the Agentfile reaches no network.
    writeFileSync(agentfile(), "# Agentfile\n");
    const folder = join(process.cwd(), "local", "skills");
    mkdirSync(join(folder, "greet"), { recursive: true });
    writeFileSync(join(folder, "greet", "SKILL.md"), "---\nname: greet\ndescription: greet\n---\nhi\n");

    await agentbrew("install", "./local/skills", "--yes");

    expect(process.exitCode).toBeUndefined();
    expect(savedSources()).toEqual([folder]);
    expect((yaml.load(readFileSync(agentfile(), "utf8")) as { sources: string[] }).sources).toContain(folder);

    await agentbrew("remove", "./local/skills", "--yes");

    expect(process.exitCode).toBeUndefined();
    expect(savedSources()).toEqual([]);
    expect(readFileSync(agentfile(), "utf8")).not.toContain("local/skills");

    applyAgentfile(configDir(), { quiet: true, authoritative: true });
    expect(savedSources()).toEqual([]);
  });
});

describe("an install of a URL with a password that fails", () => {
  it("never prints the password and saves nothing", async () => {
    const password = "example-password";

    await agentbrew("install", `https://someone:${password}@git.example.com/team/repo.git`, "--yes");

    expect(process.exitCode).toBe(1);
    expect(output()).toContain("Running: npx skills add");
    expect(output()).not.toContain(password);
    expect(savedSources()).toEqual([]);
    expect(readFileSync(agentfile(), "utf8")).toBe(AGENTFILE);
  });
});

describe("an MCP server added to a project Agentfile", () => {
  const project = () => join(process.cwd(), "Agentfile.yaml");
  const add = () => agentbrew("install", "tool", "--local", "--", "node");

  it("says nothing about `Added` and exits 1 when the Agentfile does not load", async () => {
    writeFileSync(project(), "skillsOff: 3\n");

    await add();

    expect(process.exitCode).toBe(1);
    expect(output()).not.toContain("Added tool");
    expect(readFileSync(project(), "utf8")).toBe("skillsOff: 3\n");
  });

  it("says `Added` only the time that it changes the file", async () => {
    await add();
    const after = readFileSync(project(), "utf8");
    expect(output()).toContain("Added tool");
    vi.mocked(console.log).mockClear();

    await add();

    expect(process.exitCode).toBeUndefined();
    expect(output()).not.toContain("Added tool");
    expect(output()).toContain("tool is already in the Agentfile");
    expect(readFileSync(project(), "utf8")).toBe(after);
  });
});

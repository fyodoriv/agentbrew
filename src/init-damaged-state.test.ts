import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lock = vi.hoisted(() => ({ status: "locked" as "locked" | "busy" }));
vi.mock("./plugins/file-descriptor-lock.js", () => ({ tryLockPluginDescriptor: () => lock.status }));
vi.mock("./agents.js", async (original) => ({
  ...(await original<typeof import("./agents.js")>()),
  detectAgents: vi.fn(() => [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "y" }]),
  discoverAllSkills: vi.fn(() => new Map()),
}));
vi.mock("./mcp/mcp.js", async (original) => ({
  ...(await original<typeof import("./mcp/mcp.js")>()),
  discoverMcpServers: vi.fn(() => []),
}));
vi.mock("./core/agent-runtime.js", async (original) => ({
  ...(await original<typeof import("./core/agent-runtime.js")>()),
  checkHookPrerequisites: vi.fn(),
}));
vi.mock("./utils.js", async (original) => ({
  ...(await original<typeof import("./utils.js")>()),
  checkGitAvailable: vi.fn(() => true),
  checkPathConflicts: vi.fn(() => []),
}));
vi.mock("./sync/auto-sync.js", async (original) => ({
  ...(await original<typeof import("./sync/auto-sync.js")>()),
  installAutoSync: vi.fn(),
  isAutoSyncInstalled: vi.fn(() => true),
}));
vi.mock("./shell-hook.js", async (original) => ({
  ...(await original<typeof import("./shell-hook.js")>()),
  installShellHook: vi.fn(),
  isShellHookInstalled: vi.fn(() => true),
}));
vi.mock("./agentfile.js", async (original) => ({
  ...(await original<typeof import("./agentfile.js")>()),
  generateAgentfile: vi.fn(() => undefined),
}));

import { detectAgents } from "./agents.js";
import { init, initForce } from "./init.js";
import { getStatePath, invalidateState, loadState } from "./state.js";
import { checkGitAvailable } from "./utils.js";

const path = getStatePath();
const directory = dirname(path);
const skip = { skipInstall: true, skipSync: true };
// What the `init` command passes.
const command = { ...skip, moveDamagedState: true };
const kept = (prefix: string) => readdirSync(directory).filter((name) => name.startsWith(prefix));
const output = () => vi.mocked(console.log).mock.calls.flat().join("\n");

beforeEach(() => {
  mkdirSync(directory, { recursive: true });
  invalidateState();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  lock.status = "locked";
  process.exitCode = undefined;
  rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe.each([
  ["that does not parse", "agents: [unclosed\n"],
  ["that is empty", ""],
])("a state.yaml %s", (_shape, damaged) => {
  it.each([
    ["init --force", () => initForce(skip)],
    ["init", () => init(command)],
  ])("is moved aside by %s, which then writes a new one", async (_command, run) => {
    writeFileSync(path, damaged);
    writeFileSync(`${path}.bak`, "schemaVersion: 1\nsources: []\n");

    await run();

    const [aside] = kept("state.yaml.damaged-");
    const [backup] = kept("state.yaml.bak.");
    expect(readFileSync(join(directory, aside), "utf8")).toBe(damaged);
    expect(readFileSync(join(directory, backup), "utf8")).toBe("schemaVersion: 1\nsources: []\n");
    expect(output()).toContain(join(directory, aside));
    invalidateState();
    expect(loadState()?.agents?.[0]?.name).toBe("claude-code");
    expect(process.exitCode).toBeUndefined();
  });
});

describe.each([
  ["no agent is installed", () => vi.mocked(detectAgents).mockReturnValueOnce([])],
  ["git is missing", () => vi.mocked(checkGitAvailable).mockReturnValueOnce(false)],
])("a damaged state.yaml when %s", (_case, remove) => {
  it.each([
    ["init --force", () => initForce(skip)],
    ["init", () => init(command)],
  ])("stays in place and %s fails", async (_command, run) => {
    writeFileSync(path, "agents: [unclosed\n");
    remove();

    await run();

    expect(readFileSync(path, "utf8")).toBe("agents: [unclosed\n");
    expect(kept("state.yaml.damaged-")).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

it("keeps a readable state.yaml in place", async () => {
  writeFileSync(path, "schemaVersion: 1\nagents: []\n");

  await initForce(skip);

  expect(kept("state.yaml.damaged-")).toEqual([]);
});

it.skipIf(process.platform === "win32")("moves nothing while a living owner holds the lock", async () => {
  writeFileSync(path, "agents: [unclosed\n");
  lock.status = "busy";

  await expect(initForce(skip)).rejects.toThrow(/Cannot lock state\.yaml/);

  expect(readFileSync(path, "utf8")).toBe("agents: [unclosed\n");
  expect(kept("state.yaml.damaged-")).toEqual([]);
});

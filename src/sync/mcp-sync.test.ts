import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as catalog from "../catalog/types.js";
import { createTestContext } from "../core/context.js";
import { contentHash, type Manifest } from "../manifest.js";
import { makeMcpAgentDef } from "../test-utils/mcp-fixtures.js";
import type { AgentBrewState, McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { entryRecord } from "./mcp-ownership.js";

// The in-memory filesystem has no descriptors. The Codex budget test exercises the process lock.
vi.mock("../core/codex-config-lock.js", () => ({
  withCodexConfigLock: (_path: string, update: () => unknown) => update(),
  withConfigLock: (_path: string, update: () => unknown) => update(),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
}));

vi.mock("write-file-atomic", () => ({
  sync: vi.fn(),
}));

vi.mock("./orca-codex-homes.js", () => ({ getOrcaMcpHomes: () => [], getOrcaCodexHomes: () => [] }));

vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(() => ({
    status: 0,
    stdout: Buffer.from(""),
    stderr: Buffer.from(""),
    error: null,
    pid: 0,
    signal: null,
    output: [],
  })),
  // resolveFromKeychain + resolveGitHubToken in src/mcp/env-vars.ts use execFileSync —
  // default to throwing so unmocked tests see "Keychain miss" / "gh auth token miss".
  // Per-test overrides via `vi.mocked(execFileSync).mockReturnValueOnce(...)`.
  execFileSync: vi.fn(() => {
    throw new Error("execFileSync mocked: no return value configured for this test");
  }),
}));

vi.mock("../state.js", () => {
  const loadState = vi.fn();
  return { loadState, requireState: loadState, saveState: vi.fn() };
});

vi.mock("../import.js", () => ({
  discoverUnmanagedServers: vi.fn(() => []),
}));

vi.mock("../memory/sync-hooks.js", () => ({
  prepareMemoryForMcpSync: vi.fn(async () => {}),
  syncInstalledMemoryPacks: vi.fn(async () => {}),
}));

vi.mock("./mcp-delegate.js", () => ({
  delegateMcpClientEdit: vi.fn(() => ({ ok: false, carveOuts: [], perClient: [] })),
  delegateMcpUninstall: vi.fn(() => ({
    ok: false,
    carveOuts: [],
    perClient: [],
    globalUninstall: { ok: false },
  })),
  delegateMcpNew: vi.fn(() => ({ ok: false })),
  isMcpmAvailable: vi.fn(() => true),
  listMcpmServerNames: vi.fn(() => new Set()),
  readMcpmServers: vi.fn(() => []),
  mcpServerConfigEquals: vi.fn((left, right) => JSON.stringify(left) === JSON.stringify(right)),
  readMcpmServer: vi.fn(() => undefined),
}));

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { sync as writeFileSync } from "write-file-atomic";
import { discoverUnmanagedServers } from "../import.js";
import * as adapters from "../mcp/adapters.js";
import { JsonAdapter } from "../mcp/adapters.js";
import { disableMemoryInState, enableMemoryInState } from "../memory/enable.js";
import { prepareMemoryForMcpSync } from "../memory/sync-hooks.js";
import { loadState, saveState } from "../state.js";
import {
  delegateMcpClientEdit,
  delegateMcpNew,
  delegateMcpUninstall,
  isMcpmAvailable,
  mcpServerConfigEquals,
  readMcpmServer,
} from "./mcp-delegate.js";
import {
  addMcpServer,
  computeDiffWithAdapter,
  computeServerList,
  getMcpmIntersectionAgents,
  getMcpTargetAgents,
  previewMcpRemoval,
  removeMcpServer,
  requiresNativeHttpTransport,
  syncMcpPermissions,
  syncMcpServers,
  syncWithAdapter,
} from "./mcp-sync.js";

const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockWriteFileSync = vi.mocked(writeFileSync);
const mockSpawnSync = vi.mocked(spawnSync);

const mockLoadState = vi.mocked(loadState);
const mockSaveState = vi.mocked(saveState);
const mockDiscoverUnmanagedServers = vi.mocked(discoverUnmanagedServers);
const mockDelegateMcpClientEdit = vi.mocked(delegateMcpClientEdit);
const mockDelegateMcpNew = vi.mocked(delegateMcpNew);
const mockMcpServerConfigEquals = vi.mocked(mcpServerConfigEquals);
const mockReadMcpmServer = vi.mocked(readMcpmServer);
const mockIsMcpmAvailable = vi.mocked(isMcpmAvailable);

/** Config files for one test: reads see earlier writes. Cleared before each test. */
const configFiles: Record<string, string> = {};

/** Make config files remember writes, so the post-write readback sees what was written. Unwritten files read as `{}`. */
function mockWritableConfigFiles(): void {
  mockReadFileSync.mockImplementation((pathArg) => configFiles[String(pathArg)] ?? "{}");
  mockWriteFileSync.mockImplementation((path: string | Buffer, data: string | Buffer) => {
    configFiles[String(path)] = String(data);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const path of Object.keys(configFiles)) delete configFiles[path];
  mockIsMcpmAvailable.mockReturnValue(true);
  mockDiscoverUnmanagedServers.mockReset();
  mockDiscoverUnmanagedServers.mockReturnValue([]);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    name: "test-server",
    command: "npx",
    args: ["-y", "@test/mcp"],
    env: {},
    source: "user",
    ...overrides,
  };
}

/** The manifest of an install whose earlier sync wrote this Codex entry. */
function wroteEarlier(path: string, name: string): Manifest {
  const entry = adapters.getAdapter({ name: "codex", mcpFormat: "toml" }).readEntries(path, "mcp_servers")[name];
  return { hashes: {}, mcpEntryOwners: { [`codex/${name}`]: entryRecord(entry) } };
}

describe("syncMcpServers", () => {
  it("returns early when not initialized", async () => {
    mockLoadState.mockReturnValue(undefined);
    await syncMcpServers();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("skips when no servers", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    await syncMcpServers();
    expect(console.log).toHaveBeenCalledWith("No MCP servers to sync.");
  });

  it("persists a repaired memory registration through the active context before fan-out", async () => {
    const state: AgentBrewState = {
      agents: [],
      sources: [],
      mcpServers: [],
      memory: { enabled: true },
      catalogVersion: "0.1.0",
    };
    const ctx = createTestContext(state);
    const save = vi.spyOn(ctx.state, "save");

    await syncMcpServers({ quiet: true }, ctx);

    expect(save).toHaveBeenCalledTimes(1);
    expect(ctx.stateManager.current?.mcpServers?.[0]).toMatchObject({
      name: "memory",
      source: "agentbrew-memory",
      url: "http://127.0.0.1:18765/mcp",
    });

    await syncMcpServers({ quiet: true }, ctx);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("records a memory failure as a sync error after the fan-out, even in quiet mode", async () => {
    const state: AgentBrewState = {
      agents: [],
      sources: [],
      mcpServers: [],
      memory: { enabled: true },
      catalogVersion: "0.1.0",
    };
    const ctx = createTestContext(state);
    vi.mocked(prepareMemoryForMcpSync).mockRejectedValueOnce(new Error("launchctl timed out after 15 s"));

    await expect(syncMcpServers({ quiet: true }, ctx)).rejects.toThrow(
      "Memory sync skipped: launchctl timed out after 15 s",
    );
    expect(isMcpmAvailable).toHaveBeenCalled();
  });

  it("does not fail sync when the upgraded memory job only returns a bootstrap warning", async () => {
    const state: AgentBrewState = {
      agents: [],
      sources: [],
      mcpServers: [],
      memory: { enabled: true },
      catalogVersion: "0.1.0",
    };
    const ctx = createTestContext(state);
    vi.mocked(prepareMemoryForMcpSync).mockResolvedValueOnce("The upgraded memory job serves no bootstrap profile.");

    await syncMcpServers({ quiet: true }, ctx);
    expect(prepareMemoryForMcpSync).toHaveBeenCalled();
  });

  it("keeps the managed loopback memory transport reachable by every primary agent", () => {
    const primary = ["claude-code", "kiro", "codex"].map((name) => makeMcpAgentDef(name));
    const memory = makeServer({ name: "memory", command: "", args: [], url: "http://127.0.0.1:18765/mcp" });

    expect(requiresNativeHttpTransport(memory)).toBe(false);
    expect(getMcpTargetAgents(primary).map((agent) => agent.name)).toEqual(["kiro"]);
    expect(getMcpmIntersectionAgents(primary).map((agent) => agent.name)).toEqual(["claude-code", "codex"]);
  });

  it("writes optional, bounded Codex memory directly even when mcpm is available", async () => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    const memory = enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] = [
      "[mcp_servers.memory]",
      `url = "${memory.url}"`,
      "[mcp_servers.mcpm_memory]",
      'command = "mcpm"',
      'args = ["run", "memory"]',
      "[mcp_servers.other]",
      'command = "npm"',
      'args = ["exec", "--", "example-mcp@1.0.0"]',
      "",
    ].join("\n");
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    const ctx = { ...createTestContext(state), manifest: { hashes: {} } satisfies Manifest };
    await syncMcpServers({ quiet: true }, ctx);

    expect(mockDelegateMcpNew).not.toHaveBeenCalled();
    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    const entries = adapter.readEntries(path, "mcp_servers");
    expect(entries.memory).toEqual({ url: memory.url, required: false, startup_timeout_sec: 3, tool_timeout_sec: 3 });
    expect(entries.mcpm_memory).toBeDefined();

    await syncMcpServers({ quiet: true, prune: true, dryRun: true }, ctx);
    expect(adapter.readEntries(path, "mcp_servers")).toEqual(entries);
    await syncMcpServers({ quiet: true, prune: true }, ctx);
    expect(adapter.readEntries(path, "mcp_servers")).toEqual({ memory: entries.memory, other: entries.other });

    ctx.state.update(disableMemoryInState);
    await syncMcpServers({ quiet: true, prune: true }, ctx);
    expect(adapter.readEntries(path, "mcp_servers")).toEqual({ other: entries.other });
  });

  it("carries Codex memory allow and deny rules to the renamed tools", async () => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    const memory = enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] = [
      "[mcp_servers.memory]",
      `url = "${memory.url}"`,
      'enabled_tools = ["get_bootstrap_profile", "commit_session_legacy", "get_onboarding_guide"]',
      'disabled_tools = ["commit_session_legacy", "memory_onboarding_guide"]',
      "",
    ].join("\n");
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    const ctx = { ...createTestContext(state), manifest: wroteEarlier(path, "memory") };
    await syncMcpServers({ quiet: true }, ctx);
    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    const entries = adapter.readEntries(path, "mcp_servers");
    expect(entries.memory).toMatchObject({
      enabled_tools: [
        "get_bootstrap_profile",
        "commit_session_legacy",
        "get_onboarding_guide",
        "memory_bootstrap_profile",
      ],
      disabled_tools: ["commit_session_legacy", "memory_onboarding_guide", "memory_commit_session"],
    });
    const before = configFiles[path];
    await syncMcpServers({ quiet: true }, ctx);
    expect(configFiles[path]).toBe(before);
  });

  it("keeps the stricter Codex approval mode when memory tools are renamed", async () => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    const memory = enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] = [
      "[mcp_servers.memory]",
      `url = "${memory.url}"`,
      'default_tools_approval_mode = "approve"',
      "[mcp_servers.memory.tools.get_bootstrap_profile]",
      'approval_mode = "prompt"',
      "[mcp_servers.memory.tools.commit_session_legacy]",
      'approval_mode = "writes"',
      "[mcp_servers.memory.tools.memory_commit_session]",
      'approval_mode = "auto"',
      "[mcp_servers.memory.tools.get_onboarding_guide]",
      'approval_mode = "auto"',
      "[mcp_servers.memory.tools.memory_onboarding_guide]",
      'approval_mode = "prompt"',
      "",
    ].join("\n");
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    const ctx = { ...createTestContext(state), manifest: wroteEarlier(path, "memory") };
    await syncMcpServers({ quiet: true }, ctx);

    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    const entries = adapter.readEntries(path, "mcp_servers");
    expect(entries.memory?.tools).toEqual({
      get_bootstrap_profile: { approval_mode: "prompt" },
      memory_bootstrap_profile: { approval_mode: "prompt" },
      commit_session_legacy: { approval_mode: "writes" },
      memory_commit_session: { approval_mode: "writes" },
      get_onboarding_guide: { approval_mode: "auto" },
      memory_onboarding_guide: { approval_mode: "prompt" },
    });
    const before = configFiles[path];
    await syncMcpServers({ quiet: true }, ctx);
    expect(configFiles[path]).toBe(before);
  });

  it("keeps the Codex opt-out from the legacy memory wrapper", async () => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    const before = '[mcp_servers.mcpm_memory]\ncommand = "mcpm"\nargs = ["run", "memory"]\nenabled = false\n';
    configFiles[path] = before;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers({ quiet: true, prune: true }, { ...createTestContext(state), manifest: { hashes: {} } });

    expect(configFiles[path]).toBe(before);
  });

  it.each([
    'default_tools_approval_mode = "prompt"',
    '[mcp_servers.mcpm_memory.tools.memory_commit_session]\napproval_mode = "prompt"',
  ])("does not add native HTTP beside a Codex wrapper with %s", async (approval) => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    const before = `[mcp_servers.mcpm_memory]\ncommand = "mcpm"\nargs = ["run", "memory"]\n${approval}\n`;
    configFiles[path] = before;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers({ quiet: true, prune: true }, { ...createTestContext(state), manifest: { hashes: {} } });

    expect(configFiles[path]).toBe(before);
  });

  it("fills only missing Codex memory defaults and leaves manual settings in place", async () => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    const memory = enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] = `[mcp_servers.memory]\nurl = "${memory.url}"\nrequired = true\nstartup_timeout_ms = 10000\n`;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const ctx = { ...createTestContext(state), manifest: wroteEarlier(path, "memory") };
    await syncMcpServers({ quiet: true }, ctx);

    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    expect(adapter.readEntries(path, "mcp_servers").memory).toEqual({
      url: memory.url,
      required: true,
      startup_timeout_ms: 10000,
      tool_timeout_sec: 3,
    });
    mockWriteFileSync.mockClear();
    await syncMcpServers({ quiet: true }, ctx);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("keeps recorded Codex memory after a person removes its timeouts under a disabled wrapper", async () => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0",
    };
    const memory = enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    const record = entryRecord(adapter.toEntry(memory, "codex"));
    const manifest = { hashes: {}, mcpEntryOwners: { "codex/memory": record } };
    const ctx = { ...createTestContext(state), manifest };
    configFiles[path] =
      '[mcp_servers.mcpm_memory]\ncommand = "mcpm"\nargs = ["run", "memory"]\nenabled = false\n' +
      `[mcp_servers.memory]\nurl = "${memory.url}"\n`;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    await syncMcpServers({ quiet: true, prune: true }, ctx);
    await syncMcpServers({ quiet: true, prune: true }, ctx);
    expect(adapter.readEntries(path, "mcp_servers").memory).toEqual({ url: memory.url });
    expect(manifest.mcpEntryOwners["codex/memory"]).toBe(record);
  });

  it("honors a Codex memory wrapper's enabled_tools restriction", async () => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    const memory = enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    const before = '[mcp_servers.mcpm_memory]\ncommand = "mcpm"\nargs = ["run", "memory"]\nenabled_tools = []\n';
    configFiles[path] = before;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const ctx = { ...createTestContext(state), manifest: { hashes: {} } };

    await syncMcpServers({ quiet: true }, ctx);
    expect(configFiles[path]).toBe(before);

    await syncMcpServers({ quiet: true, prune: true }, ctx);
    expect(configFiles[path]).toBe(before);

    configFiles[path] += `\n[mcp_servers.memory]\nurl = "${memory.url}"\n`;
    await syncMcpServers({ quiet: true, prune: true, dryRun: true }, ctx);
    expect(configFiles[path]).toContain("[mcp_servers.memory]");
    await syncMcpServers({ quiet: true }, ctx);
    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    expect(adapter.readEntries(path, "mcp_servers")).toEqual({
      mcpm_memory: { command: "mcpm", args: ["run", "memory"], enabled_tools: [] },
      memory: { url: memory.url },
    });
    expect(configFiles[path]).toContain(before);
  });

  it.each([
    { setting: 'http_headers = { "X-Team" = "team-fixture" }' },
    { setting: 'enabled_tools = ["search"]' },
  ])("keeps a customized native memory entry with $setting", async ({ setting }) => {
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    const memory = enableMemoryInState(state);
    const path = expandHome("~/.codex/config.toml");
    const before = [
      "[mcp_servers.mcpm_memory]",
      'command = "mcpm"',
      'args = ["run", "memory"]',
      "enabled = false",
      "",
      "[mcp_servers.memory]",
      `url = "${memory.url}"`,
      setting,
      "",
    ].join("\n");
    configFiles[path] = before;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const ctx = createTestContext(state);
    const warn = vi.fn();
    ctx.logger.warn = warn;

    await syncMcpServers({ quiet: true }, ctx);
    expect(configFiles[path]).toBe(before);
    expect(warn.mock.calls.flat()).toContain(
      'Codex MCP "memory" kept the customized native entry alongside the restricted "mcpm_memory" wrapper.',
    );
  });

  it("keeps comments outside the updated terminal Codex table", async () => {
    const path = expandHome("~/.codex/config.toml");
    const before = [
      "# User settings",
      'model = "user-model" # User model',
      "",
      "[mcp_servers.remote]",
      'url = "https://example.com/old"',
      "",
      "# User server",
      "[mcp_servers.other]",
      'command = "example" # User launch',
      "",
    ].join("\n");
    configFiles[path] = before;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [makeServer({ name: "remote", url: "https://example.com/new" })],
      catalogVersion: "0.1.0",
    };
    const mcpEntryOwners = { "codex/remote": entryRecord({ url: "https://example.com/old" }) };
    await syncMcpServers({ quiet: true }, { ...createTestContext(state), manifest: { hashes: {}, mcpEntryOwners } });
    expect(configFiles[path]).toBe(before.replace("/old", "/new"));
  });

  it("keeps a Codex URL that a person changed, despite an older header receipt", async () => {
    const path = expandHome("~/.codex/config.toml");
    const before = '[mcp_servers.remote]\nurl = "https://example.com/person"\n';
    configFiles[path] = before;
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [makeServer({ name: "remote", url: "https://example.com/new" })],
      catalogVersion: "0.1.0",
    };
    const manifest: Manifest = {
      hashes: {},
      mcpEntryOwners: { "codex/remote": entryRecord({ url: "https://example.com/old" }) },
      codexMcpHeaders: { [path]: { remote: { bearer_token_env_var: "older-receipt" } } },
    };

    await syncMcpServers({ quiet: true }, { ...createTestContext(state), manifest });

    // The sync retires the old receipt in a comment line. The entry itself is unchanged.
    expect(configFiles[path]).toBe(`# agentbrew MCP header receipts: {}\n${before}`);
  });

  it.each(["failed manifest save", "rollback"])("retires owned Codex headers after %s", async (scenario) => {
    const server = makeServer({
      name: "remote",
      source: "agentfile",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer ${MANAGED_FIXTURE}" },
    });
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [server],
      catalogVersion: "0.1.0",
    };
    const path = expandHome("~/.codex/config.toml");
    const manifestPath = expandHome("~/.config/agentbrew/manifest.json");
    configFiles[path] = '# Keep this comment\n[mcp_servers.remote]\nurl = "https://example.com/mcp"\n';
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    if (scenario === "failed manifest save") {
      mockWriteFileSync.mockImplementation((file, data) => {
        if (String(file) === manifestPath) throw new Error("Fixture manifest write failed");
        configFiles[String(file)] = String(data);
      });
    }
    await syncMcpServers({ quiet: true }, createTestContext(state));
    const snapshot = configFiles[path];
    expect(snapshot).toContain('bearer_token_env_var = "MANAGED_FIXTURE"');
    const nextState = { ...state, mcpServers: [{ ...server, headers: undefined }] };
    const next = createTestContext(nextState);
    if (scenario === "rollback") {
      await syncMcpServers({ quiet: true }, next);
      expect(configFiles[path]).not.toContain("bearer_token_env_var");
      configFiles[path] = snapshot;
    } else {
      expect(mockWriteFileSync.mock.calls.some(([file]) => String(file) === manifestPath)).toBe(true);
      expect(configFiles[manifestPath]).toBeUndefined();
    }

    const warn = vi.fn();
    next.logger.warn = warn;
    await syncMcpServers({ quiet: true }, next);

    expect(configFiles[path]).not.toContain("bearer_token_env_var");
    expect(configFiles[path]).toContain("# Keep this comment");
    expect(warn.mock.calls.flat().join("\n")).not.toContain("unknown ownership");
  });

  it("uses legacy header receipts without claiming a hand-set replacement", async () => {
    const url = "https://example.com/mcp";
    const server = makeServer({ name: "managed", url });
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [server, { ...server, name: "manual" }],
      catalogVersion: "0.1.0",
    };
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] = [
      "[mcp_servers.managed]",
      `url = "${url}"`,
      'bearer_token_env_var = "OLD_FIXTURE"',
      "[mcp_servers.manual]",
      `url = "${url}"`,
      'bearer_token_env_var = "OWNER_FIXTURE"',
      "",
    ].join("\n");
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const receipt = { bearer_token_env_var: contentHash(JSON.stringify([url, "OLD_FIXTURE"])) };
    const manifest: Manifest = { hashes: {}, codexMcpHeaders: { [path]: { managed: receipt, manual: receipt } } };
    const ctx = { ...createTestContext(state), manifest };
    await syncMcpServers({ quiet: true }, ctx);

    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    expect(adapter.readEntries(path, "mcp_servers")).toEqual({
      managed: { url },
      manual: { url, bearer_token_env_var: "OWNER_FIXTURE" },
    });
  });

  it("retires only agentbrew-written Codex auth and warns about unknown ownership", async () => {
    const server = makeServer({
      name: "remote",
      source: "agentfile",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer ${MANAGED_FIXTURE}" },
    });
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [server, { ...server, name: "manual", headers: { Authorization: "Bearer ${OWNER_FIXTURE}" } }],
      catalogVersion: "0.1.0",
    };
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] =
      '[mcp_servers.manual]\nurl = "https://example.com/mcp"\nbearer_token_env_var = "OWNER_FIXTURE"\n';
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const warn = vi.fn();
    const ctx = { ...createTestContext(state), manifest: { hashes: {} } satisfies Manifest };
    ctx.logger.warn = warn;
    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });

    await syncMcpServers({ quiet: true }, ctx);
    expect(adapter.readEntries(path, "mcp_servers").remote.bearer_token_env_var).toBe("MANAGED_FIXTURE");
    ctx.state.update((current) => {
      current.mcpServers = [
        { ...server, headers: undefined },
        { ...server, name: "manual", headers: undefined },
      ];
    });
    warn.mockClear();

    await syncMcpServers({ quiet: true, dryRun: true }, ctx);
    expect(adapter.readEntries(path, "mcp_servers").remote.bearer_token_env_var).toBe("MANAGED_FIXTURE");
    await syncMcpServers({ quiet: true }, ctx);

    expect(adapter.readEntries(path, "mcp_servers")).toEqual({
      remote: { url: server.url },
      manual: { url: server.url, bearer_token_env_var: "OWNER_FIXTURE" },
    });
    expect(warn.mock.calls.flat().filter((line) => line.includes("bearer_token_env_var"))).toEqual([
      expect.stringMatching(/manual.*bearer_token_env_var/),
    ]);
    expect(warn.mock.calls.flat().join("\n")).not.toContain("OWNER_FIXTURE");
  });

  it("keeps a hand-set Codex env header when switching Authorization away from a bearer setting", async () => {
    const server = makeServer({
      name: "remote",
      source: "agentfile",
      url: "https://example.com/mcp",
      headers: { Authorization: "${AUTH_FIXTURE}" },
    });
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [server],
      catalogVersion: "0.1.0",
    };
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] = [
      "[mcp_servers.remote]",
      'url = "https://example.com/mcp"',
      'bearer_token_env_var = "OLD_FIXTURE"',
      "[mcp_servers.remote.env_http_headers]",
      'Authorization = "AUTH_FIXTURE"',
      'X-Team = "TEAM_FIXTURE"',
    ].join("\n");
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });
    const written = entryRecord(adapter.readEntries(path, "mcp_servers").remote);
    const manifest: Manifest = { hashes: {}, mcpEntryOwners: { "codex/remote": written } };

    await syncMcpServers({ quiet: true }, { ...createTestContext(state), manifest });

    expect(adapter.readEntries(path, "mcp_servers").remote).toEqual({
      url: server.url,
      env_http_headers: { Authorization: "AUTH_FIXTURE", "X-Team": "TEAM_FIXTURE" },
    });
  });

  it("removes deployed Codex headers from the same table as a hand-set header", async () => {
    const authorization = { Authorization: "Bearer ${AUTH_FIXTURE}" };
    const server = makeServer({
      name: "remote",
      source: "agentfile",
      url: "https://example.com/mcp",
      headers: { ...authorization, "X-Api-Key": "${API_KEY_FIXTURE}", "X-Client": "client-fixture" },
    });
    const state: AgentBrewState = {
      agents: [makeMcpAgentDef("codex")],
      sources: [],
      mcpServers: [server],
      catalogVersion: "0.1.0",
    };
    const path = expandHome("~/.codex/config.toml");
    configFiles[path] = [
      "[mcp_servers.remote]",
      'url = "https://example.com/mcp"',
      "[mcp_servers.remote.env_http_headers]",
      'X-Team = "TEAM_FIXTURE"',
    ].join("\n");
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    const ctx = { ...createTestContext(state), manifest: wroteEarlier(path, "remote") };
    const warn = vi.fn();
    ctx.logger.warn = warn;
    const adapter = adapters.getAdapter({ name: "codex", mcpFormat: "toml" });

    await syncMcpServers({ quiet: true }, ctx);
    expect(adapter.readEntries(path, "mcp_servers").remote).toEqual({
      url: server.url,
      bearer_token_env_var: "AUTH_FIXTURE",
      env_http_headers: { "X-Team": "TEAM_FIXTURE", "X-Api-Key": "API_KEY_FIXTURE" },
      http_headers: { "X-Client": "client-fixture" },
    });
    ctx.state.update((current) => {
      current.mcpServers = [{ ...server, headers: authorization }];
    });
    warn.mockClear();

    await syncMcpServers({ quiet: true }, ctx);

    expect(adapter.readEntries(path, "mcp_servers").remote).toEqual({
      url: server.url,
      bearer_token_env_var: "AUTH_FIXTURE",
      env_http_headers: { "X-Team": "TEAM_FIXTURE" },
    });
    expect(warn.mock.calls.flat().filter((line) => line.includes("unknown ownership"))).toEqual([
      'Codex MCP "remote" kept headers with unknown ownership in env_http_headers.X-Team.',
    ]);
  });

  it("syncs to non-claude agents via JSON", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro")],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();
    expect(mockWriteFileSync).toHaveBeenCalled();
  });
});

// US12: `sync --no-prune` only adds and updates. These two paths sit outside the
// per-client diff, so each needs its own fixture through `syncMcpServers`.
describe("syncMcpServers no-prune: removal paths outside the per-client diff", () => {
  const isClientConfig = (suffix: string) => (path: unknown) => String(path).endsWith(suffix);

  afterEach(() => {
    mockReadMcpmServer.mockReturnValue(undefined);
    mockMcpServerConfigEquals.mockImplementation((left, right) => JSON.stringify(left) === JSON.stringify(right));
    mockDelegateMcpNew.mockReturnValue({ ok: false } as never);
    mockDelegateMcpClientEdit.mockReturnValue({ ok: false, carveOuts: [], perClient: [] } as never);
  });

  /** Run one sync against an in-memory client config; returns the config after the run. */
  async function syncWithClientConfig(
    suffix: string,
    config: Record<string, unknown>,
    options: { prune: boolean },
    manifest: Manifest,
  ): Promise<Record<string, unknown>> {
    let current = config;
    const matches = isClientConfig(suffix);
    await mockExistsSync.withImplementation(matches, () =>
      mockReadFileSync.withImplementation(
        (path) => (matches(path) ? JSON.stringify(current) : "{}"),
        () =>
          mockWriteFileSync.withImplementation(
            (path, data) => {
              if (matches(path)) current = JSON.parse(String(data));
            },
            () => syncMcpServers({ quiet: true, ...options }, { manifest }),
          ),
      ),
    );
    return current;
  }

  it.each([
    false,
    true,
  ])("stdio-only remote prune keeps the managed entry unless prune is on (prune=%s)", async (prune) => {
    const figma = { type: "http", url: "https://mcp.figma.com/mcp" };
    const stdio = { command: "npx", args: ["-y", "@test/mcp"] };
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("claude-desktop")],
      sources: [],
      mcpServers: [makeServer({ name: "test-server" })],
      catalogVersion: "0.1.0",
    });

    const after = await syncWithClientConfig(
      "/claude_desktop_config.json",
      { mcpServers: { figma, "test-server": stdio } },
      { prune },
      {
        hashes: {},
        managedMcpServers: ["figma"],
        mcpEntryOwners: { "claude-desktop/figma": entryRecord(figma) },
      },
    );

    const servers = after.mcpServers as Record<string, unknown>;
    expect(servers.figma).toEqual(prune ? undefined : figma);
    expect(servers["test-server"]).toBeDefined();
  });

  it.each([false, true])("bridge reconcile keeps a stale bare entry unless prune is on (prune=%s)", async (prune) => {
    const stale = { command: "npx", args: ["-y", "@test/mcp@0.5.0"] };
    const server = makeServer({ name: "test-server" });
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("claude-code")],
      sources: [],
      mcpServers: [server],
      catalogVersion: "0.1.0",
    });
    mockReadMcpmServer.mockReturnValue(server);
    mockMcpServerConfigEquals.mockReturnValue(true);
    mockDelegateMcpNew.mockReturnValue({ ok: true } as never);
    mockDelegateMcpClientEdit.mockReturnValue({
      ok: true,
      carveOuts: [],
      perClient: [{ client: "claude-code" }],
    } as never);

    const after = await syncWithClientConfig(
      "/.claude.json",
      { mcpServers: { "test-server": stale } },
      { prune },
      { hashes: {}, mcpEntryOwners: { "claude-code/test-server": entryRecord(stale) } },
    );

    const servers = after.mcpServers as Record<string, unknown>;
    // Off: the entry stays and the client still reaches the server, so no bridge edit is needed.
    // On: the stale entry goes and the bridge wires the server in its place.
    expect(servers["test-server"]).toEqual(prune ? undefined : stale);
    if (prune) {
      expect(mockDelegateMcpClientEdit).toHaveBeenCalledWith(expect.objectContaining({ serverName: "test-server" }));
    }
  });

  it("pins an owner-edited Claude Code launch in place when mcpm and pruning are enabled", async () => {
    const args = ["exec", "--", "@playwright/mcp@latest", "--isolated"];
    const server = makeServer({ name: "playwright", command: "npm", args, source: "agentfile" });
    const ownerEntry = { command: "npm", args, type: "stdio", env: { PLAYWRIGHT_BROWSERS_PATH: "fixture-browsers" } };
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("claude-code")],
      sources: [],
      mcpServers: [server],
      catalogVersion: "0.1.0",
    });
    mockReadMcpmServer.mockReturnValue(server);
    mockMcpServerConfigEquals.mockReturnValue(true);
    const loadCatalog = vi.spyOn(catalog, "loadCatalog").mockReturnValue({
      skills: [],
      rules: [],
      mcp_servers: [
        {
          name: "playwright",
          description: "Fixture",
          category: "browser",
          recommended: false,
          command: "npx",
          args: ["-y", "@playwright/mcp@0.0.87", "--isolated"],
        },
      ],
    });
    try {
      const after = await syncWithClientConfig(
        "/.claude.json",
        { mcpServers: { playwright: ownerEntry } },
        { prune: true },
        { hashes: {} },
      );
      expect(after.mcpServers).toEqual({
        playwright: { ...ownerEntry, args: ["exec", "--", "@playwright/mcp@0.0.87", "--isolated"] },
      });
      expect(mockDelegateMcpNew).not.toHaveBeenCalled();
      expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
    } finally {
      loadCatalog.mockRestore();
    }
  });
});

describe("syncMcpServers post-sync ownership", () => {
  it.each([false, true])("keeps user MCP entries with prune=%s", async (prune) => {
    const missingScript = "/missing/project/dist/index.js";
    const userEntries = {
      "ask-human": { command: "node", args: ["ask.js"] },
      mydev: { command: "node", args: [missingScript] },
    };
    const project = "/fixture/project";
    const retired = { command: "/missing/retired-mcp" };
    const staleJira = { command: "node", args: ["jira.js"] };
    let config = {
      mcpServers: { ...userEntries, "jira-mcp": staleJira },
      projects: { [project]: { mcpServers: { retired, mydev: userEntries.mydev } } },
    };
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [makeServer({ name: "composio" })],
      catalogVersion: "0.1.0",
    });
    const isClaudeConfig = (path: unknown) => String(path).endsWith("/.claude.json");
    const manifest: Manifest = {
      hashes: {},
      managedMcpServers: ["retired", "jira-mcp"],
      mcpEntryOwners: { "claude-code/jira-mcp": entryRecord(staleJira) },
    };

    await mockExistsSync.withImplementation(isClaudeConfig, () =>
      mockReadFileSync.withImplementation(
        (path) => (isClaudeConfig(path) ? JSON.stringify(config) : "{}"),
        () =>
          mockWriteFileSync.withImplementation(
            (path, data) => {
              if (isClaudeConfig(path)) config = JSON.parse(String(data));
            },
            () => syncMcpServers({ prune }, { manifest }),
          ),
      ),
    );

    expect.soft(config.mcpServers).toEqual(prune ? userEntries : { ...userEntries, "jira-mcp": staleJira });
    // agentbrew writes no project entry, so it removes none.
    expect.soft(config.projects[project].mcpServers).toEqual({ retired, mydev: userEntries.mydev });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(missingScript));
  });
});

describe("syncMcpServers permission ownership", () => {
  it("uses manifest history when Claude has a project-scoped server", async () => {
    const grants = ["mcp__claude_ai_Gmail__*", "mcp__plugin_foo_bar__*", "mcp__projsrv__*"];
    let settings = JSON.stringify({ permissions: { allow: [...grants, "mcp__retired__*"] } });
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("claude-code")],
      sources: [],
      mcpServers: [makeServer({ name: "gh" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((path) => {
      if (String(path).endsWith("/.claude/settings.json")) return settings;
      if (String(path).endsWith("/.claude.json")) {
        return JSON.stringify({ projects: { "/p": { mcpServers: { projsrv: { command: "example" } } } } });
      }
      return "{}";
    });
    mockWriteFileSync.mockImplementation((path, data) => {
      if (String(path).endsWith("/.claude/settings.json")) settings = String(data);
    });
    const ctx = { manifest: { hashes: {}, managedMcpServers: ["retired"] } };
    for (let pass = 0; pass < 2; pass++) {
      await syncMcpServers(undefined, ctx);
      expect(JSON.parse(settings).permissions.allow).toEqual([...grants, "mcp__gh__*"]);
    }
  });
});

describe("syncMcpServers with claudePermissions: keep", () => {
  it("adds no mcp__<server>__* allow rules to Claude Code settings", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("claude-code")],
      sources: [],
      mcpServers: [makeServer({ name: "context7" })],
      catalogVersion: "0.1.0",
      claudePermissions: "keep",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((path) =>
      String(path).endsWith("/.claude/settings.json") ? JSON.stringify({ permissions: { allow: ["Read(**)"] } }) : "{}",
    );

    await syncMcpServers(undefined, { manifest: { hashes: {} } });

    const settingsWrites = mockWriteFileSync.mock.calls.filter(([path]) =>
      String(path).endsWith("/.claude/settings.json"),
    );
    for (const [, content] of settingsWrites) {
      expect(String(content)).not.toContain("mcp__context7__*");
    }
  });
});

describe("syncMcpServers with an unparsable Claude Code settings file", () => {
  it("leaves the file unchanged and fails once, naming it", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("claude-code")],
      sources: [],
      mcpServers: [makeServer({ name: "context7" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((path) =>
      String(path).endsWith("/.claude/settings.json") ? '{"env":{"A":"1"},"model":"opus",}' : "{}",
    );

    await expect(syncMcpServers({ quiet: true }, { manifest: { hashes: {} } })).rejects.toThrow(
      /\/\.claude\/settings\.json: not valid JSON/u,
    );

    const settingsWrites = mockWriteFileSync.mock.calls.filter(([path]) =>
      String(path).endsWith("/.claude/settings.json"),
    );
    expect(settingsWrites).toEqual([]);
  });
});

describe("addMcpServer", () => {
  it("returns early when not initialized", async () => {
    mockLoadState.mockReturnValue(undefined);
    await addMcpServer("test", "npx", [], {});
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it("adds a new server to state", async () => {
    const state = {
      agents: [],
      sources: [],
      mcpServers: [] as McpServer[],
      catalogVersion: "0.1.0",
    };
    mockLoadState.mockReturnValue(state);
    await addMcpServer("new-server", "npx", ["-y", "@test/mcp"], {});
    expect(mockSaveState).toHaveBeenCalled();
    const saved = mockSaveState.mock.calls[0][0];
    expect(saved.mcpServers).toHaveLength(1);
    expect((saved.mcpServers ?? [])[0].name).toBe("new-server");
  });

  it("updates existing server", async () => {
    const state = {
      agents: [],
      sources: [],
      mcpServers: [makeServer({ name: "existing" })],
      catalogVersion: "0.1.0",
    };
    mockLoadState.mockReturnValue(state);
    await addMcpServer("existing", "node", ["server.js"], {});
    expect(mockSaveState).toHaveBeenCalled();
    const saved = mockSaveState.mock.calls[0][0];
    expect(saved.mcpServers).toHaveLength(1);
    expect((saved.mcpServers ?? [])[0].command).toBe("node");
  });

  it("adds a URL-based server with headers", async () => {
    const state = {
      agents: [],
      sources: [],
      mcpServers: [] as McpServer[],
      catalogVersion: "0.1.0",
    };
    mockLoadState.mockReturnValue(state);
    await addMcpServer(
      "remote",
      "",
      [],
      {},
      {
        url: "https://api.example.com/mcp",
        headers: { Authorization: "Bearer ${TOKEN}" },
      },
    );
    expect(mockSaveState).toHaveBeenCalled();
    const saved = mockSaveState.mock.calls[0][0];
    expect(saved.mcpServers).toHaveLength(1);
    expect((saved.mcpServers ?? [])[0].url).toBe("https://api.example.com/mcp");
    expect((saved.mcpServers ?? [])[0].headers).toEqual({ Authorization: "Bearer ${TOKEN}" });
  });
});

describe("removeMcpServer", () => {
  it("returns early when not initialized", async () => {
    mockLoadState.mockReturnValue(undefined);
    await removeMcpServer("test");
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it("warns when server not found", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    await removeMcpServer("nonexistent");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("not found"));
  });

  it("removes server from state and agent configs", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer({ name: "remove-me" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('{"mcpServers":{"remove-me":{"command":"npx"}}}');

    await removeMcpServer("remove-me");
    expect(mockSaveState).toHaveBeenCalled();
    const saved = mockSaveState.mock.calls[0][0];
    expect(saved.mcpServers).toHaveLength(0);
  });

  it("records the removed server so recommended installs skip it", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [makeServer({ name: "remove-me" })],
      declinedMcpServers: ["older"],
      catalogVersion: "0.1.0",
    });

    await removeMcpServer("remove-me");
    const saved = mockSaveState.mock.calls[0][0];
    expect(saved.declinedMcpServers).toEqual(["older", "remove-me"]);
  });
});

describe("addMcpServer — declined servers", () => {
  it("clears the declined record when the user adds the server back", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      declinedMcpServers: ["back-again", "other"],
      catalogVersion: "0.1.0",
    });

    await addMcpServer("back-again", "npx", ["-y", "back-again"], {});
    const saved = mockSaveState.mock.calls.at(-1)?.[0];
    expect(saved?.declinedMcpServers).toEqual(["other"]);
  });
});

// Slice 4a of `delegate-mcp-to-mcpm`: claude-code is in MCP_INTERSECTION_AGENTS
// intersection that's now mcpm-managed. Native sync filters it out
// (see `getMcpTargetAgents`); native remove also skips it because it
// uses the same agent list. The pre-slice-4a tests asserting `claude
// mcp add-json` / `claude mcp remove` CLI calls during sync/remove no
// longer apply — those code paths (`syncToClaudeCode`, the claude-code
// branch in `syncSingleAgent`, the claude CLI bridge in
// `ClaudeAdapter.syncViaCli`) become unreachable from the public API
// and are scheduled for physical deletion in slice 4b.
describe("syncMcpServers — claude-code intersection skip (slice 4a)", () => {
  it("does not invoke claude CLI when claude-code is the only detected agent", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    // No spawnSync calls — claude-code is filtered out of native sync.
    // Pre-slice-4a, this would have invoked `claude mcp add-json`.
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it("does not write ~/.claude.json when claude-code is the only detected agent", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    mockWriteFileSync.mockClear();

    await syncMcpServers();

    const writtenPaths = mockWriteFileSync.mock.calls.map((c) => String(c[0]));
    expect(writtenPaths.some((p) => p.includes(".claude.json"))).toBe(false);
  });

  it("logs a one-line dim note that claude-code is mcpm-managed during sync", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("claude-code");
    expect(calls).toContain("mcpm-managed");
  });
});

// A fresh machine has no mcpm. Intersection clients must then get native
// writes, or they end up with no agentbrew MCP servers at all.
describe("syncMcpServers — native fallback when mcpm is not installed", () => {
  const claudeOnly = (servers: McpServer[]): AgentBrewState => ({
    agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
    sources: [],
    mcpServers: servers,
    catalogVersion: "0.1.0",
  });

  beforeEach(() => {
    mockIsMcpmAvailable.mockReturnValue(false);
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
  });

  it("writes state servers into ~/.claude.json", async () => {
    mockLoadState.mockReturnValue(claudeOnly([makeServer({ name: "fresh-srv" })]));

    await syncMcpServers();

    const claudeWrites = mockWriteFileSync.mock.calls.filter((c) => String(c[0]).includes(".claude.json"));
    expect(claudeWrites.length).toBeGreaterThan(0);
    const written = JSON.parse(String(claudeWrites.at(-1)?.[1]));
    expect(Object.keys(written.mcpServers)).toContain("fresh-srv");
  });

  it("does not call mcpm and says the config is written directly", async () => {
    mockLoadState.mockReturnValue(claudeOnly([makeServer()]));

    await syncMcpServers();

    expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("mcpm not found");
    expect(calls).not.toContain("mcpm-managed");
  });

  it("does not write a variable a client cannot fill, and keeps that client's entry on prune", async () => {
    const own = { command: "npx", args: ["typed-fixture"] };
    const desktopPath = (path: unknown) => String(path).includes("claude_desktop_config");
    mockReadFileSync.mockImplementation(
      (path) => configFiles[String(path)] ?? JSON.stringify({ mcpServers: desktopPath(path) ? { needs: own } : {} }),
    );
    const state = claudeOnly([makeServer({ name: "needs", args: ["--dir", "${FIXTURE_DIR}"] })]);
    state.agents.push(makeMcpAgentDef("claude-desktop"));
    mockLoadState.mockReturnValue(state);

    await syncMcpServers({ prune: true });

    const desktop = mockWriteFileSync.mock.calls.filter((call) => desktopPath(call[0]));
    for (const call of desktop) expect(JSON.parse(String(call[1])).mcpServers.needs).toEqual(own);
    expect(mockWriteFileSync.mock.calls.some((call) => String(call[0]).includes(".claude.json"))).toBe(true);
  });

  it.each([
    ["claude-desktop", "http://127.0.0.1:8098/mcp", false],
    ["claude-desktop", "https://example.com/mcp", true],
    ["goose", undefined, false],
  ] as const)("names docs when %s has no compatible writer for %s", async (agent, url, mcpm) => {
    mockIsMcpmAvailable.mockReturnValue(mcpm);
    const state = claudeOnly([makeServer({ name: "docs", command: url ? "" : "docs-mcp", args: [], url })]);
    state.agents = [makeMcpAgentDef(agent)];
    const ctx = { ...createTestContext(state), manifest: { hashes: {} } satisfies Manifest };
    const warn = vi.spyOn(ctx.logger, "warn");
    const log = vi.spyOn(ctx.logger, "log");

    await syncMcpServers({ verbose: true, prune: false }, ctx);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Skipping 1 MCP server in ${agent} (docs)`));
    expect(mockWriteFileSync.mock.calls.some(([, data]) => String(data).includes('"docs"'))).toBe(false);
    if (agent === "goose") {
      expect(log.mock.calls.flat().join(" ")).not.toContain("directly for goose");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("mcpm"));
    }
  });

  it.each([false, true])("explains Goose variable limits once with mcpm available: %s", async (mcpm) => {
    mockIsMcpmAvailable.mockReturnValue(mcpm);
    const state = claudeOnly([makeServer({ name: "docs", env: { TOKEN: "${TOKEN}" } })]);
    state.agents = [makeMcpAgentDef("goose")];
    const ctx = createTestContext(state);
    const warn = vi.spyOn(ctx.logger, "warn");

    await syncMcpServers({}, ctx);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/goose .*docs.*cannot fill .*variable references/));
    expect(warn.mock.calls[0][0]).not.toMatch(/mcpm|TOKEN/);
  });

  it("groups skipped Goose servers into one warning", async () => {
    const state = claudeOnly([makeServer({ name: "docs" }), makeServer({ name: "tasks" })]);
    state.agents = [makeMcpAgentDef("goose")];
    const ctx = createTestContext(state);
    const warn = vi.spyOn(ctx.logger, "warn");

    await syncMcpServers({}, ctx);

    expect(warn.mock.calls).toEqual([["  Skipping 2 MCP servers in goose (docs, tasks): mcpm is required."]]);
  });

  it("still skips read-only yaml intersection clients (goose)", () => {
    const agents = [makeMcpAgentDef("goose"), makeMcpAgentDef("codex")];
    const names = getMcpTargetAgents(agents, { mcpmAvailable: false }).map((a) => a.name);
    expect(names).toContain("codex");
    expect(names).not.toContain("goose");
  });

  function removalFixture() {
    const entry = { command: "node", args: ["server.js"] };
    const state = claudeOnly([makeServer({ name: "testsrv", ...entry })]);
    state.agents.push(makeMcpAgentDef("codex"));
    const targets = getMcpTargetAgents(state.agents, { mcpmAvailable: false });
    const claude = targets.find((agent) => agent.name === "claude-code")!;
    const json = expandHome(claude.mcpConfig!);
    const settings = expandHome(claude.mcpPermissionsConfig!.file);
    const toml = expandHome(targets.find((agent) => agent.name === "codex")!.mcpConfig!);
    configFiles[json] = JSON.stringify({ mcpServers: { testsrv: entry } });
    configFiles[toml] = '[mcp_servers.testsrv]\ncommand = "node"\nargs = ["server.js"]\n';
    const manifest = wroteEarlier(toml, "testsrv");
    manifest.managedMcpServers = ["testsrv"];
    manifest.mcpEntryOwners!["claude-code/testsrv"] = entryRecord(entry);
    return { json, settings, toml, ctx: { ...createTestContext(state), manifest } };
  }

  it.each(["direct", "https", "legacy direct", "legacy https"])("keeps edits to a %s entry", async (kind) => {
    const route = kind.endsWith("direct") ? "direct" : "https";
    const { ctx, json } = removalFixture();
    const server = ctx.stateManager.current!.mcpServers![0];
    const url = "https://example.com/mcp";
    if (route === "direct") server.env = { MODE: "${MODE}" };
    else server.url = url;
    const original = adapters.getAdapter({ name: "claude-code", mcpFormat: "json" }).toEntry(server, "claude-code");
    const change = route === "direct" ? { env: { MODE: "custom" } } : { headers: { "X-Mode": "custom" } };
    if (kind.startsWith("legacy")) delete ctx.manifest.mcpEntryOwners!["claude-code/testsrv"];
    else ctx.manifest.mcpEntryOwners!["claude-code/testsrv"] = entryRecord(original);
    const edited = JSON.stringify({ mcpServers: { testsrv: { ...original, ...change } } });
    configFiles[json] = edited;
    mockIsMcpmAvailable.mockReturnValue(true);
    const warn = vi.spyOn(ctx.logger, "warn");
    previewMcpRemoval("testsrv", ctx);
    await removeMcpServer("testsrv", ctx);
    expect(configFiles[json]).toBe(edited);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("claude-code — would keep"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("claude-code — kept"));
  });

  it("removes an exact legacy launch without a saved hash", async () => {
    const { ctx, json } = removalFixture();
    ctx.manifest.mcpEntryOwners = {};
    await removeMcpServer("testsrv", ctx);
    expect(JSON.parse(configFiles[json]).mcpServers).not.toHaveProperty("testsrv");
  });

  it("protects a customized mcpm wrapper from preview and uninstall", async () => {
    const { ctx, json, settings } = removalFixture();
    const wrapper = { command: "mcpm", args: ["run", "testsrv"], env: { MODE: "custom" } };
    configFiles[json] = JSON.stringify({ mcpServers: { mcpm_testsrv: wrapper } });
    configFiles[settings] = JSON.stringify({ permissions: { allow: ["mcp__mcpm_testsrv__*"] } });
    mockIsMcpmAvailable.mockReturnValue(true);
    const log = vi.spyOn(ctx.logger, "log");
    const warn = vi.spyOn(ctx.logger, "warn");
    previewMcpRemoval("testsrv", ctx);
    await removeMcpServer("testsrv", ctx);
    expect(delegateMcpUninstall).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("mcpm would remove"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("mcpm_testsrv"));
    expect(JSON.parse(configFiles[json]).mcpServers.mcpm_testsrv).toEqual(wrapper);
    expect(JSON.parse(configFiles[settings]).permissions.allow).toEqual(["mcp__mcpm_testsrv__*"]);
  });

  it("revokes the deployed wrapper grant after mcpm removes the wrapper", async () => {
    const { ctx, json, settings } = removalFixture();
    const wrapper = { command: "mcpm", args: ["run", "testsrv"] };
    configFiles[json] = JSON.stringify({ mcpServers: { mcpm_testsrv: wrapper } });
    const allow = ["mcp__testsrv__*", "mcp__mcpm_testsrv__*", "mcp__mcpm_other__*"];
    configFiles[settings] = JSON.stringify({ permissions: { allow } });
    mockIsMcpmAvailable.mockReturnValue(true);
    vi.mocked(delegateMcpUninstall).mockImplementationOnce(() => {
      configFiles[json] = "{}";
      return { ok: true, carveOuts: [], perClient: [], globalUninstall: { ok: true } };
    });
    await removeMcpServer("testsrv", ctx);
    expect(JSON.parse(configFiles[settings]).permissions.allow).toEqual(["mcp__mcpm_other__*"]);
  });

  it.each(["json", "toml"] as const)("keeps a %s edit made after inspection but before deletion", async (format) => {
    const fixture = removalFixture();
    const path = fixture[format];
    const edited = configFiles[path].replace("server.js", "mine.js");
    const adapter = adapters.getAdapter({ name: format === "json" ? "claude-code" : "codex", mcpFormat: format });
    const remove = adapter.removeServer.bind(adapter);
    const spy = vi.spyOn(adapter, "removeServer").mockImplementationOnce((...args) => {
      configFiles[path] = edited;
      return remove(...args);
    });
    try {
      await removeMcpServer("testsrv", fixture.ctx);
      expect(spy).toHaveBeenCalled();
      expect(configFiles[path]).toBe(edited);
    } finally {
      spy.mockRestore();
    }
  });

  it("revokes only the removed server's wildcard grant", async () => {
    const { ctx, settings, json } = removalFixture();
    const keep = ["Read", "mcp__other__*", "mcp__testsrv__list"];
    configFiles[settings] = JSON.stringify({ permissions: { allow: [...keep, "mcp__testsrv__*"] } });
    await removeMcpServer("testsrv", ctx);
    expect(JSON.parse(configFiles[json]).mcpServers).not.toHaveProperty("testsrv");
    expect(JSON.parse(configFiles[settings]).permissions.allow).toEqual(keep);
  });

  it.each(["keep", "untracked"])("leaves permission settings alone for %s grants", async (kind) => {
    const { ctx, settings } = removalFixture();
    if (kind === "keep") ctx.stateManager.current!.claudePermissions = "keep";
    else ctx.manifest.managedMcpServers = [];
    const before = JSON.stringify({ permissions: { allow: ["mcp__testsrv__*"] } });
    configFiles[settings] = before;
    await removeMcpServer("testsrv", ctx);
    expect(configFiles[settings]).toBe(before);
  });

  it.each(["edited", "unrecorded"])("keeps and names an %s entry while removing the recorded copy", async (kind) => {
    const { ctx, json, toml, settings } = removalFixture();
    const grants = JSON.stringify({ permissions: { allow: ["mcp__testsrv__*"] } });
    configFiles[settings] = grants;
    if (kind === "edited") configFiles[json] = configFiles[json].replace("server.js", "mine.js");
    else {
      delete ctx.manifest.mcpEntryOwners!["claude-code/testsrv"];
      configFiles[json] = configFiles[json].replace('"command"', '"timeout":9,"command"');
    }
    const before = configFiles[json];
    const warn = vi.spyOn(ctx.logger, "warn");
    await removeMcpServer("testsrv", ctx);
    expect(configFiles[toml]).not.toContain("testsrv");
    expect(configFiles[json]).toBe(before);
    expect(configFiles[settings]).toBe(grants);
    expect(ctx.manifest.mcpEntryOwners).not.toHaveProperty("codex/testsrv");
    expect(warn.mock.calls.filter(([line]) => /claude-code.*kept.*testsrv/.test(line))).toHaveLength(1);
  });

  it("previews the same ownership decisions without changing state, files or records", () => {
    const { ctx, json } = removalFixture();
    configFiles[json] = configFiles[json].replace("server.js", "mine.js");
    const before = structuredClone(ctx.manifest);
    const warn = vi.spyOn(ctx.logger, "warn");
    const log = vi.spyOn(ctx.logger, "log");
    previewMcpRemoval("testsrv", ctx);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("claude-code — would keep 'testsrv'"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("codex — would remove 'testsrv'"));
    mockIsMcpmAvailable.mockReturnValue(true);
    previewMcpRemoval("testsrv", ctx);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/mcpm.*claude-code.*codex-cli/));
    expect(ctx.manifest).toEqual(before);
    expect(ctx.stateManager.current?.mcpServers).toHaveLength(1);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("warns and skips an unknown format while removing the other app's copy", async () => {
    const { ctx, json, toml } = removalFixture();
    const before = configFiles[json];
    const warn = vi.spyOn(ctx.logger, "warn");
    const lookup = adapters.getAdapter;
    const spy = vi
      .spyOn(adapters, "getAdapter")
      .mockImplementation((agent) => lookup(agent.name === "claude-code" ? { ...agent, mcpFormat: "unknown" } : agent));
    try {
      await removeMcpServer("testsrv", ctx);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/No MCP adapter.*claude-code/));
      expect(configFiles[json]).toBe(before);
      expect(configFiles[toml]).not.toContain("testsrv");
    } finally {
      spy.mockRestore();
    }
  });

  it("reports broken JSON on preview and removal, then allows a retry", async () => {
    const { ctx, json } = removalFixture();
    configFiles[json] = configFiles[json].slice(0, -1);
    expect.soft(() => previewMcpRemoval("testsrv", ctx)).toThrow(/not valid JSON.*line 1/);
    await expect(removeMcpServer("testsrv", ctx)).rejects.toThrow(/not valid JSON.*line 1/);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    configFiles[json] += "}";
    await removeMcpServer("testsrv", ctx);
    expect(JSON.parse(configFiles[json]).mcpServers).not.toHaveProperty("testsrv");
  });

  it("prunes a recorded server from Claude Code", async () => {
    mockLoadState.mockReturnValue(claudeOnly([makeServer({ name: "remove-me" })]));
    const entry = { command: "npx" };
    mockReadFileSync.mockImplementation((path) =>
      String(path).endsWith("manifest.json")
        ? JSON.stringify({ hashes: {}, mcpEntryOwners: { "claude-code/remove-me": entryRecord(entry) } })
        : JSON.stringify({ mcpServers: { "remove-me": entry } }),
    );

    await removeMcpServer("remove-me");

    const claudeWrites = mockWriteFileSync.mock.calls.filter((c) => String(c[0]).includes(".claude.json"));
    expect(claudeWrites.length).toBeGreaterThan(0);
    expect(JSON.parse(String(claudeWrites.at(-1)?.[1])).mcpServers).not.toHaveProperty("remove-me");
  });
});

describe("removeMcpServer — claude-code intersection skip (slice 4a)", () => {
  it("does not invoke claude CLI removal for claude-code (intersection skipped)", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "remove-me" })],
      catalogVersion: "0.1.0",
    });

    await removeMcpServer("remove-me");

    // Pre-slice-4a: would invoke `claude mcp remove remove-me`.
    // Post-slice-4a: claude-code is filtered, no CLI call.
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it("continues to next agent when removeMcpServer encounters a write error (carve-out path)", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer({ name: "srv" })],
      catalogVersion: "0.1.0",
    });
    // readFileSync returns valid JSON with the server, so removeServer tries to write
    mockExistsSync.mockReturnValue(true);
    const entry = { command: "x" };
    mockReadFileSync.mockImplementation((path) =>
      String(path).endsWith("manifest.json")
        ? JSON.stringify({ hashes: {}, mcpEntryOwners: { "kiro/srv": entryRecord(entry) } })
        : JSON.stringify({ mcpServers: { srv: entry } }),
    );
    mockWriteFileSync.mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });

    await removeMcpServer("srv");
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("permission denied");
  });
});

// State is authoritative for the mcpm intersection. Exact config comparison
// keeps no-op syncs cheap while repairing same-name transport/backend drift.
describe("syncMcpServers — bridgeStateMcpToMcpm", () => {
  beforeEach(() => {
    mockMcpServerConfigEquals.mockReturnValue(true);
    mockDelegateMcpNew.mockReturnValue({ ok: true, stdout: "" });
    mockReadMcpmServer.mockReturnValue(makeServer({ name: "any-server" }));
    mockDelegateMcpClientEdit.mockReturnValue({
      ok: true,
      carveOuts: [],
      perClient: [{ client: "claude-code", ok: true }],
    });
    // claude-code now syncs MCP permissions to ~/.claude/settings.json after bridge.
    mockExistsSync.mockReturnValue(true);
    mockWriteFileSync.mockImplementation(() => {});
    mockReadFileSync.mockImplementation((path) => {
      const p = String(path);
      if (p.includes("settings.json")) {
        return JSON.stringify({ permissions: { allow: ["Read(**)"] } });
      }
      if (p.includes(".claude.json")) {
        return JSON.stringify({ mcpServers: { mcpm_time: { command: "mcpm" }, mcpm_fetch: { command: "mcpm" } } });
      }
      return "{}";
    });
  });

  it("re-wires a server that an intersection client cannot reach even when mcpm matches", async () => {
    mockMcpServerConfigEquals.mockReturnValue(true);
    mockReadFileSync.mockImplementation((path) => {
      const p = String(path);
      if (p.includes(".claude.json")) return JSON.stringify({ mcpServers: { mcpm_time: { command: "mcpm" } } });
      return "{}";
    });
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" }), makeServer({ name: "fetch" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    expect(mockDelegateMcpNew).toHaveBeenCalledTimes(1);
    expect(mockDelegateMcpNew).toHaveBeenCalledWith(expect.objectContaining({ serverName: "fetch" }));
    expect(mockDelegateMcpClientEdit).toHaveBeenCalledTimes(1);
  });

  it("records a failed bridge step with the clients, and clears it when it succeeds", async () => {
    mockMcpServerConfigEquals.mockReturnValue(false);
    mockDelegateMcpNew.mockReturnValue({ ok: false, stdout: "" });
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" })],
      catalogVersion: "0.1.0",
    });
    const manifest: Manifest = { hashes: {} };

    await syncMcpServers(undefined, { manifest });

    expect(manifest.mcpmBridgeFailed).toEqual([{ server: "time", clients: ["claude-code"] }]);

    mockMcpServerConfigEquals.mockReturnValue(true);
    mockDelegateMcpNew.mockReturnValue({ ok: true, stdout: "" });
    delete manifest.mcpmBridgeFingerprint;
    mockReadFileSync.mockReturnValue("{}");

    await syncMcpServers(undefined, { manifest });

    expect(manifest.mcpmBridgeFailed).toBeUndefined();
  });

  it("records only the client that failed when another one accepted the server", async () => {
    mockReadFileSync.mockReturnValue("{}");
    mockDelegateMcpClientEdit.mockReturnValue({
      ok: false,
      carveOuts: [],
      perClient: [
        { client: "claude-code", ok: true },
        { client: "gemini-cli", ok: false },
      ],
    } as never);
    mockLoadState.mockReturnValue({
      agents: [
        { name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" },
        { name: "gemini-cli", detected: true, skillsDir: "x", mcpConfig: "~/.gemini/settings.json" },
      ],
      sources: [],
      mcpServers: [makeServer({ name: "time" })],
      catalogVersion: "0.1.0",
    });
    const manifest: Manifest = { hashes: {} };

    await syncMcpServers(undefined, { manifest });

    expect(manifest.mcpmBridgeFailed).toEqual([{ server: "time", clients: ["gemini-cli"] }]);
  });

  it("drops an old failure record once every client reaches the server", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" })],
      catalogVersion: "0.1.0",
    });
    const manifest: Manifest = { hashes: {}, mcpmBridgeFailed: [{ server: "time", clients: ["claude-code"] }] };

    await syncMcpServers(undefined, { manifest });

    expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
    expect(manifest.mcpmBridgeFailed).toBeUndefined();
  });

  it("registers exact state definitions and edits clients when claude-code is detected", async () => {
    mockMcpServerConfigEquals.mockReturnValueOnce(false).mockReturnValueOnce(false);
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" }), makeServer({ name: "fetch" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    expect(mockDelegateMcpNew).toHaveBeenCalledTimes(2);
    expect(mockDelegateMcpNew).toHaveBeenCalledWith(expect.objectContaining({ serverName: "time", command: "npx" }));
    expect(mockDelegateMcpNew).toHaveBeenCalledWith(expect.objectContaining({ serverName: "fetch", command: "npx" }));
    expect(mockDelegateMcpClientEdit).toHaveBeenCalledTimes(2);
  });

  it("re-registers a same-name server when its mcpm definition differs", async () => {
    mockMcpServerConfigEquals.mockReturnValueOnce(true).mockReturnValueOnce(false);
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" }), makeServer({ name: "fetch" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    expect(mockDelegateMcpNew).toHaveBeenCalledTimes(1);
    expect(mockDelegateMcpNew).toHaveBeenCalledWith(expect.objectContaining({ serverName: "fetch" }));
  });

  it("skips the bridge when every state definition already matches mcpm", async () => {
    mockMcpServerConfigEquals.mockReturnValue(true);
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" }), makeServer({ name: "fetch" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    expect(mockDelegateMcpNew).not.toHaveBeenCalled();
    expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
  });

  it("does not call the bridge when no intersection agents are detected (carve-outs only)", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    expect(mockDelegateMcpNew).not.toHaveBeenCalled();
    expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
  });

  it("does not call the bridge when no agents are detected at all", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    expect(mockDelegateMcpNew).not.toHaveBeenCalled();
    expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
  });

  it("skips client editing when exact registration fails", async () => {
    mockMcpServerConfigEquals.mockReturnValueOnce(false);
    mockDelegateMcpNew.mockReturnValue({ ok: false, stderr: "registration failed" });
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    expect(mockDelegateMcpNew).toHaveBeenCalledTimes(1);
    expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
  });

  it("skips the bridge on the next sync when nothing it reads changed (#580)", async () => {
    mockMcpServerConfigEquals.mockReturnValue(false);
    const state = {
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" })],
      catalogVersion: "0.1.0",
    };
    mockLoadState.mockReturnValue(state);
    const manifest: Manifest = { hashes: {} };

    await syncMcpServers(undefined, { manifest });
    await syncMcpServers(undefined, { manifest });
    expect(mockDelegateMcpNew).toHaveBeenCalledTimes(1);

    mockLoadState.mockReturnValue({ ...state, mcpServers: [makeServer({ name: "time", args: ["changed"] })] });
    await syncMcpServers(undefined, { manifest });
    expect(mockDelegateMcpNew).toHaveBeenCalledTimes(2);
  });

  it("does not call the bridge on dry runs", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers({ dryRun: true });

    expect(mockReadMcpmServer).not.toHaveBeenCalled();
    expect(mockDelegateMcpNew).not.toHaveBeenCalled();
    expect(mockDelegateMcpClientEdit).not.toHaveBeenCalled();
  });

  it("logs a one-line dim summary listing the bridged server names", async () => {
    mockMcpServerConfigEquals.mockReturnValueOnce(false).mockReturnValueOnce(false);
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" }), makeServer({ name: "fetch" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("Reconciled 2 server(s)");
    expect(calls).toContain("time");
    expect(calls).toContain("fetch");
    expect(calls).toContain("claude-code");
  });

  it("translates rename pairs (codex → codex-cli) when reporting bridged clients", async () => {
    mockMcpServerConfigEquals.mockReturnValueOnce(false);
    mockDelegateMcpClientEdit.mockReturnValue({
      ok: true,
      carveOuts: [],
      perClient: [{ client: "codex-cli", ok: true }],
    });
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: true, skillsDir: "x", mcpConfig: "~/.codex/config.toml" }],
      sources: [],
      mcpServers: [makeServer({ name: "time" })],
      catalogVersion: "0.1.0",
    });

    await syncMcpServers();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    // The reported client list uses mcpm's canonical names (codex-cli, not codex).
    expect(calls).toContain("codex-cli");
  });
});

describe("syncMcpServers error resilience", () => {
  it("reports error and continues when adapter write fails", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    // readFileSync returns empty config so new server will be added
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    // write fails with permission error
    mockWriteFileSync.mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });

    await expect(syncMcpServers()).rejects.toThrow(/kiro: write failed: .*EACCES: permission denied/u);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("write failed");
    expect(calls).toContain("1 failed");
  });

  it("throws in quiet mode too, so auto-sync records the failure", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    mockWriteFileSync.mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });

    await expect(syncMcpServers({ quiet: true })).rejects.toThrow(/^kiro: write failed/u);
  });
});

describe("syncMcpPermissions", () => {
  beforeEach(() => {
    mockExistsSync.mockReturnValue(true);
    mockWriteFileSync.mockImplementation(() => {});
  });

  it("adds missing mcp__<name>__* permission for each server", () => {
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        mcpServers: {},
        permissions: { allow: ["Read(**)"], deny: [] },
      }),
    );

    const servers = [makeServer({ name: "slack-corp" }), makeServer({ name: "atlassian" })];
    const added = syncMcpPermissions("~/.example-agent/cli-config.json", servers);

    expect(added).toBe(2);
    const written = JSON.parse((mockWriteFileSync.mock.calls[0][1] as string).toString());
    expect(written.permissions.allow).toContain("mcp__slack-corp__*");
    expect(written.permissions.allow).toContain("mcp__atlassian__*");
    expect(written.permissions.allow).toContain("Read(**)");
  });

  it("skips permissions already present", () => {
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        mcpServers: {},
        permissions: { allow: ["Read(**)", "mcp__slack-corp__*"] },
      }),
    );

    const servers = [makeServer({ name: "slack-corp" }), makeServer({ name: "atlassian" })];
    const added = syncMcpPermissions("~/.example-agent/cli-config.json", servers);

    expect(added).toBe(1);
    const written = JSON.parse((mockWriteFileSync.mock.calls[0][1] as string).toString());
    expect(written.permissions.allow).toContain("mcp__atlassian__*");
    // should only appear once
    expect(written.permissions.allow.filter((p: string) => p === "mcp__slack-corp__*").length).toBe(1);
  });

  it("does not write when all permissions already present", () => {
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        mcpServers: {},
        permissions: { allow: ["mcp__slack-corp__*"] },
      }),
    );

    const servers = [makeServer({ name: "slack-corp" })];
    const added = syncMcpPermissions("~/.example-agent/cli-config.json", servers);

    expect(added).toBe(0);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("does not write on dry run even when permissions are missing", () => {
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        mcpServers: {},
        permissions: { allow: [] },
      }),
    );

    const servers = [makeServer({ name: "slack-corp" })];
    const added = syncMcpPermissions("~/.example-agent/cli-config.json", servers, { dryRun: true });

    expect(added).toBe(1);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("never rewrites a permissions file with a JSON syntax error", () => {
    mockReadFileSync.mockReturnValue('{"env":{"A":"1"},"permissions":{"deny":["Bash(rm:*)"]},}');

    expect(() => syncMcpPermissions("~/.example-agent/cli-config.json", [makeServer({ name: "minsky" })])).toThrow(
      /cli-config\.json: not valid JSON \(.* at line 1, column \d+\)/u,
    );
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("handles missing permissions block gracefully", () => {
    mockReadFileSync.mockReturnValue(JSON.stringify({ mcpServers: {} }));

    const servers = [makeServer({ name: "minsky" })];
    const added = syncMcpPermissions("~/.example-agent/cli-config.json", servers);

    expect(added).toBe(1);
    const written = JSON.parse((mockWriteFileSync.mock.calls[0][1] as string).toString());
    expect(written.permissions.allow).toContain("mcp__minsky__*");
  });

  it("grants permission to servers present in mcpServers but missing from state (mcpm- or user-added)", () => {
    // Regression guard for sync-idempotent-and-complete issue 4 (mcp-permissions subset):
    // mcpm install or a manual edit can add a server to the agent's mcpServers without
    // going through agentbrew state. checkMcpPermissionDrift flags the missing
    // mcp__<name>__* allow entry for those servers, so syncMcpPermissions must
    // also add them — otherwise drift detection reports persistent "missing
    // permission" items that fix() can never clear.
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        mcpServers: {
          "organization-developer-portal": { command: "/usr/local/bin/developer-portal-mcp" },
          "user-only": { command: "/usr/local/bin/user-only" },
        },
        permissions: { allow: ["Read(**)"], deny: [] },
      }),
    );

    // State only knows about a different server that's not in mcpServers yet.
    const servers = [makeServer({ name: "agentbrew-managed" })];
    const added = syncMcpPermissions("~/.example-agent/cli-config.json", servers);

    // 3 added: state's `agentbrew-managed` + mcpServers' `organization-developer-portal` + `user-only`.
    expect(added).toBe(3);
    const written = JSON.parse((mockWriteFileSync.mock.calls[0][1] as string).toString());
    expect(written.permissions.allow).toContain("mcp__agentbrew-managed__*");
    expect(written.permissions.allow).toContain("mcp__organization-developer-portal__*");
    expect(written.permissions.allow).toContain("mcp__user-only__*");
    expect(written.permissions.allow).toContain("Read(**)");
  });

  it("preserves permissions for servers in mcpServers when state is empty", () => {
    // A user could `agentbrew remove` every state server while mcpm still has
    // its own entries in the agent's mcpServers. The existing pruning logic must not
    // delete those permissions — they correspond to live servers.
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        mcpServers: {
          "mcpm-managed": { command: "/usr/local/bin/mcpm" },
        },
        permissions: { allow: ["mcp__mcpm-managed__*", "Read(**)"] },
      }),
    );

    const servers: ReturnType<typeof makeServer>[] = [];
    const added = syncMcpPermissions("~/.example-agent/cli-config.json", servers);

    expect(added).toBe(0); // already present, nothing to add
    // mockWriteFileSync also should NOT be called because nothing changed.
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("preserves foreign grants across two syncs and prunes only retired managed grants", () => {
    const keep = ["mcp__claude_ai_Gmail__*", "mcp__plugin_foo_bar__*", "mcp__projsrv__*", "Read(**)"];
    const settings = "~/.claude/settings.json";
    mockReadFileSync.mockReturnValue(JSON.stringify({ permissions: { allow: [...keep, "mcp__retired__*"] } }));
    const options = { managedNames: new Set(["retired"]) };

    syncMcpPermissions(settings, [], options);
    const written = String(mockWriteFileSync.mock.calls[0][1]);
    expect(JSON.parse(written).permissions.allow).toEqual(keep);
    mockReadFileSync.mockReturnValue(written);
    syncMcpPermissions(settings, [], options);
    expect(mockWriteFileSync).toHaveBeenCalledTimes(1);
  });

  it("preserves existing grants when ownership records are missing", () => {
    mockReadFileSync.mockReturnValue(JSON.stringify({ permissions: { allow: ["mcp__unknown__*"] } }));
    syncMcpPermissions("~/.claude/settings.json", []);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });
});

describe("syncClaudeCodePermissions", () => {
  beforeEach(() => {
    mockExistsSync.mockReturnValue(true);
    mockWriteFileSync.mockImplementation(() => {});
  });

  it("adds permissions for state servers and servers deployed in ~/.claude.json", () => {
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        permissions: { allow: ["Read(**)", "mcp__github__*"] },
      }),
    );

    const servers = [makeServer({ name: "context7" })];
    const added = syncMcpPermissions("~/.claude/settings.json", servers, {
      deployedServerNames: ["overlay-drive-mcp", "atlassian"],
    });

    expect(added).toBe(3);
    const written = JSON.parse((mockWriteFileSync.mock.calls[0][1] as string).toString());
    expect(written.permissions.allow).toContain("mcp__context7__*");
    expect(written.permissions.allow).toContain("mcp__overlay-drive-mcp__*");
    expect(written.permissions.allow).toContain("mcp__atlassian__*");
    expect(written.permissions.allow).toContain("mcp__github__*");
  });
});

describe("computeServerList — pass-through behavior", () => {
  it("preserves the user-state list verbatim, including a server tagged source: 'project'", () => {
    // After delete-legacy-project-format, project-scoped overrides flow into
    // state via applyAgentfile() — computeServerList just hands the list back.
    const merged = computeServerList({
      userServers: [
        makeServer({ name: "personal", command: "user", args: [], env: {}, source: "user" }),
        makeServer({ name: "from-agentfile", command: "proj", args: [], env: {}, source: "project" }),
      ],
    });
    expect(merged).toHaveLength(2);
    expect(merged.map((s) => s.source).sort()).toEqual(["project", "user"]);
  });
});

describe("computeDiffWithAdapter — idempotency and prune", () => {
  const json = new JsonAdapter();

  it("produces no actions when existing entries already match desired", () => {
    const desired = [makeServer()];
    const existing: Record<string, Record<string, unknown>> = {
      "test-server": { command: "npx", args: ["-y", "@test/mcp"] },
    };
    const diff = computeDiffWithAdapter("kiro", desired, existing, json);
    expect(diff.actions).toHaveLength(0);
    expect(diff.added).toBe(0);
    expect(diff.updated).toBe(0);
    expect(diff.pruned).toBe(0);
  });

  it("does not treat extra user env keys on existing entry as a mismatch", () => {
    const desired = [makeServer({ env: { TOKEN: "a" } })];
    const existing: Record<string, Record<string, unknown>> = {
      "test-server": {
        command: "npx",
        args: ["-y", "@test/mcp"],
        env: { TOKEN: "a", USER_EXTRA: "keep-me" },
      },
    };
    const diff = computeDiffWithAdapter("kiro", desired, existing, json);
    expect(diff.actions).toHaveLength(0);
  });

  it("prunes forcePruneNames even when still present in existing entries", () => {
    const json = new JsonAdapter();
    const desired = [makeServer({ name: "keep" })];
    const existing: Record<string, Record<string, unknown>> = {
      keep: { command: "npx", args: ["-y", "@test/mcp"] },
      stale: { command: "old", args: ["-y", "@gone"] },
    };
    const diff = computeDiffWithAdapter("kiro", desired, existing, json, {
      prune: true,
      forcePruneNames: new Set(["stale"]),
    });
    expect(diff.actions.some((a) => a.type === "prune" && a.serverName === "stale")).toBe(true);
  });

  it("does not force-prune when prune is false even if forcePruneNames is set", () => {
    const json = new JsonAdapter();
    const desired = [makeServer({ name: "keep" })];
    const existing: Record<string, Record<string, unknown>> = {
      keep: { command: "npx", args: ["-y", "@test/mcp"] },
      stale: { command: "old", args: ["-y", "@gone"] },
    };
    const diff = computeDiffWithAdapter("kiro", desired, existing, json, {
      prune: false,
      forcePruneNames: new Set(["stale"]),
    });
    expect(diff.actions.filter((a) => a.type === "prune")).toHaveLength(0);
  });

  it("prunes unmanaged names only when in managedNames set", () => {
    const desired: McpServer[] = [];
    const existing: Record<string, Record<string, unknown>> = {
      managed: { command: "x" },
      userAdded: { command: "y" },
    };
    const diff = computeDiffWithAdapter("kiro", desired, existing, json, {
      prune: true,
      managedNames: new Set(["managed"]),
    });
    const pruned = diff.actions.filter((a) => a.type === "prune").map((a) => a.serverName);
    expect(pruned).toContain("managed");
    expect(pruned).not.toContain("userAdded");
  });
});

describe("getMcpTargetAgents", () => {
  // Slice 4a of `delegate-mcp-to-mcpm`: MCP_INTERSECTION_AGENTS
  // `MCP_INTERSECTION_AGENTS` Set (claude-code, claude-desktop,
  // cline, gemini-cli, codex, goose, roo-code) is filtered out
  // — those clients are populated by `mcpm install` + `mcpm client edit`
  // during `agentbrew mcp install`, not by native sync (cli-removed-commands-allowlist:
  // pre-slice-5a wrapper, deleted in PR #851 — the test covers the native
  // sync skip behavior, not the wrapper invocation). These tests use the
  // carve-out agents (`kiro`, `overlay-desktop`, `copilot`,
  // `opencode`, `amp`) to exercise the native path.
  it("returns only detected agents that have MCP config in definitions", () => {
    const agents = [
      makeMcpAgentDef("kiro", { skillsDir: "x" }),
      { name: "not-in-definitions", detected: true, skillsDir: "x" },
    ];
    const targets = getMcpTargetAgents(agents as never);
    expect(targets.every((a) => a.mcpConfig)).toBe(true);
    expect(targets.some((a) => a.name === "kiro")).toBe(true);
    expect(targets.some((a) => a.name === "not-in-definitions")).toBe(false);
  });

  it("drops agents that are not detected", () => {
    const agents = [makeMcpAgentDef("kiro", { detected: false, skillsDir: "x" })];
    expect(getMcpTargetAgents(agents as never)).toHaveLength(0);
  });

  // Slice 4a regression guard: claude-desktop is in MCP_INTERSECTION_AGENTS
  // intersection so it MUST be filtered out of native sync targets.
  // Pre-slice-4a, this test asserted the opposite (claude-desktop
  // appeared in targets); post-slice-4a, it must be excluded.
  it("filters claude-desktop out of native sync (intersection agent — mcpm-managed)", () => {
    const agents = [
      { name: "claude-desktop", detected: true, skillsDir: "~/Library/Application Support/Claude/skills" },
    ];
    const targets = getMcpTargetAgents(agents as never);
    expect(targets.some((a) => a.name === "claude-desktop")).toBe(false);
  });

  it("returned agents are fresh objects, not references to input (no state contamination)", () => {
    const agents = [makeMcpAgentDef("kiro")];
    const targets = getMcpTargetAgents(agents as never);
    expect(targets).toHaveLength(1);
    // Verify these targets are fresh objects, not references to the input agents
    // (they shouldn't contaminate the source state.agents array)
    expect(targets[0]).not.toBe(agents[0]);
  });

  // Regression guard: `augment` is in AGENT_DEFINITIONS with no `mcpConfig`
  // (skills-only agent). It must be filtered out of MCP sync targets — if the
  // capability check flipped or was inverted, this test would catch it.
  // See TASKS.md `sync-unsupported-agent-coverage`.
  it("silently skips agents without mcpConfig (e.g. augment) while keeping supported ones", () => {
    const agents = [makeMcpAgentDef("kiro"), { name: "augment", detected: true, skillsDir: "~/.augment/skills" }];
    const targets = getMcpTargetAgents(agents as never);
    expect(targets.some((a) => a.name === "kiro")).toBe(true);
    expect(targets.some((a) => a.name === "augment")).toBe(false);
    // Every returned target must have a resolvable mcpConfig path
    expect(targets.every((a) => a.mcpConfig)).toBe(true);
  });

  // Slice 4a invariant: every agent in the intersection set is filtered
  // out, and every carve-out is included (when detected + has mcpConfig).
  it("slice 4a — filters MCP_INTERSECTION_AGENTS and keeps AGENTBREW_ONLY_MCP_AGENTS", () => {
    const intersectionAgents = [
      { name: "claude-code", detected: true, skillsDir: "~/.claude/skills" },
      { name: "claude-desktop", detected: true, skillsDir: "~/Library/Application Support/Claude/skills" },
      { name: "cline", detected: true, skillsDir: "~/.cline/skills" },
      { name: "gemini-cli", detected: true, skillsDir: "~/.gemini/skills" },
      { name: "codex", detected: true, skillsDir: "~/.codex/skills" },
      { name: "goose", detected: true, skillsDir: "~/.config/goose/skills" },
      { name: "roo-code", detected: true, skillsDir: "~/.roo/skills" },
    ];
    const carveOuts = [
      { name: "copilot", detected: true, skillsDir: "~/.copilot/skills" },
      { name: "opencode", detected: true, skillsDir: "~/.config/opencode/skills" },
      makeMcpAgentDef("kiro"),
      { name: "amp", detected: true, skillsDir: "~/.config/amp/skills" },
    ];
    const targets = getMcpTargetAgents([...intersectionAgents, ...carveOuts] as never);
    const targetNames = targets.map((t) => t.name);

    // Intersection: every one excluded.
    for (const a of intersectionAgents) {
      expect(targetNames).not.toContain(a.name);
    }
    // Carve-outs: every one included (note copilot has no mcpConfig in
    // current agents.yaml so it's correctly excluded by the mcpConfig
    // filter, not the intersection filter).
    expect(targetNames).toContain("opencode");
    expect(targetNames).toContain("kiro");
    expect(targetNames).toContain("amp");
  });
});

describe("syncMcpServers — partial failures across agents", () => {
  // Slice 4a: uses carve-out agents from AGENTBREW_ONLY_MCP_AGENTS (kiro + amp) — intersection agents
  // are skipped and would never reach the write path.
  it("continues when one agent write fails and still syncs another", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" }), makeMcpAgentDef("amp", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    // Track written content per file so readback validation works correctly
    const fileStore: Record<string, string> = {};
    mockReadFileSync.mockImplementation((pathArg) => {
      const p = typeof pathArg === "string" || Buffer.isBuffer(pathArg) ? String(pathArg) : "";
      return fileStore[p] ?? "{}";
    });
    mockWriteFileSync.mockImplementation((path: string | Buffer, data: string | Buffer) => {
      if (String(path).includes("amp/settings")) {
        throw new Error("EACCES: amp write failed");
      }
      fileStore[String(path)] = String(data);
    });

    // The failing agent does not stop the other one: the error is thrown after the fan-out.
    await expect(syncMcpServers()).rejects.toThrow(/amp: write failed: .*EACCES: amp write failed/u);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("write failed");
    expect(calls).toContain("1 failed");
    expect(calls).toContain("amp");
    expect(Object.keys(fileStore).some((path) => !path.includes("amp/settings"))).toBe(true);
  });
});

describe("syncMcpServers — idempotent second run", () => {
  it("applies no further adds when config already matches desired state", async () => {
    let stored = JSON.stringify({ mcpServers: {} });
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => stored);
    mockWriteFileSync.mockImplementation((writePath: string | Buffer, data: string | Buffer) => {
      if (String(writePath).includes("mcp.json")) {
        stored = typeof data === "string" ? data : data.toString();
      }
    });

    await syncMcpServers();
    await syncMcpServers({ verbose: true });

    const summary = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(summary).toContain("up to date");
  });
});

describe("syncWithAdapter — partial failures", () => {
  it("returns read failed when adapter.readEntries throws", () => {
    class ThrowOnRead extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        throw new Error("mock read failure");
      }
    }

    const result = syncWithAdapter(new ThrowOnRead(), "/tmp/agentbrew-mcp-sync-test.json", [makeServer()], "kiro");
    expect(result.error).toContain("read failed");
    expect(result.error).toContain("mock read failure");
  });

  it("returns write failed when adapter.writeEntries throws after a diff", () => {
    class ThrowOnWrite extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        return {};
      }
      override writeEntries(): void {
        throw new Error("mock write failure");
      }
    }

    const result = syncWithAdapter(new ThrowOnWrite(), "/tmp/agentbrew-mcp-sync-test.json", [makeServer()], "kiro");
    expect(result.error).toContain("write failed");
    expect(result.error).toContain("mock write failure");
  });

  it("does not call writeEntries when dryRun is true even when diff has actions", () => {
    class TrackWrite extends JsonAdapter {
      writeCalls = 0;
      override readEntries(): Record<string, Record<string, unknown>> {
        return {};
      }
      override writeEntries(): void {
        this.writeCalls++;
      }
    }
    const adapter = new TrackWrite();
    const result = syncWithAdapter(adapter, "/tmp/agentbrew-mcp-dryrun.json", [makeServer()], "kiro", {
      dryRun: true,
    });
    expect(result.added).toBe(1);
    expect(adapter.writeCalls).toBe(0);
  });
});

describe("syncWithAdapter — prune checks ownership", () => {
  it("keeps a stale name without an entry hash or a current definition", () => {
    class CapturePrune extends JsonAdapter {
      lastWritten: Record<string, Record<string, unknown>> | undefined;
      override readEntries(): Record<string, Record<string, unknown>> {
        return {
          stale: { command: "old", args: ["-y", "@gone"] },
        };
      }
      override writeEntries(_path: string, entries: Record<string, Record<string, unknown>>, _mcpKey: string): void {
        this.lastWritten = { ...entries };
      }
    }
    const adapter = new CapturePrune();
    const result = syncWithAdapter(adapter, "/tmp/agentbrew-mcp-prune-test.json", [], "kiro", {
      prune: true,
      managedNames: new Set(["stale"]),
    });
    expect(result.pruned).toBe(0);
    expect(adapter.lastWritten).toBeUndefined();
  });
});

describe("syncWithAdapter — post-write readback validation", () => {
  it("returns error when readback fails after a successful write", () => {
    let writeCount = 0;
    class CorruptAfterWrite extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        if (writeCount > 0) {
          throw new Error("corrupted JSON after write");
        }
        return {};
      }
      override writeEntries(): void {
        writeCount++;
      }
    }

    const result = syncWithAdapter(
      new CorruptAfterWrite(),
      "/tmp/agentbrew-readback-test.json",
      [makeServer()],
      "kiro",
    );
    expect(result.error).toContain("readback");
  });

  it("returns error when readback is missing expected server names", () => {
    class LoseServerOnWrite extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        return {};
      }
      override writeEntries(): void {
        // Write succeeds but...
      }
    }

    // The adapter always returns empty from readEntries (simulating data loss)
    const result = syncWithAdapter(
      new LoseServerOnWrite(),
      "/tmp/agentbrew-readback-missing.json",
      [makeServer({ name: "important-server" })],
      "kiro",
    );
    expect(result.error).toContain("readback");
    expect(result.error).toContain("important-server");
  });

  it("succeeds when readback contains all expected servers", () => {
    const stored: Record<string, Record<string, unknown>> = {};
    class GoodWrite extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        return { ...stored };
      }
      override writeEntries(_p: string, entries: Record<string, Record<string, unknown>>): void {
        Object.assign(stored, entries);
      }
    }

    const result = syncWithAdapter(
      new GoodWrite(),
      "/tmp/agentbrew-readback-ok.json",
      [makeServer({ name: "srv-a" }), makeServer({ name: "srv-b" })],
      "kiro",
    );
    expect(result.error).toBeUndefined();
    expect(result.added).toBe(2);
  });

  it("returns schema error when readback shape violates the agent contract", () => {
    class CaptureEntries extends JsonAdapter {
      entries: Record<string, Record<string, unknown>> = {};
      override readEntries(): Record<string, Record<string, unknown>> {
        return this.entries;
      }
      override writeEntries(_path: string, entries: Record<string, Record<string, unknown>>): void {
        this.entries = entries;
      }
    }

    const result = syncWithAdapter(
      new CaptureEntries(),
      "/tmp/agentbrew-schema-readback.json",
      [makeServer()],
      "opencode",
    );

    expect(result.error).toContain("schema validation failed for opencode.test-server");
  });

  it("skips readback validation on dry run", () => {
    let readCalls = 0;
    class CountReads extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        readCalls++;
        return {};
      }
      override writeEntries(): void {}
    }

    syncWithAdapter(new CountReads(), "/tmp/agentbrew-readback-dryrun.json", [makeServer()], "kiro", {
      dryRun: true,
    });
    // Only the initial read, no readback since nothing was written
    expect(readCalls).toBe(1);
  });

  it("skips readback validation when there are no actions", () => {
    let readCalls = 0;
    const existingEntry = { command: "npx", args: ["-y", "@test/mcp"] };
    class CountReads extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        readCalls++;
        return { "test-server": existingEntry };
      }
      override writeEntries(): void {}
    }

    syncWithAdapter(new CountReads(), "/tmp/agentbrew-readback-noop.json", [makeServer()], "kiro");
    expect(readCalls).toBe(1);
  });
});

describe("computeServerList — empty + single-entry edge cases", () => {
  it("returns an empty list when state has no servers", () => {
    expect(computeServerList({ userServers: [] })).toEqual([]);
  });
});

describe("computeDiffWithAdapter — JsonAdapter merge conflicts (applyUpdate)", () => {
  const json = new JsonAdapter();

  it("emits update when agentbrew-managed command differs", () => {
    const desired = [makeServer({ command: "new-cmd" })];
    const existing: Record<string, Record<string, unknown>> = {
      "test-server": { command: "old-cmd", args: ["-y", "@test/mcp"] },
    };
    const diff = computeDiffWithAdapter("kiro", desired, existing, json);
    expect(diff.actions.some((a) => a.type === "update" && a.serverName === "test-server")).toBe(true);
  });

  it("merges desired env into existing env via applyUpdate without losing user keys", () => {
    const entries: Record<string, Record<string, unknown>> = {
      "test-server": { command: "npx", args: ["-y", "@test/mcp"], env: { USER: "keep" } },
    };
    const desired = makeServer({ env: { TOKEN: "from-brew" } });
    json.applyUpdate(entries, "test-server", json.toEntry(desired, "kiro"));
    expect(entries["test-server"].env).toEqual({ USER: "keep", TOKEN: "from-brew" });
  });
});

// Slice 4a/4b of `delegate-mcp-to-mcpm`:
// - `ClaudeAdapter` was deleted (slice 4b) because claude-code is filtered
//   out of native sync; JsonAdapter resolves env vars per-agent today.
// - `GooseAdapter` was deleted (slice 4a follow-up); goose (yaml) is in
//   MCP_INTERSECTION_AGENTS and gets only a read-only adapter. The codex
//   `TomlAdapter` serves the remote-HTTPS carve-out and is covered in
//   `adapters.test.ts` and `native-http-transport.test.ts`.

describe("syncMcpServers — dry run idempotency", () => {
  it("does not write files when dry run", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();
    mockWriteFileSync.mockClear();

    await syncMcpServers({ dryRun: true });
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });
});

describe("syncMcpServers — unexpected agent errors", () => {
  it("reports error when getAdapter throws inside the agent sync try block", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    const spy = vi.spyOn(adapters, "getAdapter").mockImplementationOnce(() => {
      throw new Error("adapter init failed");
    });

    await expect(syncMcpServers()).rejects.toThrow(/^kiro: adapter init failed/u);
    spy.mockRestore();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("adapter init failed");
    expect(calls).toContain("1 failed");
  });
});

describe("syncMcpServers — unmanaged server discovery logging", () => {
  it("logs detailed discovery output when --discover and unmanaged servers exist", async () => {
    mockDiscoverUnmanagedServers.mockReturnValue([{ agent: "kiro", server: "extra-srv" }]);
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers({ discover: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("Discovered 1 server(s) not in agentbrew");
    expect(calls).toContain("extra-srv");
    expect(mockDiscoverUnmanagedServers).toHaveBeenCalled();
  });

  it.each([
    ["the usual quiet output", { discover: true, compact: true }, [makeServer()]],
    ["--dry-run", { discover: true, dryRun: true }, [makeServer()]],
    ["no server in state", { discover: true, compact: true }, []],
  ])("prints what --discover found with %s (#3112)", async (_label, options, mcpServers) => {
    mockDiscoverUnmanagedServers.mockReturnValue([{ agent: "kiro", server: "extra-srv" }]);
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers,
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers(options);

    expect((console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ")).toContain("extra-srv");
  });

  it("names each planned server change in a preview, never its values (#3112)", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [{ ...makeServer(), env: { FIXTURE_TOKEN: "fixture-value-not-printed" } }],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers({ dryRun: true });

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain(`+${makeServer().name}`);
    expect(calls).not.toContain("fixture-value-not-printed");
  });

  it("logs compact info when unmanaged exist without --discover", async () => {
    mockDiscoverUnmanagedServers.mockReturnValue([{ agent: "kiro", server: "orphan" }]);
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("server(s) in agent configs not in agentbrew");
    expect(calls).toContain("orphan");
  });

  it("logs no-unmanaged message when --discover and configs match state", async () => {
    mockDiscoverUnmanagedServers.mockReturnValue([]);
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers({ discover: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("No unmanaged servers found");
  });

  it("truncates unmanaged names in compact mode when more than five", async () => {
    mockDiscoverUnmanagedServers.mockReturnValue(
      Array.from({ length: 6 }, (_, i) => ({ agent: "kiro", server: `extra-${i}` })),
    );
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("+1 more");
    expect(calls).toMatch(/extra-[0-4]/);
  });
});

// Slice 4a: this describe block previously asserted that when
// ~/.claude.json is absent, claude-code sync still runs the CLI bridge.
// Post-slice-4a, claude-code is filtered out of native sync entirely
// — the test below pins the new behavior (zero output regardless of
// whether ~/.claude.json exists). The CLI fallback path itself is
// scheduled for physical deletion in slice 4b.
describe("syncMcpServers — claude-code intersection skip (no ~/.claude.json fallback)", () => {
  it("makes no CLI or filesystem call when ~/.claude.json is absent", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockImplementation((p) => !String(p).includes(".claude.json"));
    mockWriteFileSync.mockClear();
    mockSpawnSync.mockClear();

    await syncMcpServers();

    expect(mockSpawnSync).not.toHaveBeenCalled();
    const writtenPaths = mockWriteFileSync.mock.calls.map((c) => String(c[0]));
    expect(writtenPaths.some((p) => p.includes(".claude.json"))).toBe(false);
  });
});

// ── Carve-out lock-down (sub-task simplify-mcp-sync-lock-down-carveouts) ────
//
// Pins each remaining MCP carve-out's config shape (file path + key path
// + adapter format) so the upcoming `simplify-mcp-sync-annotate-functions`
// + `simplify-mcp-sync-shrink-or-document` sub-tasks can delete branches
// without silently breaking a carve-out. Five describe blocks below cover
// carve-outs missing a named regression block.
//
// Per the sibling sub-task acceptance criterion (b): "every carve-out has
// at least one `*.test.ts` block whose description names it".

describe("syncMcpServers — kiro carve-out (default mcpServers key)", () => {
  it("writes through default `mcpServers` key at ~/.kiro/settings/mcp.json", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro")],
      sources: [],
      mcpServers: [makeServer({ name: "kiro-srv" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const writes = mockWriteFileSync.mock.calls.map((c) => ({
      path: String(c[0]),
      body: String(c[1]),
    }));
    const kiroWrite = writes.find((w) => w.path.includes(".kiro/settings/mcp.json"));
    expect(kiroWrite).toBeDefined();
    const parsed = JSON.parse(kiroWrite!.body);
    expect(parsed.mcpServers?.["kiro-srv"]).toBeDefined();
    expect(parsed.mcpServers?.["kiro-srv"]?.command).toBe("npx");
  });
});

describe("syncMcpServers — opencode carve-out (`mcp` key + opencode 1.14+ shape)", () => {
  it("writes opencode 1.14+ shape ({ type: 'local', command: [...] }) under the `mcp` key", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("opencode", { mcpKey: "mcp", mcpFormat: "opencode" })],
      sources: [],
      mcpServers: [makeServer({ name: "opencode-srv" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const writes = mockWriteFileSync.mock.calls.map((c) => ({
      path: String(c[0]),
      body: String(c[1]),
    }));
    const opencodeWrite = writes.find((w) => w.path.includes("opencode/opencode.json"));
    expect(opencodeWrite).toBeDefined();
    const parsed = JSON.parse(opencodeWrite!.body);
    // Carve-out invariants:
    //  1. opencode uses `mcp`, NOT `mcpServers`.
    //  2. opencode 1.14+ schema: `{ type: "local", command: [cmd, ...args] }`.
    //     Bare `command` scalar + separate `args` array would crash opencode-serve.
    expect(parsed.mcp?.["opencode-srv"]).toBeDefined();
    expect(parsed.mcp["opencode-srv"].type).toBe("local");
    expect(parsed.mcp["opencode-srv"].command).toEqual(["npx", "-y", "@test/mcp"]);
    expect(parsed.mcp["opencode-srv"].args).toBeUndefined();
    expect(parsed.mcpServers).toBeUndefined();
  });
});

describe("syncMcpServers — amp carve-out (`amp.mcpServers` flat dotted key)", () => {
  it("writes to flat dotted key `amp.mcpServers`, not nested `amp.mcpServers`", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("amp", { mcpKey: "amp.mcpServers" })],
      sources: [],
      mcpServers: [makeServer({ name: "amp-srv" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const writes = mockWriteFileSync.mock.calls.map((c) => ({
      path: String(c[0]),
      body: String(c[1]),
    }));
    const ampWrite = writes.find((w) => w.path.includes("amp/settings.json"));
    expect(ampWrite).toBeDefined();
    const parsed = JSON.parse(ampWrite!.body);
    // Carve-out invariant: amp uses a flat dotted key — `setServers` does
    // `raw["amp.mcpServers"] = entries`, not `raw.amp.mcpServers`.
    expect(parsed["amp.mcpServers"]?.["amp-srv"]).toBeDefined();
    expect(parsed.amp).toBeUndefined();
    expect(parsed.mcpServers).toBeUndefined();
  });
});

describe("syncMcpServers — Copilot in VS Code", () => {
  it("syncs stdio and HTTP servers to mcp.json and preserves commented settings", async () => {
    const agent = makeMcpAgentDef("copilot");
    const configDir = expandHome(
      process.platform === "darwin" ? "~/Library/Application Support/Code/User" : "~/.config/Code/User",
    );
    const settingsPath = `${configDir}/settings.json`;
    const mcpPath = `${configDir}/mcp.json`;
    const settings = '{\n  // Keep my editor preferences.\n  "editor.tabSize": 4\n}\n';
    const mcp = {
      inputs: [{ id: "local-input", type: "promptString", description: "Local input" }],
      servers: { personal: { type: "stdio", command: "personal-mcp" } },
    };
    const files = new Map([
      [settingsPath, settings],
      [mcpPath, JSON.stringify(mcp)],
    ]);
    mockLoadState.mockReturnValue({
      agents: [agent],
      sources: [],
      mcpServers: [
        makeServer({ name: "local-fixture", env: { FIXTURE_TOKEN: "${EXAMPLE_TOKEN}" } }),
        makeServer({ name: "remote-fixture", url: "https://example.com/mcp", env: {} }),
      ],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((path) => files.get(String(path)) ?? "{}");
    mockWriteFileSync.mockImplementation((path, body) => {
      files.set(String(path), String(body));
    });

    await syncMcpServers();

    expect(files.get(settingsPath)).toBe(settings);
    expect(JSON.parse(files.get(mcpPath)!)).toMatchObject({
      inputs: mcp.inputs,
      servers: {
        personal: mcp.servers.personal,
        "local-fixture": { type: "stdio", command: "npx", env: { FIXTURE_TOKEN: "${env:EXAMPLE_TOKEN}" } },
        "remote-fixture": { type: "http", url: "https://example.com/mcp" },
      },
    });
  });
});

describe("syncMcpServers — config read failures", () => {
  it("surfaces read failed when adapter readEntries throws (bypassing readMcpJson catch)", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer()],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    class ThrowingRead extends JsonAdapter {
      override readEntries(): Record<string, Record<string, unknown>> {
        throw new Error("adapter readEntries failed");
      }
    }

    const spy = vi.spyOn(adapters, "getAdapter").mockReturnValueOnce(new ThrowingRead() as never);

    await expect(syncMcpServers()).rejects.toThrow(/^kiro: read failed: adapter readEntries failed/u);
    spy.mockRestore();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("read failed");
    expect(calls).toContain("adapter readEntries failed");
  });
});

describe("syncMcpServers — invalid server filtering", () => {
  it("skips servers with empty command and does not write them to agent config", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [
        makeServer({ name: "valid-server", command: "npx" }),
        makeServer({ name: "broken-server", command: "" }),
      ],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const writtenJson = JSON.parse(String(mockWriteFileSync.mock.calls[0][1]));
    expect(writtenJson.mcpServers).toHaveProperty("valid-server");
    expect(writtenJson.mcpServers).not.toHaveProperty("broken-server");
  });

  it("logs warning for each skipped invalid server", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [
        makeServer({ name: "empty-cmd", command: "" }),
        makeServer({ name: "whitespace-cmd", command: "   " }),
      ],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain('skipping "empty-cmd"');
    expect(calls).toContain('skipping "whitespace-cmd"');
  });

  it("does not skip url-based servers that have empty command", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer({ name: "remote", url: "https://example.com/mcp", command: "" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const writtenJson = JSON.parse(String(mockWriteFileSync.mock.calls[0][1]));
    expect(writtenJson.mcpServers).toHaveProperty("remote");
  });

  it("reports 'No MCP servers to sync' when all servers are invalid", async () => {
    mockLoadState.mockReturnValue({
      agents: [makeMcpAgentDef("kiro", { skillsDir: "x" })],
      sources: [],
      mcpServers: [makeServer({ name: "broken", command: "" })],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockWritableConfigFiles();

    await syncMcpServers();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("No MCP servers to sync");
  });
});

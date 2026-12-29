vi.mock("./core/agent-runtime.js", () => ({
  inspectAgentRuntime: vi.fn(() => undefined),
  unmanagedAgentSkills: vi.fn(() => []),
}));

import { beforeEach, describe, expect, it, vi } from "vitest";
import { driftFix } from "./drift-fixes.js";

vi.mock("./mcp/catalog-pin-sweep.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp/catalog-pin-sweep.js")>()),
  outdatedPinsInUnmanagedAgents: vi.fn(() => []),
}));

vi.mock("./core/hosts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./core/hosts.js")>()),
  detectOrcaHost: vi.fn(() => null),
}));

vi.mock("./mcp/git-checkout-lag.js", () => ({ knownGitCheckoutLag: vi.fn(() => []) }));

// Every file read is faked here, so the plugin warnings (they read the lock) are too.
vi.mock("./plugins/known-tags.js", () => ({ pluginUpdateWarnings: () => [] }));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, existsSync: vi.fn(() => false), readFileSync: vi.fn(() => ""), readdirSync: vi.fn(() => []) };
});

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

vi.mock("./sync/name-clashes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sync/name-clashes.js")>();
  return { ...actual, commandNameClashes: vi.fn(() => []), agentNameClashes: vi.fn(() => []) };
});

vi.mock("./sync/orca-codex-homes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sync/orca-codex-homes.js")>()),
  getOrcaMcpHomes: () => [{ path: "/home/user/orca/home", label: "codex (Orca runtime)" }],
}));

vi.mock("./sync/skills-sync.js", async () => {
  // Keep `collectSkills` real — the cross-site consistency tests in this file
  // assert that `status` and the `collectSkills` helper agree on the canonical
  // count, so mocking `collectSkills` would defeat the test.
  const actual = await vi.importActual<typeof import("./sync/skills-sync.js")>("./sync/skills-sync.js");
  return {
    ...actual,
    getSkillSources: vi.fn(() => []),
  };
});

vi.mock("./sync/instructions-sync.js", () => ({
  getCanonicalInstructionsPath: () => "/tmp/agentbrew/AGENTS.md",
  inspectInstructionsPath: vi.fn(() => "missing"),
  usesAgentsMdStandardPath: (path: string) => path.endsWith("/AGENTS.md"),
  helperScriptStatus: vi.fn(() => []),
  loadInstructions: vi.fn(() => undefined),
  isInstructionsUpToDate: (deployed: string, content: string) =>
    deployed === content || deployed.startsWith(content.trimEnd()),
}));

vi.mock("./state.js", () => {
  const loadState = vi.fn();
  return { loadState, requireState: loadState, getStatePath: vi.fn(() => "/mock/.config/agentbrew/state.yaml") };
});

vi.mock("./core/errors.js", async () => ({
  ...(await vi.importActual<typeof import("./core/errors.js")>("./core/errors.js")),
  loadSyncErrors: vi.fn(() => undefined),
}));

vi.mock("./sync/auto-repair-health.js", async () => {
  const actual = await vi.importActual<typeof import("./sync/auto-repair-health.js")>("./sync/auto-repair-health.js");
  return { ...actual, probeAutoRepairHealth: vi.fn(() => ({ backend: "none", state: "not-installed" })) };
});

vi.mock("./drift-checks/statusline.js", () => ({
  checkUserStatusLine: vi.fn(() => []),
}));

vi.mock("./catalog/install-other.js", () => ({
  catalogRuleDrift: vi.fn(() => ({ kept: [], refreshable: [] })),
}));

vi.mock("./catalog/types.js", () => ({
  loadCatalog: vi.fn(() => ({ rules: [] })),
}));

vi.mock("./drift-checks/claude-desktop-mcp.js", () => ({
  readDesktopMcpFailures: vi.fn(() => []),
}));

vi.mock("./mcp/health-snapshot.js", () => ({
  loadMcpHealthSnapshot: vi.fn(() => undefined),
  unhealthyMcpEntries: vi.fn((snapshot: { servers?: Array<{ status: string }> } | undefined) =>
    (snapshot?.servers ?? []).filter((entry) => entry.status !== "ok" && !entry.status.startsWith("skipped_")),
  ),
  needsLoginMcpEntries: vi.fn(() => []),
  healDeferredMcpEntries: vi.fn(() => []),
  mcpLoginCommand: vi.fn((name: string) => `agentbrew mcp setup ${name}`),
}));

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { catalogRuleDrift } from "./catalog/install-other.js";
import { loadSyncErrors } from "./core/errors.js";
import { UnreadableFileError } from "./core/unreadable-file.js";
import { readDesktopMcpFailures } from "./drift-checks/claude-desktop-mcp.js";
import { outdatedPinsInUnmanagedAgents } from "./mcp/catalog-pin-sweep.js";
import { knownGitCheckoutLag } from "./mcp/git-checkout-lag.js";
import {
  healDeferredMcpEntries,
  loadMcpHealthSnapshot,
  needsLoginMcpEntries,
  unhealthyMcpEntries,
} from "./mcp/health-snapshot.js";
import { loadState } from "./state.js";
import { collectStatusData, getSourcesFreshness, status } from "./status.js";
import { probeAutoRepairHealth } from "./sync/auto-repair-health.js";
import { helperScriptStatus, inspectInstructionsPath, loadInstructions } from "./sync/instructions-sync.js";
import { getSkillSources } from "./sync/skills-sync.js";
import type { Source } from "./types.js";

const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockReaddirSync = vi.mocked(readdirSync);
const mockLoadState = vi.mocked(loadState);
const mockGetSkillSources = vi.mocked(getSkillSources);
const mockLoadInstructions = vi.mocked(loadInstructions);
const mockLoadSyncErrors = vi.mocked(loadSyncErrors);
const mockProbeAutoRepairHealth = vi.mocked(probeAutoRepairHealth);
const mockLoadMcpHealthSnapshot = vi.mocked(loadMcpHealthSnapshot);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("status", () => {
  it("names a server that mcpm failed to set up, and its clients", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [{ name: "time", command: "npx", args: [], env: {}, source: "user" }],
      catalogVersion: "0.1.0",
    });
    const manifest = { hashes: {}, mcpmBridgeFailed: [{ server: "time", clients: ["claude-code"] }] };
    mockExistsSync.mockImplementation((path) => String(path).endsWith("manifest.json"));
    mockReadFileSync.mockImplementation((path) =>
      String(path).endsWith("manifest.json") ? JSON.stringify(manifest) : "",
    );

    try {
      await status();

      const output = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
      expect(output).toContain("time — not set up for claude-code");
    } finally {
      mockExistsSync.mockReturnValue(false);
      mockReadFileSync.mockReturnValue("");
    }
  });

  it.each([
    undefined,
    { verbose: true },
  ])("names a damaged manifest and still shows the rest in %j status", async (options) => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockExistsSync.mockImplementation((path) => String(path).endsWith("manifest.json"));
    mockReadFileSync.mockImplementation((path) => (String(path).endsWith("manifest.json") ? "{" : ""));

    try {
      await status(options);

      const output = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
      expect(output).toMatch(/manifest\.json: not a valid manifest.*\n\s*\S/);
    } finally {
      mockExistsSync.mockReturnValue(false);
      mockReadFileSync.mockReturnValue("");
    }
  });

  it("lists both registered skill folders in verbose status", async () => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockGetSkillSources.mockReturnValue([
      { label: "mixed-skills", path: "/tmp/mixed/skills", scanner: (path) => [join(path, "first")] },
      { label: "mixed-.agents-skills", path: "/tmp/mixed/.agents/skills", scanner: (path) => [join(path, "second")] },
    ]);

    try {
      await status({ verbose: true });

      const output = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
      expect(output).toContain("mixed-skills: first");
      expect(output).toContain("mixed-.agents-skills: second");
    } finally {
      mockGetSkillSources.mockReturnValue([]);
    }
  });

  it("shows known MCP checkout lag in verbose status", async () => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    vi.mocked(knownGitCheckoutLag).mockReturnValueOnce([{ name: "fixture", behind: 2 }]);
    await status({ verbose: true });
    expect(console.log).toHaveBeenCalledWith('  Cached MCP checkout "fixture" — 2 behind its saved upstream');
  });

  it("returns early when not initialized", async () => {
    mockLoadState.mockReturnValue(undefined);
    await status({ verbose: true });
  });

  it("shows agents, servers, and sources", async () => {
    mockLoadState.mockReturnValue({
      agents: [
        { name: "claude-code", detected: true, skillsDir: "x" },
        { name: "amp", detected: false, skillsDir: "y" },
      ],
      sources: [
        { url: "user/repo", type: "github", skillsInstalled: ["a"], availableItems: [], addedAt: "2026-01-01" },
      ],
      mcpServers: [
        { name: "pg", command: "npx", args: [], env: {}, source: "catalog" },
        { name: "ent", command: "npx", args: [], env: {}, source: "user" },
      ],
      catalogVersion: "0.1.0",
    });
    await status({ verbose: true });
    expect(console.log).toHaveBeenCalled();
  });

  it("shows (none) when no servers or sources", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    await status({ verbose: true });
    expect(console.log).toHaveBeenCalledWith("  (none)");
  });

  it("shows Claude Desktop startup failures with their fix path", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    vi.mocked(readDesktopMcpFailures).mockReturnValueOnce([
      { name: "plugin:demo:Demo-Local", kind: "connect-failed", line: "x", fix: "update it under Customize > Plugins" },
    ]);

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("Desktop MCP");
    expect(calls).toContain("plugin:demo:Demo-Local");
    expect(calls).toContain("Customize > Plugins");
  });

  it("shows unresolved MCP health failures from the auto-heal snapshot", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "amp", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [{ name: "github", command: "npx", args: [], env: {}, source: "catalog" }],
      catalogVersion: "0.1.0",
    });
    mockLoadMcpHealthSnapshot.mockReturnValue({
      generatedAt: new Date().toISOString(),
      servers: [
        {
          name: "github",
          agent: "amp",
          status: "smoke_call_failed",
          lastCheckedAt: new Date().toISOString(),
          lastError: "401 Unauthorized",
          healHistory: [],
        },
      ],
    });

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("MCP Health");
    expect(calls).toContain("1 failing");
    expect(calls).toContain("github/amp");
    expect(calls).toContain("unhealthy for");
  });

  it("shows the login method for each MCP sign-in result", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [{ name: "railway", command: "railway", args: ["mcp"], env: {}, source: "catalog" }],
      catalogVersion: "0.1.0",
    });
    const loggedOut = {
      name: "railway",
      agent: "claude-code",
      status: "init_error" as const,
      lastCheckedAt: new Date().toISOString(),
      lastError: "Not logged in",
      healHistory: [],
    };
    const oauth = { ...loggedOut, name: "remote-demo", status: "needs_auth" as const, lastError: undefined };
    mockLoadMcpHealthSnapshot.mockReturnValue({ generatedAt: new Date().toISOString(), servers: [loggedOut, oauth] });
    vi.mocked(unhealthyMcpEntries).mockReturnValueOnce([]);
    vi.mocked(needsLoginMcpEntries).mockReturnValueOnce([loggedOut, oauth]);

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("MCP login");
    expect(calls).toContain("railway/claude-code");
    expect(calls).toContain("agentbrew mcp setup railway");
    expect(calls).toContain("remote-demo/claude-code");
    expect(calls).toContain("Check sign-in in this agent");
    expect(calls).not.toContain("agentbrew mcp setup remote-demo");
    expect(calls).not.toContain("failing");
  });

  it("lists kept and refreshable catalog rule blocks in verbose status", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    vi.mocked(catalogRuleDrift).mockReturnValueOnce({ kept: ["edited-rule"], refreshable: ["stale-rule"] });

    await status({ verbose: true });

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("Catalog Rules");
    expect(calls).toContain("edited-rule");
    expect(calls).toContain("kept");
    expect(calls).toContain("stale-rule");
    expect(calls).toContain("refreshable");
  });

  it("shows the total heal attempts in verbose status when history was trimmed", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    const attempt = {
      name: "churny",
      agent: "claude-code",
      status: "init_timeout" as const,
      category: "sync" as const,
      action: "agentbrew-sync-mcp",
      healed: false,
      attemptedAt: new Date().toISOString(),
    };
    const entry = (name: string, count: number, kept: number) => ({
      name,
      agent: "claude-code",
      status: "init_timeout" as const,
      lastCheckedAt: new Date().toISOString(),
      healHistory: Array.from({ length: kept }, () => ({ ...attempt, name })),
      healAttemptCount: count,
    });
    mockLoadMcpHealthSnapshot.mockReturnValue({
      generatedAt: new Date().toISOString(),
      servers: [entry("churny", 137, 20), entry("calm", 3, 3)],
    });

    await status({ verbose: true });

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("churny/claude-code");
    expect(calls).toContain("137 heal attempts");
    expect(calls).not.toContain("3 heal attempts");
  });

  it("names kept and missing helper scripts with their paths in verbose status", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    vi.mocked(helperScriptStatus).mockReturnValueOnce([
      { name: "agent-perf.mjs", target: "/h/.config/agentbrew/scripts/agent-perf.mjs", action: "kept-user-file" },
      {
        name: "load-project-context.sh",
        target: "/h/.config/agentbrew/scripts/load-project-context.sh",
        action: "installed",
      },
      {
        name: "verify-vision-trace.sh",
        target: "/h/.config/agentbrew/scripts/verify-vision-trace.sh",
        action: "unchanged",
      },
    ]);

    await status({ verbose: true });

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("Helper Scripts");
    expect(calls).toContain("/h/.config/agentbrew/scripts/agent-perf.mjs");
    expect(calls).toContain("kept");
    expect(calls).toContain("/h/.config/agentbrew/scripts/load-project-context.sh");
    expect(calls).toContain("missing");
    expect(calls).not.toContain("verify-vision-trace.sh");
  });

  it("shows timeouts whose heal was deferred for load, with the reason", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [{ name: "remote", command: "", args: [], env: {}, source: "catalog", url: "https://x.example.com" }],
      catalogVersion: "0.1.0",
    });
    const deferred = {
      name: "remote",
      agent: "claude-code",
      status: "init_timeout" as const,
      lastCheckedAt: new Date().toISOString(),
      healHistory: [],
      healDeferred: { at: new Date().toISOString(), reason: "load per core 2.00 is above 1" },
    };
    mockLoadMcpHealthSnapshot.mockReturnValue({ generatedAt: new Date().toISOString(), servers: [deferred] });
    vi.mocked(healDeferredMcpEntries).mockReturnValueOnce([deferred]);

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("MCP heal:");
    expect(calls).toContain("1 deferred");
    expect(calls).toContain("remote/claude-code");
    expect(calls).toContain("load per core 2.00 is above 1");
  });
});

describe("native publication owner status", () => {
  it.skipIf(process.platform === "win32").each([
    ["missing", undefined, undefined],
    ["owned", "owner-record-present", "Native publication: owner record present. Review before recovery."],
    ["wrong mode", "unavailable", "Native publication: owner record could not be verified."],
    ["special mode", "unavailable", "Native publication: owner record could not be verified."],
    ["symlink", "unavailable", "Native publication: owner record could not be verified."],
  ])("reports the %s record without opening it", async (shape, expected, line) => {
    const home = mkdtempSync(join(tmpdir(), "ab-native-status-"));
    const record = join(home, ".agentbrew-native-publication.lock");
    const target = join(home, "private-fixture-target");
    const marker = "private-fixture-record-value";
    const { readFileSync: readActual } = await vi.importActual<typeof import("node:fs")>("node:fs");
    mockLoadState.mockReturnValue({ agents: [], sources: [], catalogVersion: "0.1.0" });
    try {
      writeFileSync(target, marker, { mode: 0o600 });
      if (shape === "symlink") {
        symlinkSync(target, record);
      } else if (shape !== "missing") {
        writeFileSync(record, marker, { mode: 0o600 });
        chmodSync(record, shape === "wrong mode" ? 0o644 : 0o600);
        if (shape === "special mode") chmodSync(record, 0o4600);
      }
      const before = lstatSync(record, { throwIfNoEntry: false });
      if (shape === "special mode") expect((before?.mode ?? 0) & 0o7777).toBe(0o4600);
      await vi.mocked(homedir).withImplementation(
        () => home,
        async () => {
          await status({ verbose: true });
          const verbose = vi.mocked(console.log).mock.calls.flat().join("\n");
          if (line) expect(verbose).toContain(line);
          else expect(verbose).not.toContain("Native publication:");
          vi.mocked(console.log).mockClear();
          await status({ json: true });
          const json = vi.mocked(console.log).mock.calls.at(-1)?.[0] as string;
          expect(JSON.parse(json).nativePublication).toBe(expected);
          expect(verbose + json).not.toContain(marker);
          expect(verbose + json).not.toContain(record);
          expect(verbose + json).not.toContain(target);
          vi.mocked(console.log).mockClear();
          await status();
          expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain("Native publication:");
        },
      );
      expect(mockReadFileSync.mock.calls.map(([path]) => path)).not.toContain(record);
      expect(mockReadFileSync.mock.calls.map(([path]) => path)).not.toContain(target);
      const after = lstatSync(record, { throwIfNoEntry: false });
      expect(after?.ino).toBe(before?.ino);
      expect(after?.mode).toBe(before?.mode);
      expect(readActual(target, "utf8")).toBe(marker);
      if (before?.isFile()) expect(readActual(record, "utf8")).toBe(marker);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    url: "test/repo",
    type: "github",
    skillsInstalled: [],
    availableItems: [],
    addedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("status skills section", () => {
  it("marks an estimated limit and an incomplete plugin inventory in JSON", () => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    vi.stubEnv("SLASH_COMMAND_TOOL_CHAR_BUDGET", undefined);
    mockGetSkillSources
      .mockImplementationOnce(() => {
        throw new UnreadableFileError("plugins.yaml", new Error("invalid file"));
      })
      .mockReturnValue([]);
    try {
      expect(collectStatusData()?.skillDescriptionBudget).toMatchObject({
        estimated: true,
        limit: 8000,
        pluginSkillsExcluded: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps inventory labels out of paths and covers single file read failures", () => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockGetSkillSources.mockImplementation(() => {
      throw new Error("scan failed");
    });
    try {
      expect.soft(collectStatusData()?.skillDescriptionBudget).toMatchObject({
        unreadable: [],
        error: expect.stringContaining("skill sources"),
      });
      expect(driftFix({ type: "commands", sourceRead: true })).toMatch(/read access.*file.*folder/);
    } finally {
      mockGetSkillSources.mockReturnValue([]);
    }
  });

  it.each(["file", "folder", "inventory"])("reports a failed %s scan instead of zero characters", async (kind) => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    const fail = () => {
      throw new Error("private error detail");
    };
    mockGetSkillSources.mockImplementation(() =>
      kind === "inventory"
        ? fail()
        : [
            {
              label: "demo",
              path: "/skills/demo",
              scanner: (path, report) => {
                if (kind === "file") return [path];
                report?.(new Error("private error detail"));
                return [];
              },
            },
          ],
    );
    mockExistsSync.mockImplementation((path) => String(path).endsWith("SKILL.md"));
    mockReadFileSync.mockImplementation((path) => (String(path).endsWith("SKILL.md") ? fail() : ""));
    try {
      const path =
        kind === "inventory" ? "skill sources" : kind === "folder" ? "/skills/demo" : "/skills/demo/SKILL.md";
      const budget = collectStatusData()?.skillDescriptionBudget;
      expect(budget).toMatchObject({ error: expect.stringContaining(path) });
      expect(budget).not.toHaveProperty("characters");
      for (const verbose of [false, true]) {
        vi.mocked(console.log).mockClear();
        await status({ verbose });
        const output = vi.mocked(console.log).mock.calls.flat().join("\n");
        expect(output).toContain(path);
        expect(output).toContain("check read access");
        expect(output).not.toContain("private error detail");
      }
    } finally {
      mockGetSkillSources.mockReturnValue([]);
      mockExistsSync.mockReturnValue(false);
      mockReadFileSync.mockReturnValue("");
    }
  });

  it.each([4, 10])("keeps a partial total and recovery advice at limit %i", async (limit) => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockGetSkillSources.mockReturnValue([
      { label: "demo", path: "/skills", scanner: () => ["/skills/readable", "/skills/denied"] },
    ]);
    mockExistsSync.mockImplementation((path) => String(path).endsWith("/SKILL.md"));
    mockReadFileSync.mockImplementation((path) => {
      if (String(path).endsWith("denied/SKILL.md")) throw new Error("private error detail");
      return String(path).endsWith("readable/SKILL.md") ? "---\ndescription: hello\n---\n" : "";
    });
    vi.stubEnv("SLASH_COMMAND_TOOL_CHAR_BUDGET", String(limit));
    try {
      await status({ json: true });
      const { skillDescriptionBudget: budget } = JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]));
      expect(budget).toMatchObject({
        partial: true,
        characters: 5,
        limit,
        topSources: [{ source: "demo", characters: 5 }],
        unreadable: ["/skills/denied/SKILL.md"],
        error: expect.stringContaining("check read access"),
      });
      for (const verbose of [false, true]) {
        vi.mocked(console.log).mockClear();
        await status({ verbose });
        const line = vi
          .mocked(console.log)
          .mock.calls.flat()
          .find((text) => String(text).includes("Skill descriptions"));
        expect(line).toContain(`5/${limit} characters`);
        expect(line).toContain("partial");
        expect(line).toContain("/skills/denied/SKILL.md");
        expect(line).toContain("check read access");
        expect(line.includes("agentbrew remove")).toBe(limit < 5);
      }
    } finally {
      vi.unstubAllEnvs();
      mockGetSkillSources.mockReturnValue([]);
      mockExistsSync.mockReturnValue(false);
      mockReadFileSync.mockReturnValue("");
    }
  });

  it("reports only overflowing descriptions, once per winner, with the largest sources", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
      skillsOff: { hidden: "unused" },
    });
    mockGetSkillSources.mockReturnValue(
      ["a", "b", "c", "d"].map((label) => ({
        label,
        path: "/skills",
        installedSkillNames: new Set([label, "a", "hidden"]),
        scanner: () => [`/skills/${label}`, "/skills/a", "/skills/hidden", "/skills/unused"],
      })),
    );
    mockExistsSync.mockImplementation((path) => String(path).endsWith("/SKILL.md"));
    mockReadFileSync.mockImplementation((path) => {
      const name = String(path).split("/").at(-2) ?? "";
      return `---\ndescription: >-\n  ${name.repeat(name.length > 1 ? 8 : "abcd".indexOf(name) + 1)}\n---\n`;
    });
    try {
      vi.stubEnv("SLASH_COMMAND_TOOL_CHAR_BUDGET", "10");
      await status();
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Skill descriptions"));
      vi.stubEnv("SLASH_COMMAND_TOOL_CHAR_BUDGET", "9");
      for (const verbose of [false, true]) {
        vi.mocked(console.log).mockClear();
        await status({ verbose });
        const lines = vi
          .mocked(console.log)
          .mock.calls.flat()
          .filter((line) => String(line).includes("Skill descriptions"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("10/9 characters");
        expect(lines[0]).toContain("agentbrew sync");
        expect(lines[0]).toContain("agentbrew remove <skill>");
        expect(lines[0]).toContain("d 4, c 3, b 2");
      }
      vi.mocked(console.log).mockClear();
      await status({ json: true });
      const data = JSON.parse(vi.mocked(console.log).mock.calls[0]?.[0] as string);
      expect(data).toMatchObject({
        skillDescriptionBudget: {
          characters: 10,
          limit: 9,
          estimated: false,
          pluginSkillsExcluded: false,
          topSources: [
            { source: "d", characters: 4 },
            { source: "c", characters: 3 },
            { source: "b", characters: 2 },
          ],
        },
      });
    } finally {
      vi.unstubAllEnvs();
      mockExistsSync.mockReturnValue(false);
      mockReadFileSync.mockReturnValue("");
      mockGetSkillSources.mockReturnValue([]);
    }
  });

  it("shows skills count from sources", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockGetSkillSources.mockReturnValue([
      { label: "dev-skills", path: "/skills", scanner: () => ["/skills/commit", "/skills/debug", "/skills/review"] },
    ]);
    await status({ verbose: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Skills"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("3"));
  });

  it("shows (none) when no skills found", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockGetSkillSources.mockReturnValue([]);
    await status({ verbose: true });
    // Should still work without errors
    expect(console.log).toHaveBeenCalled();
  });

  it("truncates long skill lists with +N more", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    const manySkills = Array.from({ length: 10 }, (_, i) => `/skills/skill-${i}`);
    mockGetSkillSources.mockReturnValue([{ label: "dev", path: "/skills", scanner: () => manySkills }]);
    await status({ verbose: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("+5 more"));
  });

  // ── Cross-site count consistency (status-numbers-self-consistent) ──────────
  // The compact-status `Skills:` line MUST report the same count `agentbrew
  // sync` prints in its summary line and the same count the in-process
  // `collectSkills` helper produces. The historical "152 deployed from 9
  // sources" header (status) vs per-target skill totals in sync output was
  // counting different things under the same word — these tests pin the
  // canonical definition (unique skill names + sources contributing at least
  // one deduplicated skill) and assert all three sites agree.
  it("compact status reports unique skills 'in library across N sources' (matches collectSkills.size)", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockGetSkillSources.mockReturnValue([
      {
        label: "catalog-installed",
        path: "/cat",
        scanner: () => ["/cat/commit", "/cat/debug", "/cat/review"],
      },
      { label: "user-source", path: "/user", scanner: () => ["/user/scout", "/user/triage"] },
    ]);
    await status();
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    // Deduped skill totals across sources — same wording sync would print.
    expect(calls).toContain("5 in library across 2 sources");
    // Old wording must be gone — it was the source of the 152-vs-125 confusion.
    expect(calls).not.toContain("deployed from");
  });

  it("status dedupes skills across sources (same name in two sources counts once)", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    // Both sources expose `commit` and `debug` — the historical raw-sum count
    // was 4, but the canonical unique count (which sync uses) is 2.
    mockGetSkillSources.mockReturnValue([
      { label: "primary", path: "/a", scanner: () => ["/a/commit", "/a/debug"] },
      { label: "shadow", path: "/b", scanner: () => ["/b/commit", "/b/debug"] },
    ]);
    await status();
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    // 2 unique names — only first-source-wins entries counted; second source
    // contributes 0 (so "1 source" not "2 sources" — matches sync's per-source
    // breakdown which would show `2 from primary`, no `shadow` row).
    expect(calls).toContain("2 in library across 1 sources");
  });

  it("status agrees with collectSkills on count and source-with-skills tally", async () => {
    // This test pins the contract directly via collectSkills — if a future
    // refactor changes either function's dedup model without touching the
    // other, this fails before users see the inconsistency in the wild.
    const { collectSkills } = await import("./sync/skills-sync.js");
    const scannedSources = [
      {
        label: "catalog-installed",
        skillPaths: ["/cat/commit", "/cat/debug", "/cat/review", "/cat/scout"],
      },
      { label: "user-skills", skillPaths: ["/user/triage", "/user/lint"] },
      { label: "duplicate", skillPaths: ["/dup/commit"] }, // overlaps catalog-installed → contributes 0
    ];
    const { skills, bySource } = collectSkills(scannedSources);
    expect(skills.size).toBe(6);
    expect(Object.keys(bySource).length).toBe(2); // duplicate source contributes 0 → not in bySource

    // Now drive the same scenario through status and confirm the displayed
    // count matches.
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockGetSkillSources.mockReturnValue(
      scannedSources.map((s) => ({
        label: s.label,
        path: `/${s.label}`,
        scanner: () => s.skillPaths,
      })),
    );
    await status();
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain(`${skills.size} in library across ${Object.keys(bySource).length} sources`);
  });
});

describe("status with skillsOff", () => {
  function arrange() {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      skillsOff: { "off-one": "no use in 28 days", "typo-name": "why" },
    } as unknown as ReturnType<typeof loadState>);
    mockGetSkillSources.mockReturnValue([
      { label: "fixture", path: "/s", scanner: () => ["/s/kept-one", "/s/off-one"] },
    ]);
  }
  async function output(options: { verbose: boolean }): Promise<string> {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.join(" "));
    });
    try {
      await status(options);
    } finally {
      spy.mockRestore();
    }
    return stripVTControlCharacters(lines.join("\n"));
  }

  it.each([true, false])("does not claim missing skills when a source fails (readable peer: %s)", async (peer) => {
    arrange();
    mockGetSkillSources.mockReturnValue([
      {
        label: "broken",
        path: "/broken",
        scanner: (path, report) => {
          report?.(new Error("private error detail", { cause: { code: "EACCES", path: join(path, "locked") } }));
          return [];
        },
      },
      ...(peer ? [{ label: "visible", path: "/visible", scanner: () => ["/visible/kept"] }] : []),
    ]);
    const state = peer ? "partial" : "unavailable";
    expect(collectStatusData()?.skillInventoryStatus).toBe(state);
    const compact = await output({ verbose: false });
    expect(compact).toContain(peer ? "1 in library across 1 sources (partial)" : "Skills:       unavailable");
    expect(compact).not.toContain("0 in library");
    expect(compact).toContain("/broken/locked");
    const verbose = await output({ verbose: true });
    expect(verbose).toContain(peer ? "Skills (1) — 1 from visible (partial)" : "Skills (unavailable)");
    expect(verbose).not.toContain("Skills (0)");
    expect(verbose).toContain("typo-name — why");
    expect(verbose).not.toContain("matches no skill");
    expect(verbose.split("Skills (").at(-1)?.split("Off (")[0]).not.toContain("(none)");
  });

  it("keeps failed source paths and the library count when project skills are unreadable", async () => {
    arrange();
    const local = join(process.cwd(), ".agentbrew", "skills");
    mockGetSkillSources.mockReturnValue([
      {
        label: "fixture",
        path: "/source",
        scanner: (_, report) => {
          for (const path of ["/source/first", "/source/second"]) {
            report?.(new Error("read failed", { cause: { path } }));
          }
          return ["/source/visible"];
        },
      },
    ]);
    mockExistsSync.mockImplementation((path) => path === local);
    mockReaddirSync.mockImplementation((path) => {
      if (path === local) throw Object.assign(new Error("private detail"), { code: "EACCES" });
      return [];
    });
    try {
      const text = await output({ verbose: false });
      expect(text).toContain("1 in library across 1 sources (partial)");
      for (const path of [local, "/source/first", "/source/second"]) expect(text).toContain(path);
      expect(text).not.toContain("private detail");
    } finally {
      mockReaddirSync.mockReturnValue([]);
      mockExistsSync.mockReturnValue(false);
      mockGetSkillSources.mockReturnValue([]);
    }
  });

  it("counts both paragraphs when only the second pushes the list over budget", async () => {
    arrange();
    mockReadFileSync.mockImplementation((path) =>
      String(path).endsWith("/kept-one/SKILL.md")
        ? "---\ndescription: >-\n  first\n\n  second\nrecommended: true\n---\n"
        : "",
    );
    vi.stubEnv("SLASH_COMMAND_TOOL_CHAR_BUDGET", "11");
    try {
      expect(collectStatusData()?.skillDescriptionBudget).toMatchObject({ characters: 12, limit: 11 });
      expect(await output({ verbose: false })).toContain("12/11 characters");
    } finally {
      mockReadFileSync.mockReturnValue("");
      vi.unstubAllEnvs();
    }
  });

  it("does not count an off skill as installed", async () => {
    arrange();
    expect(await output({ verbose: false })).toContain("1 in library across 1 sources");
  });

  it("lists an off skill only as off, and marks a name no source has", async () => {
    arrange();
    const text = await output({ verbose: true });
    expect(text).toContain("Skills (1)");
    expect(text).not.toMatch(/fixture: .*off-one/);
    expect(text).toContain("off-one — no use in 28 days");
    expect(text).toContain("typo-name — why (matches no skill)");
  });

  it("leaves an off skill out of the status data", () => {
    arrange();
    expect(collectStatusData()?.skills).toEqual([{ source: "fixture", names: ["kept-one"] }]);
  });
});

describe("status commands section", () => {
  function makeBasicState() {
    return {
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
  }

  it("shows commands count when commands dir exists", async () => {
    mockLoadState.mockReturnValue(makeBasicState());
    mockExistsSync.mockImplementation((p) => {
      if (String(p).includes("agentbrew/commands")) return true;
      return false;
    });
    mockReaddirSync.mockImplementation(((p: string) => {
      if (String(p).includes("agentbrew/commands")) return ["deploy.md", "test.md"];
      return [];
    }) as unknown as typeof readdirSync);

    await status({ verbose: true });
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("Commands");
    expect(calls).toContain("2");
  });

  it("skips commands section when no commands dir", async () => {
    mockLoadState.mockReturnValue(makeBasicState());
    mockExistsSync.mockReturnValue(false);

    await status({ verbose: true });
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).not.toContain("Commands");
  });
});

describe("status instructions section", () => {
  function makeBasicState() {
    return {
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
  }

  it("shows instructions status when source exists", async () => {
    mockLoadState.mockReturnValue(makeBasicState());
    mockLoadInstructions.mockReturnValue("# AGENTS.md");
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("# AGENTS.md");

    await status({ verbose: true });
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("Instructions");
    expect(calls).toContain("up to date");
  });

  it("shows out of date when content differs", async () => {
    mockLoadState.mockReturnValue(makeBasicState());
    mockLoadInstructions.mockReturnValue("# New AGENTS.md");
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("# Old content");

    await status({ verbose: true });
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("out of date");
  });

  it("reports separate instructions without asking to run sync", async () => {
    mockLoadState.mockReturnValue(makeBasicState());
    mockLoadInstructions.mockReturnValue("# Shared instructions");
    mockExistsSync.mockReturnValue(false);
    vi.mocked(inspectInstructionsPath).mockReturnValueOnce("separate");

    await status({ verbose: true });
    const lines = vi.mocked(console.log).mock.calls.flat().join("\n");
    const instructions = lines.split("\n").find((line) => line.startsWith("Instructions"));
    expect(instructions).toContain("1 kept separate");
    expect(instructions).not.toContain("run `agentbrew sync`");
  });

  it("shows not deployed when target missing", async () => {
    mockLoadState.mockReturnValue(makeBasicState());
    mockLoadInstructions.mockReturnValue("# AGENTS.md");
    mockExistsSync.mockReturnValue(false);

    await status({ verbose: true });
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("not deployed");
  });

  it("reports up to date when deployed wraps template in markers (uses isInstructionsUpToDate)", async () => {
    // Real deployed files wrap the template in <!-- agentbrew:instructions:start --> markers and
    // append a managed rules section. A raw `deployed === content` check always sees these as
    // out-of-date; the status must use isInstructionsUpToDate so marker-wrapped + trailing user
    // content does not flag false-positive drift.
    mockLoadState.mockReturnValue(makeBasicState());
    mockLoadInstructions.mockReturnValue("# AGENTS.md\n\n## Body\ntemplate body");
    mockExistsSync.mockReturnValue(true);
    // Deployed file: template at start, followed by user content and managed rules block.
    // The mocked isInstructionsUpToDate returns true when deployed starts with content.trimEnd().
    mockReadFileSync.mockReturnValue(
      [
        "# AGENTS.md",
        "",
        "## Body",
        "template body",
        "",
        "<!-- agentbrew:start -->",
        "managed rules",
        "<!-- agentbrew:end -->",
      ].join("\n"),
    );

    await status({ verbose: true });
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("up to date");
    expect(calls).not.toContain("out of date");
  });

  it("skips instructions section when no source", async () => {
    mockLoadState.mockReturnValue(makeBasicState());
    mockLoadInstructions.mockReturnValue(undefined);
    mockExistsSync.mockReturnValue(false);

    await status({ verbose: true });
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).not.toContain("Instructions");
  });
});

describe("status --json", () => {
  it("outputs valid JSON when json option is true", async () => {
    mockLoadState.mockReturnValue({
      agents: [
        { name: "claude-code", detected: true, skillsDir: "x" },
        { name: "amp", detected: false, skillsDir: "y" },
      ],
      sources: [
        {
          url: "user/repo",
          type: "github",
          skillsInstalled: ["a"],
          availableItems: [
            { name: "a", description: "", type: "skill" as const },
            { name: "b", description: "", type: "skill" as const },
          ],
          addedAt: "2026-01-01",
        },
      ],
      mcpServers: [{ name: "pg", command: "npx", args: [], env: {}, source: "catalog" }],
      catalogVersion: "0.1.0",
    });
    await status({ json: true });
    const output = (console.log as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const data = JSON.parse(output);
    expect(data.agents).toHaveLength(2);
    expect(data.agents[0].detected).toBe(true);
    expect(data.mcpServers).toHaveLength(1);
    expect(data.sources[0].installed).toBe(1);
    expect(data.sources[0].available).toBe(2);
    expect(data.statePath).toBe("/mock/.config/agentbrew/state.yaml");
  });

  it("returns undefined from collectStatusData when not initialized", () => {
    mockLoadState.mockReturnValue(undefined);
    expect(collectStatusData()).toBeUndefined();
  });

  it("collectStatusData sends the setup hint to stderr when asked", () => {
    mockLoadState.mockReturnValue(undefined);
    expect(collectStatusData({ stderr: true })).toBeUndefined();
    expect(mockLoadState).toHaveBeenCalledWith({ stderr: true });
  });
});

describe("status skill name clashes", () => {
  const clashingState = () => ({
    agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
    sources: [
      {
        url: "obra/superpowers",
        type: "github" as const,
        skillsInstalled: ["writing-plans"],
        availableItems: [],
        addedAt: "2026-06-13",
      },
      {
        url: "fyodoriv/agentbrew",
        type: "github" as const,
        skillsInstalled: ["writing-plans"],
        availableItems: [],
        addedAt: "2026-10-16",
      },
    ],
    mcpServers: [],
    catalogVersion: "0.1.0",
  });

  it("names the clash, the winner, and the skipped source in compact status", async () => {
    mockLoadState.mockReturnValue(clashingState());
    await status();
    const out = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(out).toMatch(/Name clash:.*writing-plans.*fyodoriv\/agentbrew.*obra\/superpowers/);
  });

  it("names command and agent clashes too, in compact status and --json", async () => {
    const { commandNameClashes, agentNameClashes } = await import("./sync/name-clashes.js");
    vi.mocked(commandNameClashes).mockReturnValue([{ name: "review", owner: "team-b", skipped: ["team-a"] }]);
    vi.mocked(agentNameClashes).mockReturnValue([{ name: "planner", owner: "minsky", skipped: ["acme"] }]);
    mockLoadState.mockReturnValue(clashingState());
    await status();
    const out = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(out).toMatch(/Name clash:.*command review from team-b; skipped from team-a/);
    expect(out).toMatch(/Name clash:.*agent planner from minsky; skipped from acme/);

    vi.mocked(console.log).mockClear();
    await status({ json: true });
    const data = JSON.parse(vi.mocked(console.log).mock.calls[0]?.[0] as string);
    expect(data.commandNameClashes).toEqual([{ name: "review", owner: "team-b", skipped: ["team-a"] }]);
    expect(data.agentNameClashes).toEqual([{ name: "planner", owner: "minsky", skipped: ["acme"] }]);
    vi.mocked(commandNameClashes).mockReturnValue([]);
    vi.mocked(agentNameClashes).mockReturnValue([]);
  });

  it("includes the clash in status --json", async () => {
    mockLoadState.mockReturnValue(clashingState());
    await status({ json: true });
    const data = JSON.parse(vi.mocked(console.log).mock.calls[0]?.[0] as string);
    expect(data.skillNameClashes).toEqual([
      { skill: "writing-plans", owner: "fyodoriv/agentbrew", skipped: ["obra/superpowers"] },
    ]);
  });
});

describe("status outdated pins in unmanaged agents", () => {
  it("names the pin, the agent, and the exact edit in compact status", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    vi.mocked(outdatedPinsInUnmanagedAgents).mockReturnValueOnce([
      {
        path: "/Users/me/Library/Application Support/Code/User/mcp.json",
        agentName: "copilot",
        fixedCount: 0,
        findings: [{ path: "servers.tasks-mcp", from: "tasks-mcp@0.5.0", to: "tasks-mcp@0.10.2" }],
      },
    ]);
    await status();
    const out = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(out).toMatch(/Outdated pin:.*tasks-mcp@0\.5\.0 in copilot.*tasks-mcp@0\.10\.2.*perl -pi -e/);
  });
});

describe("getSourcesFreshness", () => {
  it("returns undefined for empty sources", () => {
    expect(getSourcesFreshness([])).toBeUndefined();
  });

  it("returns 'never fetched' when sources exist but none indexed", () => {
    expect(getSourcesFreshness([makeSource()])).toBe("never fetched");
  });

  it("returns 'fetched just now' for very recent index", () => {
    const source = makeSource({ indexedAt: new Date().toISOString() });
    expect(getSourcesFreshness([source])).toBe("fetched just now");
  });

  it("returns hours ago for older index", () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const source = makeSource({ indexedAt: twoHoursAgo });
    expect(getSourcesFreshness([source])).toBe("fetched 2h ago");
  });

  it("returns days ago for old index", () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const source = makeSource({ indexedAt: threeDaysAgo });
    expect(getSourcesFreshness([source])).toBe("fetched 3d ago");
  });

  it("uses most recent indexedAt across multiple sources", () => {
    const old = makeSource({
      url: "old/repo",
      indexedAt: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const recent = makeSource({ url: "new/repo", indexedAt: new Date().toISOString() });
    expect(getSourcesFreshness([old, recent])).toBe("fetched just now");
  });
});

describe("status sync errors section", () => {
  beforeEach(() => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(false);
  });

  it("shows a retained checkout as a warning in text and JSON until cleared", async () => {
    const source = makeSource({ url: "example/fixture", skippedCheckoutId: "fixture-checkout" });
    mockLoadState.mockReturnValue({ agents: [], sources: [source], mcpServers: [], catalogVersion: "0.1.0" });
    mockLoadSyncErrors.mockReturnValue({ lastSyncAt: new Date().toISOString(), errors: [] });

    await status();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(
      'Source lease needs verification for "example/fixture". Checkout ID fixture-checkout.',
    );
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("source-lease-recovery.md");
    await status({ json: true });
    const skipped = JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]));
    expect(skipped.sourceWarnings).toEqual([
      {
        source: "example/fixture",
        checkoutId: "fixture-checkout",
        recoveryUrl: expect.stringContaining("source-lease-recovery.md"),
      },
    ]);
    expect(skipped).not.toHaveProperty("syncErrors");

    delete source.skippedCheckoutId;
    await status({ json: true });
    expect(JSON.parse(String(vi.mocked(console.log).mock.lastCall?.[0]))).not.toHaveProperty("sourceWarnings");
  });

  it("shows sync errors when errors exist", async () => {
    mockLoadSyncErrors.mockReturnValue({
      lastSyncAt: new Date().toISOString(),
      errors: [
        { module: "mcp-sync", message: "failed to write config", timestamp: new Date().toISOString(), code: "ERR" },
        { module: "skills-sync", message: "permission denied", timestamp: new Date().toISOString(), code: "ERR" },
      ],
    });

    await status({ verbose: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("Sync Errors");
    expect(calls).toContain("failed to write config");
  });

  it("shows last sync info with no errors when error log is clean", async () => {
    mockLoadSyncErrors.mockReturnValue({
      lastSyncAt: new Date().toISOString(),
      errors: [],
    });

    await status({ verbose: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("Last Sync");
    expect(calls).toContain("no errors");
  });

  it("shows drift repair active only when the scheduler ran recently", async () => {
    mockLoadSyncErrors.mockReturnValue(undefined);
    mockProbeAutoRepairHealth.mockReturnValue({
      backend: "launchagent",
      state: "active",
      loaded: true,
      lastRunAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    });

    await status({ verbose: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("Drift Repair");
    expect(calls).toContain("✓ active");
    expect(calls).toContain("last ran 5m ago");
  });

  it.each([
    ["verbose", { verbose: true }],
    ["compact", {}],
  ])("does not claim auto-repair is active when the LaunchAgent is not loaded (%s)", async (_label, options) => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockLoadSyncErrors.mockReturnValue(undefined);
    mockProbeAutoRepairHealth.mockReturnValue({ backend: "launchagent", state: "not-loaded", loaded: false });

    await status(options);

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("not running");
    expect(calls).toContain("agentbrew auto-sync install");
    expect(calls).not.toMatch(/Auto-repair:\s+\S*active|✓ active/u);
  });
});

describe("status instructions catch branch", () => {
  it("counts not deployed when readFileSync throws for a target", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockLoadInstructions.mockReturnValue("# Instructions content");
    mockExistsSync.mockImplementation((path) => {
      // Return true for the target rulesFile so the code tries to read it
      return typeof path === "string" && path.includes("mock-target");
    });
    mockReadFileSync.mockImplementation(() => {
      throw new Error("permission denied");
    });

    await status({ verbose: true });
    // Should not throw — the catch branch counts as notDeployed
  });
});

describe("status collectStatusData with sync errors", () => {
  it("includes syncErrors in status data when errors exist", () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockLoadSyncErrors.mockReturnValue({
      lastSyncAt: new Date().toISOString(),
      errors: [{ module: "mcp-sync", message: "oops", timestamp: new Date().toISOString(), code: "ERR" }],
    });

    const data = collectStatusData();

    expect(data?.syncErrors).toHaveLength(1);
    expect(data?.syncErrors?.[0].message).toBe("oops");
  });
});

describe("status collectStatusData instructions readFileSync catch branch (line 92)", () => {
  it("counts notDeployed when readFileSync throws for a deployed target path", () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockLoadInstructions.mockReturnValue("# source content");
    // Return true so the code enters the read branch (not the notDeployed++ continue path)
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => {
      throw new Error("permission denied");
    });

    const data = collectStatusData();

    // notDeployed should be positive — the catch branch incremented it
    expect(data?.instructions?.notDeployed).toBeGreaterThan(0);
  });

  it("counts outOfDate when readFileSync returns content different from source", () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockLoadInstructions.mockReturnValue("# new content");
    // Return true so the code enters the read branch
    mockExistsSync.mockReturnValue(true);
    // Return stale content so deployed !== content triggers outOfDate++
    mockReadFileSync.mockReturnValue("# old content");

    const data = collectStatusData();

    expect(data?.instructions?.outOfDate).toBeGreaterThan(0);
  });
});

describe("status commands (none) path (line 207)", () => {
  it("logs (none) when commands dir exists but contains no .md files", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockImplementation((path) => String(path).includes("agentbrew/commands"));
    // Return only non-.md files so commandFiles is empty
    mockReaddirSync.mockImplementation((() => ["README.txt", "config.yaml"]) as unknown as typeof readdirSync);

    await status({ verbose: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("(none)");
  });
});

describe("status instructions readFileSync catch branch in status() (line 236)", () => {
  it("counts notDeployed when readFileSync throws inside status() instructions loop", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockLoadInstructions.mockReturnValue("# Instructions content");
    // Return true so the code enters the try-read branch instead of the notDeployed++ continue path
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => {
      throw new Error("permission denied");
    });

    await status({ verbose: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    // The catch increments notDeployed — the summary line should contain "not deployed"
    expect(calls).toContain("not deployed");
  });
});

describe("status sync errors overflow path (line 262)", () => {
  it("logs '... and N more' when more than 10 sync errors exist", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(false);

    const manyErrors = Array.from({ length: 12 }, (_, index) => ({
      module: "mcp-sync",
      message: `error ${index}`,
      timestamp: new Date().toISOString(),
      code: "ERR",
    }));
    mockLoadSyncErrors.mockReturnValue({
      lastSyncAt: new Date().toISOString(),
      errors: manyErrors,
    });

    await status({ verbose: true });

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("... and 2 more");
  });

  it("shows no-Agentfile hint when no project Agentfile exists", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(false);

    await status();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("no Agentfile");
    expect(calls).toContain("agentfile-init");
  });

  it("shows global Agentfile path when it exists", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockImplementation((p) => String(p).includes("Agentfile.yaml") && String(p).includes(".config"));

    await status();

    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("Agentfile:");
    expect(calls).toContain("(global)");
  });

  it("shows 'no errors' on the Last Sync line when error log exists with no errors", async () => {
    // Sub-issue 1 of `sync-idempotent-and-complete`: the compact line used to
    // say "clean" which made users conflate "the sync command exited 0" with
    // "no problems remain on this machine". The Drift line right below could
    // legitimately report N issues at the same time. "no errors" matches
    // what's actually being measured (the saved error log) and mirrors the
    // verbose-mode wording, so the user no longer reads them as contradictory.
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockLoadSyncErrors.mockReturnValue({
      lastSyncAt: new Date().toISOString(),
      errors: [],
    });

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("Last Sync");
    expect(calls).toContain("no errors");
    // Old wording must be gone — it implied "clean = no problems" which the
    // Drift line on the same screen often contradicts.
    expect(calls).not.toMatch(/Last Sync:\s+\S*\s*clean\b/);
  });

  it("shows error count when sync errors exist", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockLoadSyncErrors.mockReturnValue({
      lastSyncAt: new Date().toISOString(),
      errors: [{ message: "write failed", module: "mcp-sync", timestamp: new Date().toISOString(), code: "EACCES" }],
    });

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("1 error(s)");
  });
});

describe("status — unconfigured agents hint", () => {
  it("shows hint in compact mode when detected agent has missing config", async () => {
    mockLoadState.mockReturnValue({
      agents: [
        { name: "claude-code", detected: true, skillsDir: "~/.claude/skills", mcpConfig: "~/.claude.json" },
        {
          name: "kiro",
          detected: true,
          skillsDir: "~/.kiro/skills",
          mcpConfig: "~/.kiro/settings/mcp.json",
        },
      ],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    // existsSync defaults to false — all config files "missing"

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("Needs setup");
    expect(calls).toContain("open the app once");
  });

  it("shows hint in verbose mode with per-agent config paths", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "kiro", detected: true, skillsDir: "~/.kiro/skills", mcpConfig: "~/.kiro/settings/mcp.json" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    await status({ verbose: true });

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).toContain("Needs setup");
    expect(calls).toContain("kiro");
  });

  it("does not show hint when all config files exist", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "claude-code", detected: true, skillsDir: "~/.claude/skills", mcpConfig: "~/.claude.json" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    // Make all existsSync calls return true
    mockExistsSync.mockReturnValue(true);

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).not.toContain("Needs setup");
  });

  it("does not show hint for agents without mcpConfig defined", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "augment", detected: true, skillsDir: "~/.augment/skills" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    await status();

    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(calls).not.toContain("Needs setup");
  });
});

describe("status agent runtime warnings", () => {
  it("shows missing Codex binaries in compact, verbose, and JSON status", async () => {
    const { inspectAgentRuntime } = await import("./core/agent-runtime.js");
    vi.mocked(inspectAgentRuntime).mockImplementation((name) =>
      name === "codex" ? { agent: "codex", binary: "codex", available: false } : undefined,
    );
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: true, skillsDir: "~/.codex/skills" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    for (const options of [{}, { verbose: true }]) {
      vi.mocked(console.log).mockClear();
      await status(options);
      expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("codex — binary missing from PATH");
    }
    expect(collectStatusData()?.agentRuntime).toEqual([{ agent: "codex", binary: "codex", available: false }]);
    vi.mocked(inspectAgentRuntime).mockReturnValue(undefined);
  });
});

describe("status Orca host", () => {
  const state = { agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" };
  const registration = { source: "user", command: "tool", args: [], env: {} };
  const orcaHost = {
    version: "1.4.287",
    inSession: true,
    appPath: "/Applications/Orca.app",
    userDataPath: "/home/user/Library/Application Support/orca",
    codexHomes: {
      system: { path: "/home/user/.codex", exists: true },
      orca: { path: "/home/user/Library/Application Support/orca/codex-runtime-home/home", exists: true },
    },
    warnings: [],
  };

  it("shows the Orca version and both Codex homes in compact and verbose status", async () => {
    const { detectOrcaHost } = await import("./core/hosts.js");
    mockLoadState.mockReturnValue({ ...state, mcpServers: [{ ...registration, name: "agentbrew-only" }] });
    for (const options of [{}, { verbose: true }]) {
      vi.mocked(detectOrcaHost).mockReturnValueOnce(orcaHost);
      vi.mocked(console.log).mockClear();
      await mockReadFileSync.withImplementation(
        (path) =>
          path === join(orcaHost.userDataPath, "mcp-servers", ".orca", "bot-tools.json")
            ? '{"servers":[{"name":"orca-only"}]}'
            : "",
        () => status(options),
      );
      const output = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
      expect(output).toContain("Host:         Orca 1.4.287 (in an Orca session)");
      expect(output).toContain("Codex home (system) /home/user/.codex");
      expect(output).toContain("Codex home (Orca) /home/user/Library/Application Support/orca/codex-runtime-home/home");
      expect(output).not.toContain("Duplicate server names:");
      expect(output).not.toContain("validate bot-tools.json");
    }
  });

  it.each([{}, { verbose: true }])("warns once about each Orca MCP overlap in %j status", async (options) => {
    const { detectOrcaHost } = await import("./core/hosts.js");
    vi.mocked(detectOrcaHost).mockReturnValueOnce(orcaHost);
    mockLoadState.mockReturnValue({
      ...state,
      mcpServers: [
        { ...registration, name: "playwright" },
        { ...registration, name: "memory", url: "https://example.com/agentbrew-memory" },
      ],
    });
    await mockReadFileSync.withImplementation(
      (path) =>
        path === join(orcaHost.userDataPath, "mcp-servers", ".orca", "bot-tools.json")
          ? JSON.stringify({
              servers: [
                { name: "playwright", command: "fixture-command" },
                {
                  name: "memory",
                  url: "https://example.com/fixture-endpoint",
                  headers: { Authorization: "fixture-secret" },
                },
                { name: "memory", command: "fixture-command" },
                { name: "orca-only" },
              ],
            })
          : "",
      () => status(options),
    );

    const lines = vi.mocked(console.log).mock.calls.map((args) => stripVTControlCharacters(args.join(" ")));
    expect(lines.filter((line) => line.includes("Duplicate server names:"))).toEqual([
      expect.stringContaining('Duplicate server names: "memory", "playwright".'),
    ]);
    expect(lines.join("\n")).toContain("Keep Agentbrew as the shared memory source.");
    expect(lines.join("\n")).toContain("agentbrew status --ci");
    expect(lines.join("\n")).not.toMatch(/fixture-(secret|command|endpoint)|orca-only/);
  });

  it("prints no host line when Orca is absent", async () => {
    mockLoadState.mockReturnValue(state);
    await status();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain("Host:");
  });
});

describe("status unmanaged skill reporting", () => {
  it("reports unmanaged folders with their agent and source path", async () => {
    const { unmanagedAgentSkills } = await import("./core/agent-runtime.js");
    vi.mocked(unmanagedAgentSkills).mockReturnValue(["travel"]);
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: true, skillsDir: "~/.codex/skills" }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    await status();
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("codex has unmanaged skill folders: travel");
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("source outside agent directories");
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain(
      "adopt ~/.codex/skills as a local source",
    );
    expect(collectStatusData()?.unmanagedSkills).toEqual([
      { agent: "codex", directory: "~/.codex/skills", names: ["travel"] },
    ]);
    vi.mocked(unmanagedAgentSkills).mockReturnValue([]);
  });
});

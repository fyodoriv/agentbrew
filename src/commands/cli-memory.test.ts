import type { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeFinding } from "../core/events.js";

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { ...actual, mkdirSync: vi.fn(), writeFileSync: vi.fn(), writeSync: vi.fn() };
});

vi.mock("../state.js", () => ({
  loadState: vi.fn(() => ({
    agents: [],
    catalogVersion: "0.3.0",
    memory: { packPaths: [] },
  })),
  requireState: vi.fn(() => ({
    agents: [],
    catalogVersion: "0.3.0",
    mcpServers: [],
  })),
  saveState: vi.fn(),
}));

vi.mock("../memory/backup.js", async (original) => {
  const actual = await original<typeof import("../memory/backup.js")>();
  return {
    ...actual,
    rotateMemoryBackup: vi.fn(() => ({ ok: true, path: "/fixture/backup.db" })),
    verifySqliteBackup: vi.fn(actual.verifySqliteBackup),
    writeMemoryBackup: vi.fn(actual.writeMemoryBackup),
  };
});

vi.mock("../memory/db-guard.js", () => ({
  MEMORY_DB_BUSY: "database busy",
  acquireMemoryDbLock: vi.fn(() => () => {}),
  memoryDbBlockReason: vi.fn(() => undefined),
}));

vi.mock("../memory/enable.js", () => ({
  enableMemory: vi.fn(() => ({ enabled: true, launchAgent: { installed: false } })),
  disableMemory: vi.fn(),
  removeMemoryProfileCopy: vi.fn(),
  isMemoryEnabled: vi.fn(() => false),
  getMemoryPackSearchPaths: vi.fn((_state, extra) => extra),
}));

vi.mock("../memory/health.js", () => ({
  buildMemoryStatusJson: vi.fn(() => ({
    mcpUrl: "http://127.0.0.1:18765/mcp",
    dbPath: "/tmp/db",
    backupsDir: "/tmp/backups",
    newestBackup: null,
    dbExists: false,
    projectMemorySync: { stores: 1, stale: 0, status: "ok" },
  })),
  runMemoryDoctor: vi.fn(async () => ({ ok: true, checks: [] })),
  runMemoryReadinessDoctor: vi.fn(async () => ({
    ok: true,
    checks: [
      { name: "mcp_initialize", ok: true },
      { name: "mcp_tools_list", ok: true },
      { name: "bootstrap_profile", ok: true },
    ],
  })),
}));

vi.mock("../memory/launchagent.js", () => ({
  installMemoryLaunchAgents: vi.fn(() => ({ installed: false, changed: false })),
  isMemoryLaunchAgentInstalled: vi.fn(() => false),
  kickstartMemoryDaemon: vi.fn(),
  memoryLaunchAgentSupported: vi.fn(() => false),
  newestPreUpgradeRestore: vi.fn(),
}));

vi.mock("../memory/mcp-client.js", () => ({
  buildMemoryTransportReport: vi.fn(async () => ({
    endpoint: { url: "http://127.0.0.1:18765/mcp", loopbackOnly: true },
    availability: { ok: true, detail: "discovered 1 tools" },
    session: { detail: "legacy session" },
    origin: { policy: "unknown" },
    unauthenticatedAccess: { accepted: true },
    primaryAgents: [],
  })),
  createFetchMemoryMcpClient: vi.fn(),
  mcpBootstrapProfileHealthy: vi.fn(async () => true),
  probeMemoryToolsList: vi.fn(async () => ({ ok: true, attempts: 1, detail: "discovered 1 tools" })),
  waitForMemoryMcpHealthy: vi.fn(async () => true),
}));

vi.mock("../memory/pack-reconcile.js", () => ({
  discoverPacks: vi.fn(() => []),
  reconcileInstalledPack: vi.fn(async () => ({ packId: "x", actions: [], applied: true })),
  resolvePackDir: vi.fn(),
  uninstallPack: vi.fn(async () => ({ deleted: 0, dryRun: true })),
}));

vi.mock("../memory/project-sync.js", () => ({
  checkProjectMemorySync: vi.fn(() => ({ stores: 1, stale: 0, status: "ok" })),
  forgetAllMissingProjectMemoryStores: vi.fn((options: { beforeRemove?: (list: unknown) => void }) => {
    const list = { missing: ["-proj-beta"], otherRoots: [{ folder: "-tmp-x", root: "/tmp/x" }], busy: [] };
    options.beforeRemove?.(list);
    return list;
  }),
  forgetMissingProjectMemoryStore: vi.fn(),
  syncClaudeProjectMemories: vi.fn(async () => ({
    stores: 1,
    synced: 1,
    skipped: 0,
    unchanged: 0,
    status: "ok",
    results: [{ slug: "example", files: 2, status: "synced", chunksStored: 3 }],
  })),
}));

vi.mock("../memory/invoke.js", () => ({
  invokeMemory: vi.fn(() => ({ ok: true, status: 0, stdout: "", stderr: "" })),
  invokeMemoryMaintenance: vi.fn(() => ({ ok: true, status: 0, stdout: "", stderr: "", command: "memory maintain" })),
}));

import { existsSync, mkdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { rotateMemoryBackup, verifySqliteBackup, writeMemoryBackup } from "../memory/backup.js";
import { enableMemory, removeMemoryProfileCopy } from "../memory/enable.js";
import { runMemoryDoctor } from "../memory/health.js";
import { invokeMemoryMaintenance } from "../memory/invoke.js";
import { installMemoryLaunchAgents, kickstartMemoryDaemon, memoryLaunchAgentSupported } from "../memory/launchagent.js";
import { probeMemoryToolsList } from "../memory/mcp-client.js";
import { memoryMaintainMarkerPath } from "../memory/paths.js";
import {
  checkProjectMemorySync,
  forgetAllMissingProjectMemoryStores,
  forgetMissingProjectMemoryStore,
  syncClaudeProjectMemories,
} from "../memory/project-sync.js";
import { missingFoldersAdvice, waitingCleanupLine } from "../memory/project-sync-rows.js";
import { requireState, saveState } from "../state.js";
import { registerMemoryCommands } from "./cli-memory.js";
import { buildTestProgram } from "./test-program.js";

const buildProgram = (): Command => buildTestProgram((p) => registerMemoryCommands(p));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  process.exitCode = undefined;
});

afterEach(() => vi.unstubAllEnvs());

it("rejects unsupported deep maintenance before running it (#2354)", async () => {
  await expect(buildProgram().parseAsync(["node", "test", "memory", "maintain", "--deep"])).rejects.toThrow(
    "unknown option '--deep'",
  );
  expect(invokeMemoryMaintenance).not.toHaveBeenCalled();
});

describe("memory maintain with another installed pin (#2494)", () => {
  it.each([
    ["the scheduled job ends cleanly", "1", undefined],
    ["a person gets exit 1", "0", 1],
  ])("skips the backup and the marker: %s", async (_label, trace, exitCode) => {
    vi.stubEnv("AGENTBREW_MEMORY_MAINTENANCE_TRACE", trace);
    vi.mocked(invokeMemoryMaintenance).mockReturnValueOnce({
      ok: false,
      status: null,
      stdout: "",
      stderr: "Next: run `agentbrew sync`",
      command: "maintain",
      blocked: true,
    });

    await buildProgram().parseAsync(["node", "test", "memory", "maintain"]);

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("agentbrew sync"));
    expect(rotateMemoryBackup).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(exitCode);
  });
});

describe("memory maintenance stage logging", () => {
  it.each([
    ["success", true, true, 1, ["upstream", "backup", "success-marker", "complete"]],
    ["upstream failure", false, true, 1, ["upstream", "upstream-failed"]],
    ["backup failure", true, false, 1, ["upstream", "backup", "backup-failed"]],
    ["manual with logging off", true, true, 0, []],
  ] as const)("records fixed milestones for %s", async (_, upstreamOk, backupOk, trace, expected) => {
    vi.stubEnv("AGENTBREW_MEMORY_MAINTENANCE_TRACE", trace ? "1" : undefined);
    const operations: string[] = [];
    vi.mocked(writeSync).mockImplementation((fd, content) => {
      expect(fd).toBe(2);
      const marker = /^agentbrew memory maintain pid=[0-9]+ stage=([a-z-]+)\n$/u.exec(String(content))?.[1];
      expect(marker).toBeDefined();
      operations.push(String(marker));
      return String(content).length;
    });
    vi.mocked(invokeMemoryMaintenance).mockImplementationOnce(() => {
      operations.push("call-upstream");
      return {
        ok: upstreamOk,
        status: upstreamOk ? 0 : 1,
        stdout: "synthetic stdout",
        stderr: upstreamOk ? "" : "synthetic stderr",
        command: "check-db",
      };
    });
    if (upstreamOk) {
      vi.mocked(rotateMemoryBackup).mockImplementationOnce(() => {
        operations.push("call-backup");
        return backupOk
          ? { ok: true, path: "/fixture/backup.db" }
          : { ok: false, path: null, error: "synthetic backup error" };
      });
      if (backupOk)
        vi.mocked(writeFileSync).mockImplementationOnce(() => {
          operations.push("call-success-marker");
        });
    }

    await buildProgram().parseAsync(["node", "test", "memory", "maintain", "--json"]);

    const stages = operations.filter((item) => !item.startsWith("call-"));
    expect(stages).toEqual(expected);
    expect(operations.filter((item) => item.startsWith("call-"))).toEqual([
      "call-upstream",
      ...(upstreamOk ? ["call-backup"] : []),
      ...(upstreamOk && backupOk ? ["call-success-marker"] : []),
    ]);
    for (const stage of ["upstream", "backup", "success-marker"]) {
      if (stages.includes(stage)) expect(operations.indexOf(stage)).toBeLessThan(operations.indexOf(`call-${stage}`));
    }
    const json = vi.mocked(console.log).mock.calls.at(-1)?.[0];
    expect(JSON.parse(String(json)).ok).toBe(upstreamOk && backupOk);
    expect(String(json)).not.toContain("stage=");
  });

  it("preserves maintenance when standard error is unavailable", async () => {
    vi.stubEnv("AGENTBREW_MEMORY_MAINTENANCE_TRACE", "1");
    vi.mocked(writeSync).mockImplementation(() => {
      throw new Error("synthetic missing stderr");
    });
    await buildProgram().parseAsync(["node", "test", "memory", "maintain", "--json"]);
    expect(invokeMemoryMaintenance).toHaveBeenCalledOnce();
    expect(rotateMemoryBackup).toHaveBeenCalledOnce();
    expect(writeFileSync).toHaveBeenCalledOnce();
  });
});

describe("memory maintenance success marker", () => {
  it.each([
    "maintain",
    "fix",
  ] as const)("creates the parent folder before writing the marker in %s", async (subcommand) => {
    const marker = memoryMaintainMarkerPath();
    await buildProgram().parseAsync(["node", "test", "memory", subcommand, "--json"]);

    expect(mkdirSync).toHaveBeenCalledWith(dirname(marker), { recursive: true });
    expect(writeFileSync).toHaveBeenCalledWith(marker, expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*\n$/), "utf-8");
    expect(vi.mocked(mkdirSync).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(writeFileSync).mock.invocationCallOrder[0] ?? 0,
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("writes the marker when the scratch HOME has no ~/.local/state folder", async () => {
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const marker = memoryMaintainMarkerPath();
    expect(marker.startsWith(homedir())).toBe(true);
    expect(existsSync(dirname(marker))).toBe(false);
    vi.mocked(mkdirSync).mockImplementation(actualFs.mkdirSync);
    vi.mocked(writeFileSync).mockImplementation(actualFs.writeFileSync);
    try {
      await buildProgram().parseAsync(["node", "test", "memory", "maintain", "--json"]);

      expect(process.exitCode).toBeUndefined();
      expect(existsSync(marker)).toBe(true);
      expect(actualFs.readFileSync(marker, "utf-8")).toMatch(/^\d{4}-\d{2}-\d{2}T.*\n$/);
    } finally {
      rmSync(dirname(marker), { recursive: true, force: true });
      vi.mocked(mkdirSync).mockReset();
      vi.mocked(writeFileSync).mockReset();
    }
  });
});

describe("memory command exit codes", () => {
  it("exits 1 from maintain --json when maintenance fails, and still prints the JSON", async () => {
    vi.mocked(invokeMemoryMaintenance).mockReturnValueOnce({
      ok: false,
      status: 1,
      stdout: "",
      stderr: "synthetic memory failure",
      command: "memory maintain",
    });
    await buildProgram().parseAsync(["node", "test", "memory", "maintain", "--json"]);
    const json = vi.mocked(console.log).mock.calls.at(-1)?.[0];
    expect(JSON.parse(String(json))).toMatchObject({ ok: false, stderr: "synthetic memory failure" });
    expect(process.exitCode).toBe(1);
  });

  it("exits 0 from maintain --json when maintenance succeeds", async () => {
    await buildProgram().parseAsync(["node", "test", "memory", "maintain", "--json"]);
    const json = vi.mocked(console.log).mock.calls.at(-1)?.[0];
    expect(JSON.parse(String(json)).ok).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    [[]],
    [["--json"]],
  ] as const)("exits 1 from backup %j and names the file when verification fails", async (flags) => {
    vi.mocked(writeMemoryBackup).mockReturnValueOnce("/fixture/backups/bad.db");
    vi.mocked(verifySqliteBackup).mockReturnValueOnce({ ok: false });
    await buildProgram().parseAsync(["node", "test", "memory", "backup", ...flags]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("/fixture/backups/bad.db"));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Backup written"));
    if (flags.length > 0) {
      const json = vi.mocked(console.log).mock.calls.at(-1)?.[0];
      expect(JSON.parse(String(json))).toMatchObject({ ok: false, dest: "/fixture/backups/bad.db" });
    }
    expect(process.exitCode).toBe(1);
  });

  it("exits 0 from backup when verification passes", async () => {
    vi.mocked(writeMemoryBackup).mockReturnValueOnce("/fixture/backups/good.db");
    vi.mocked(verifySqliteBackup).mockReturnValueOnce({ ok: true, activeCount: 3 });
    await buildProgram().parseAsync(["node", "test", "memory", "backup"]);
    expect(console.log).toHaveBeenCalledWith("Backup written: /fixture/backups/good.db (3 active rows)");
    expect(process.exitCode).toBeUndefined();
  });
});

describe("registerMemoryCommands", () => {
  it("removes the saved profile only after the off setting is saved", async () => {
    await buildProgram().parseAsync(["node", "test", "memory", "disable"]);
    // A start hook checks the saved setting before it writes the copy.
    expect(vi.mocked(removeMemoryProfileCopy).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(saveState).mock.invocationCallOrder.at(-1) as number,
    );
  });

  it("does not save or claim enablement when an upgrade is refused", async () => {
    vi.mocked(enableMemory).mockReturnValueOnce({
      enabled: false,
      launchAgent: { installed: false, upgradeBlocked: true, reason: "protected backup required" },
    });
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "enable"]);
    expect(saveState).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Memory enabled"));
    expect(console.error).toHaveBeenCalledWith("protected backup required");
    expect(process.exitCode).toBe(1);
  });

  it("passes --adopt-existing to enable", async () => {
    await buildProgram().parseAsync(["node", "test", "memory", "enable", "--adopt-existing"]);
    expect(enableMemory).toHaveBeenCalledWith(expect.anything(), { adoptExisting: true });
  });

  it("exits 1 and prints the launchctl error when the daemon did not load (#2015)", async () => {
    vi.mocked(enableMemory).mockReturnValueOnce({
      enabled: true,
      launchAgent: {
        installed: true,
        daemonLoaded: false,
        daemonLoadError: "Load failed: 5: Input/output error",
        daemonEnableCommand: "launchctl enable gui/501/com.agentbrew.mcp-memory",
      },
    });
    await buildProgram().parseAsync(["node", "test", "memory", "enable"]);
    expect(saveState).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalledWith("LaunchAgent installed (macOS).");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Load failed: 5: Input/output error"));
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("launchctl enable gui/501/com.agentbrew.mcp-memory"),
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("State is saved as enabled"));
    expect(process.exitCode).toBe(1);
  });

  it("returns an initialization error as JSON before enabling memory", async () => {
    vi.mocked(requireState).mockReturnValueOnce(undefined);
    await buildProgram().parseAsync(["node", "test", "memory", "enable", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(requireState).toHaveBeenCalledWith({ quiet: true });
    expect(JSON.parse(vi.mocked(console.log).mock.calls.flat().join(""))).toMatchObject({
      error: expect.stringContaining("agentbrew init"),
    });
    expect(enableMemory).not.toHaveBeenCalled();
    expect(saveState).not.toHaveBeenCalled();
  });

  it("exits 1 with the load error in JSON when the daemon did not load", async () => {
    vi.mocked(enableMemory).mockReturnValueOnce({
      enabled: true,
      launchAgent: { installed: true, daemonLoaded: false, daemonLoadError: "Load failed: 5: Input/output error" },
    });
    await buildProgram().parseAsync(["node", "test", "memory", "enable", "--json"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"daemonLoadError"'));
    expect(process.exitCode).toBe(1);
  });

  it("reports an installed LaunchAgent and exits 0 when the daemon loaded", async () => {
    vi.mocked(enableMemory).mockReturnValueOnce({
      enabled: true,
      launchAgent: { installed: true, daemonLoaded: true },
    });
    await buildProgram().parseAsync(["node", "test", "memory", "enable"]);
    expect(console.log).toHaveBeenCalledWith("LaunchAgent installed (macOS).");
    expect(process.exitCode).toBeUndefined();
  });

  it("registers memory top-level command with pack subcommands", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "status", "--json"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"mcpUrl"'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"projectMemorySync"'));
  });

  it("registers memory pack list", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "pack", "list", "--json"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"packs"'));
  });

  it("verifies behavioral bootstrap during memory fix", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "fix", "--json"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"bootstrapHealthy": true'));
    expect(rotateMemoryBackup).toHaveBeenCalledOnce();
    expect(writeFileSync).toHaveBeenCalledWith(
      expect.stringContaining("memory-maintain.ok"),
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*\n$/),
      "utf-8",
    );
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    [[]],
    [["--json"]],
  ] as const)("exits 1 from memory fix %j without refreshing the marker when backup rotation fails", async (flags) => {
    vi.mocked(rotateMemoryBackup).mockReturnValueOnce({
      ok: false,
      path: null,
      error: "synthetic backup disk full",
    });
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "fix", ...flags]);

    expect(writeFileSync).not.toHaveBeenCalledWith(
      expect.stringContaining("memory-maintain.ok"),
      expect.any(String),
      expect.any(String),
    );
    if (flags.length > 0) {
      const json = vi.mocked(console.log).mock.calls.at(-1)?.[0];
      expect(JSON.parse(String(json))).toMatchObject({
        ok: false,
        maintainOk: false,
        stderr: expect.stringContaining("memory backup failed: synthetic backup disk full"),
        failureMessage: expect.stringContaining("memory backup failed: synthetic backup disk full"),
      });
    } else {
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("memory backup failed: synthetic backup disk full"),
      );
    }
    expect(process.exitCode).toBe(1);
  });

  it("skips backup rotation and the success marker during memory fix when upstream maintenance fails", async () => {
    vi.mocked(invokeMemoryMaintenance).mockReturnValueOnce({
      ok: false,
      status: 1,
      stdout: "",
      stderr: "synthetic schema failure",
      command: "check-db",
    });
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "fix", "--json"]);

    expect(rotateMemoryBackup).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalledWith(
      expect.stringContaining("memory-maintain.ok"),
      expect.any(String),
      expect.any(String),
    );
    expect(process.exitCode).toBe(1);
  });

  it("reports an unavailable daemon LaunchAgent even when an old daemon still responds", async () => {
    vi.mocked(memoryLaunchAgentSupported).mockReturnValue(true);
    vi.mocked(installMemoryLaunchAgents).mockReturnValue({
      installed: true,
      changed: false,
      daemonLoaded: false,
      maintainLoaded: true,
    });

    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "fix", "--json"]);

    const output = (console.log as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(output).toContain("memory daemon LaunchAgent unavailable");
    expect(process.exitCode).toBe(1);
  });

  it("does not kick-start a daemon after an upgrade is refused", async () => {
    vi.mocked(memoryLaunchAgentSupported).mockReturnValueOnce(true);
    vi.mocked(installMemoryLaunchAgents).mockReturnValueOnce({
      installed: false,
      upgradeBlocked: true,
      reason: "memory upgrade requires a protected backup",
    });
    vi.mocked(probeMemoryToolsList).mockResolvedValueOnce({
      ok: false,
      attempts: 3,
      failure: "timeout",
      detail: "MCP tools/list timed out after 5000ms",
    });
    const program = buildProgram();

    await program.parseAsync(["node", "test", "memory", "fix", "--json"]);

    expect(kickstartMemoryDaemon).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("memory upgrade requires a protected backup"));
    expect(process.exitCode).toBe(1);
  });

  it("prints successful cleanup advice in normal doctor output", async () => {
    const detail = `${waitingCleanupLine(1, 1)} ${missingFoldersAdvice(["beta"])}`;
    vi.mocked(runMemoryDoctor).mockResolvedValueOnce({
      ok: true,
      checks: [{ name: "project_memory_cleanup", ok: true, severity: "advisory", detail }],
    });
    await buildProgram().parseAsync(["node", "test", "memory", "doctor"]);
    expect(console.log).toHaveBeenCalledWith(`✓ project_memory_cleanup: ${detail}`);
  });

  it("reports an unhealthy memory doctor run as a finding", async () => {
    vi.mocked(runMemoryDoctor).mockResolvedValueOnce({ ok: false, checks: [] });
    takeFinding();
    const program = buildProgram();

    await program.parseAsync(["node", "test", "memory", "doctor", "--json"]);

    expect(process.exitCode).toBe(1);
    expect(takeFinding()).toBe(true);
  });

  it("supports the bounded startup readiness gate", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "doctor", "--ready", "--json"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"bootstrap_profile"'));
    expect(process.exitCode).toBeUndefined();
  });

  it("prints read-only transport compatibility evidence", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "transport-report", "--json"]);

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"loopbackOnly": true'));
    expect(process.exitCode).toBeUndefined();
  });

  it("syncs Claude project memories without exposing store paths", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", "--json"]);

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"chunksStored": 3'));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("directoryPath"));
    expect(process.exitCode).toBeUndefined();
  });

  it.each([false, true])("shows a copyable forget command and warning (JSON: %s)", async (json) => {
    vi.mocked(syncClaudeProjectMemories).mockResolvedValueOnce({
      stores: 1,
      synced: 0,
      skipped: 1,
      unchanged: 0,
      status: "degraded",
      results: [
        {
          slug: "proj-beta's notes",
          files: 0,
          status: "skipped",
          detail: "directory-missing",
          missingProjectFolder: "-proj-beta's notes",
        },
      ],
    });
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", ...(json ? ["--json"] : [])]);

    const command = "agentbrew memory sync-projects --forget-missing='-proj-beta'\\''s notes'";
    const warning = "The next sync can delete text that was also in the missing folder.";
    if (json) {
      const [output] = vi.mocked(console.log).mock.calls[0];
      expect(JSON.parse(output).results[0]).toMatchObject({ forgetCommand: command, forgetWarning: warning });
    } else {
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining(command));
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining(warning));
    }
  });

  it("warns in sync help that forgetting can affect shared text", () => {
    const sync = buildProgram()
      .commands.find((command) => command.name() === "memory")
      ?.commands.find((command) => command.name() === "sync-projects");
    expect(sync?.helpInformation().replace(/\s+/gu, " ")).toContain(
      "The next sync can delete text that was also in the missing folder.",
    );
  });

  it("reports degraded project-memory ingestion without failing the best-effort CLI", async () => {
    vi.mocked(syncClaudeProjectMemories).mockResolvedValueOnce({
      stores: 2,
      synced: 1,
      skipped: 1,
      unchanged: 0,
      status: "degraded",
      results: [
        { slug: "healthy", files: 1, status: "synced", chunksStored: 1 },
        { slug: "retry", files: 1, status: "skipped", detail: "daemon-unavailable" },
      ],
    });

    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", "--json"]);

    expect(process.exitCode).toBeUndefined();
  });

  it("exits nonzero with the tool text when memory_store reports a tool error", async () => {
    vi.mocked(syncClaudeProjectMemories).mockResolvedValueOnce({
      stores: 2,
      synced: 0,
      skipped: 2,
      unchanged: 0,
      status: "degraded",
      results: [
        {
          slug: "broken",
          files: 1,
          status: "skipped",
          detail: "tool-error",
          error: "memory_store failed: embedding model failed to load",
        },
        { slug: "pending", files: 1, status: "skipped", detail: "tool-error" },
      ],
    });

    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects"]);

    expect(console.log).toHaveBeenCalledWith(
      "memory-sync: broken — failed: memory_store failed: embedding model failed to load",
    );
    expect(console.log).toHaveBeenCalledWith("memory-sync: 0/2 stores synced (2 failed)");
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("pending — failed"));
    expect(process.exitCode).toBe(1);
  });

  it("explains blank and unreadable notes while keeping their filenames", async () => {
    vi.mocked(syncClaudeProjectMemories).mockResolvedValueOnce({
      stores: 1,
      synced: 0,
      skipped: 1,
      unchanged: 0,
      status: "degraded",
      results: [
        {
          slug: "alpha",
          files: 2,
          status: "skipped",
          detail: "not-saved",
          unsaved: ["a.md", "b.md"],
          unsavedReasons: { "a.md": "blank file, old rows kept", "b.md": "could not read file" },
        },
      ],
    });
    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("a.md (blank file, old rows kept)"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("b.md (could not read file)"));
  });

  it("checks project-memory freshness without ingesting", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", "--check"]);

    expect(console.log).toHaveBeenCalledWith("memory-sync: 1 stores up to date");
    expect(console.log).toHaveBeenCalledWith("memory-sync: offline freshness check (daemon health unchecked)");
    expect(syncClaudeProjectMemories).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("marks daemon health as unchecked in the JSON freshness report", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", "--check", "--json"]);

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"daemonHealth": "unchecked"'));
    expect(syncClaudeProjectMemories).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("forwards force to the canonical project-memory ingestion path", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", "--force", "--quiet"]);

    expect(syncClaudeProjectMemories).toHaveBeenCalledWith({ dryRun: undefined, force: true });
  });

  it("forgets the named missing project without running a sync", async () => {
    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", "--forget-missing=-proj-beta", "--json"]);

    expect(forgetMissingProjectMemoryStore).toHaveBeenCalledWith("-proj-beta");
    expect(syncClaudeProjectMemories).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ forgotten: true }, null, 2));
  });

  it.each(["--dry-run", "--check", "--force"])("rejects forgetting a missing project with %s", async (flag) => {
    const program = buildProgram();
    await expect(
      program.parseAsync(["node", "test", "memory", "sync-projects", "--forget-missing=-proj-beta", flag]),
    ).rejects.toMatchObject({ code: "commander.conflictingOption" });
    expect(forgetMissingProjectMemoryStore).not.toHaveBeenCalled();
  });

  it("shows cleanup waiting for the next sync after forget in --check", async () => {
    vi.mocked(checkProjectMemorySync).mockReturnValueOnce({ stores: 2, stale: 0, status: "ok", cleanupWaiting: 1 });
    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects", "--check"]);
    expect(console.log).toHaveBeenCalledWith("memory-sync: 1 saved, cleanup of old copies waits for the next sync.");
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("0 missing folders"));
  });

  it("reports waiting cleanup and recovery in offline JSON", async () => {
    vi.mocked(checkProjectMemorySync).mockReturnValueOnce({
      stores: 2,
      stale: 1,
      status: "drifted",
      cleanupWaiting: 1,
      missingFolders: ["beta"],
    });
    takeFinding();
    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects", "--check", "--json"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"cleanupWaiting": 1'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("--forget-missing='beta'"));
    takeFinding();
  });

  it("names the missing folder count and the command in --check", async () => {
    vi.mocked(checkProjectMemorySync).mockReturnValueOnce({
      stores: 2,
      stale: 1,
      status: "drifted",
      cleanupWaiting: 1,
      missingFolders: ["-proj-beta", "-proj-c", "-proj-d", "-proj-e"],
    });
    takeFinding();

    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects", "--check"]);

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("1 saved, cleanup of old copies waits for 4 missing folders"),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("missing project folders: 4"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("and 1 more"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("--forget-missing='-proj-beta'"));
    takeFinding();
  });

  it("forgets all missing folders with one command and lists them", async () => {
    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects", "--forget-all-missing", "--dry-run"]);

    expect(console.log).toHaveBeenCalledWith("memory-sync: would forget 1 missing project folders");
    expect(console.log).toHaveBeenCalledWith("memory-sync:   -proj-beta");
    expect(console.log).toHaveBeenCalledWith("memory-sync:   -tmp-x (root: /tmp/x)");
  });

  it.each([false, true])("passes --include-other-roots on only when given: %s", async (include) => {
    const flags = include ? ["--include-other-roots"] : [];
    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects", "--forget-all-missing", ...flags]);

    expect(forgetAllMissingProjectMemoryStores).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeOtherRoots: include ? true : undefined }),
    );
  });

  it.each(["busy", "daemon-unavailable"] as const)("prints recovery for a %s missing store", async (detail) => {
    vi.mocked(syncClaudeProjectMemories).mockResolvedValueOnce({
      stores: 1,
      synced: 0,
      skipped: 1,
      unchanged: 0,
      status: "degraded",
      results: [{ slug: "beta", files: 0, status: "skipped", detail, missingProjectFolder: "beta" }],
    });
    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects"]);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("agentbrew memory sync-projects --forget-missing='beta'"),
    );
  });

  it("names the missing folder and the command in a quiet run", async () => {
    vi.mocked(syncClaudeProjectMemories).mockResolvedValueOnce({
      stores: 2,
      synced: 1,
      cleanupWaiting: 1,
      skipped: 1,
      unchanged: 0,
      status: "degraded",
      results: [
        { slug: "alpha", files: 1, status: "synced", cleanupWaiting: true },
        {
          slug: "proj-beta",
          files: 0,
          status: "skipped",
          detail: "directory-missing",
          missingProjectFolder: "-proj-beta",
        },
      ],
    });

    await buildProgram().parseAsync(["node", "test", "memory", "sync-projects", "--quiet"]);

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("1 saved, cleanup of old copies waits for 1 missing folder"),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("--forget-missing='-proj-beta'"));
  });

  it("returns a nonzero exit code when project-memory freshness has drifted", async () => {
    vi.mocked(checkProjectMemorySync).mockReturnValueOnce({ stores: 2, stale: 1, status: "drifted" });
    takeFinding();

    const program = buildProgram();
    await program.parseAsync(["node", "test", "memory", "sync-projects", "--check"]);

    expect(console.log).toHaveBeenCalledWith("memory-sync: 1/2 stores need sync");
    expect(process.exitCode).toBe(1);
    expect(takeFinding()).toBe(true);
  });
});

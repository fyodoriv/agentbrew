import { describe, expect, it, vi } from "vitest";
import { MEMORY_PINNED_SPEC } from "./constants.js";
import { runMemoryDoctor, runMemoryReadinessDoctor } from "./health.js";
import { missingFoldersAdvice } from "./project-sync-rows.js";

describe("memory doctor", () => {
  it("treats disabled behavioral bootstrap as unhealthy", async () => {
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => false,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
    });

    expect(report.checks).toContainEqual({
      name: "bootstrap_profile",
      ok: false,
      detail: "disabled or unavailable",
    });
    expect(report.ok).toBe(false);
  });

  it("fails bootstrap_profile when the real client gets an unknown-tool answer", async () => {
    const { mcpBootstrapProfileHealthy } = await import("./mcp-client.js");
    // Upstream 12.9.0 answers a dropped tool with JSON text and no isError flag.
    const unknownTool = JSON.stringify({ error: "Unknown tool: get_bootstrap_profile" });
    const fetchImpl = async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: unknownTool }] } }),
        {
          status: 200,
        },
      );
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: () => mcpBootstrapProfileHealthy({ fetchImpl }),
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
    });

    expect(report.checks).toContainEqual({ name: "bootstrap_profile", ok: false, detail: "disabled or unavailable" });
    expect(report.ok).toBe(false);
  });

  it("names the server error when upstream hides a failed profile build", async () => {
    const { probeMemoryBootstrapProfile } = await import("./mcp-client.js");
    // Upstream 12.9.0 and 13.6.0 catch the error and answer with this text.
    const hidden = "=== BEHAVIORAL PROFILE (v1) ===\n\nNo data available yet.\n=== END PROFILE ===";
    const fetchImpl: typeof fetch = async (_url, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: hidden }] } });
    };
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: () => probeMemoryBootstrapProfile({ fetchImpl }),
      bootstrapServerError: () => "Unknown format code 'f' for object of type 'str'",
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
    });

    expect(report.checks).toContainEqual({
      name: "bootstrap_profile",
      ok: false,
      detail:
        "the memory server failed to build the profile: Unknown format code 'f' for object of type 'str'. A stored memory has a text confidence value where upstream expects a number. Next: run agentbrew memory repair-confidence",
    });
  });

  it("points at the log when the failed profile build left no error line", async () => {
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => ({ ok: false, reason: "profile-failed" }),
      bootstrapServerError: () => undefined,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
    });

    const check = report.checks.find((c) => c.name === "bootstrap_profile");
    expect(check?.detail).toContain("mcp-memory.err.log");
  });

  it("reports bootstrap profile health when the tool is enabled", async () => {
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => true,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
    });

    expect(report.checks).toContainEqual({
      name: "bootstrap_profile",
      ok: true,
      detail: "enabled",
    });
  });

  it("startup readiness does not depend on backup maintenance state", async () => {
    const report = await runMemoryReadinessDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => true,
      newestBackup: () => undefined,
    });

    expect(report.ok).toBe(true);
    expect(report.checks.map((check) => check.name)).toEqual(["mcp_initialize", "mcp_tools_list", "bootstrap_profile"]);
  });

  it("fails readiness when tools/list is empty or unavailable", async () => {
    const bootstrapHealthy = vi.fn(async () => true);
    const report = await runMemoryReadinessDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => false,
      bootstrapHealthy,
    });

    expect(report.ok).toBe(false);
    expect(report.checks).toContainEqual({
      name: "mcp_tools_list",
      ok: false,
      detail: "empty or unavailable",
    });
    expect(bootstrapHealthy).not.toHaveBeenCalled();
  });

  it.each([
    [
      { ok: false, attempts: 3, failure: "timeout", detail: "MCP tools/list timed out after 5000ms" },
      "timed out after 3 tries",
    ],
    [
      { ok: false, attempts: 3, failure: "empty", detail: "MCP tools/list returned an empty tool set" },
      "empty tool set",
    ],
  ] as const)("names why tools/list failed: %j", async (probe, detail) => {
    const report = await runMemoryReadinessDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => probe,
      bootstrapHealthy: async () => true,
    });

    const check = report.checks.find((candidate) => candidate.name === "mcp_tools_list");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain(detail);
  });

  const missing = ["-proj-beta"];
  const advice = missingFoldersAdvice(missing);
  it.each([
    {
      scenario: "waiting with a missing folder",
      sync: { cleanupWaiting: 1, missingFolders: missing },
      detail: `1 saved, cleanup of old copies waits for 1 missing folder. ${advice}`,
    },
    {
      scenario: "waiting without missing folders",
      sync: { cleanupWaiting: 1 },
      detail: "1 saved, cleanup of old copies waits for the next sync.",
    },
    { scenario: "missing folder only", sync: { missingFolders: missing }, detail: advice },
    { scenario: "nothing waiting or missing", sync: { cleanupWaiting: 0, missingFolders: [] }, detail: undefined },
  ])("keeps project cleanup advisory: $scenario", async ({ sync, detail }) => {
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => true,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
      projectSyncCheck: () => ({
        stores: 2,
        stale: 1,
        status: "drifted",
        ...sync,
      }),
      maintainMarkerPath: () => "/tmp/no-memory-maintain-marker",
    });

    expect(report.checks).toContainEqual({
      name: "project_memory_sync",
      ok: false,
      severity: "advisory",
      detail: "1/2 stores need sync",
    });
    expect(report.ok).toBe(true);
    const cleanup = report.checks.filter((check) => check.name === "project_memory_cleanup");
    expect(cleanup).toEqual(detail ? [{ name: "project_memory_cleanup", ok: true, severity: "advisory", detail }] : []);
    if (sync.missingFolders?.length) {
      expect(cleanup[0]?.detail).toContain("--forget-missing='-proj-beta'");
      expect(cleanup[0]?.detail).toContain("--forget-all-missing");
    }
  });

  it("treats an explicitly disabled maintenance scheduler differently from an unloaded one", async () => {
    const common = {
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => true,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
      projectSyncCheck: () => ({ stores: 0, stale: 0, status: "none" as const }),
      launchAgentSupported: () => true,
      maintainLaunchAgentStatus: () => ({ installed: true, loaded: false, disabled: true }),
    };

    const report = await runMemoryDoctor(common);
    expect(report.checks).toContainEqual({
      name: "maintain_launchagent",
      ok: true,
      detail: "explicitly disabled",
    });

    const unloaded = await runMemoryDoctor({
      ...common,
      maintainLaunchAgentStatus: () => ({ installed: true, loaded: false, disabled: false }),
    });
    expect(unloaded.checks).toContainEqual({
      name: "maintain_launchagent",
      ok: false,
      detail: "plist present but unloaded — run agentbrew memory fix",
    });
    expect(unloaded.ok).toBe(false);
  });

  it("fails maintain_marker as never succeeded when memory was enabled over a day ago without a marker", async () => {
    const now = new Date("2026-12-16T12:00:00.000Z");
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => true,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
      projectSyncCheck: () => ({ stores: 0, stale: 0, status: "none" }),
      maintainMarkerPath: () => "/tmp/no-memory-maintain-marker",
      memoryEnabledSince: () => now.getTime() - 25 * 60 * 60 * 1_000,
      now: () => now,
    });

    expect(report.checks).toContainEqual({
      name: "maintain_marker",
      ok: false,
      detail: "maintenance never succeeded — run agentbrew memory maintain",
    });
    expect(report.ok).toBe(false);
  });

  it("stays quiet on a missing marker within a day of enabling memory or when enablement time is unknown", async () => {
    const now = new Date("2026-12-16T12:00:00.000Z");
    const base = {
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => true,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
      projectSyncCheck: () => ({ stores: 0, stale: 0, status: "none" as const }),
      maintainMarkerPath: () => "/tmp/no-memory-maintain-marker",
      now: () => now,
    };

    const freshInstall = await runMemoryDoctor({
      ...base,
      memoryEnabledSince: () => now.getTime() - 23 * 60 * 60 * 1_000,
    });
    expect(freshInstall.checks.some((check) => check.name === "maintain_marker")).toBe(false);
    expect(freshInstall.ok).toBe(true);

    const disabledOrUnknown = await runMemoryDoctor({
      ...base,
      memoryEnabledSince: () => undefined,
    });
    expect(disabledOrUnknown.checks.some((check) => check.name === "maintain_marker")).toBe(false);
    expect(disabledOrUnknown.ok).toBe(true);
  });
});

describe("memory doctor package pin and round trip (#2494)", () => {
  const healthy = {
    mcpHealthy: async () => true,
    toolsListHealthy: async () => true,
    bootstrapHealthy: async () => true,
    checkDb: () => true,
    newestBackup: () => "/tmp/memory-backup.db",
    backupFresh: () => true,
    verifyBackup: () => true,
    launchAgentSupported: () => false,
  };

  it.each([
    ["mcp-memory-service[sqlite]==11.7.0", "agentbrew memory upgrade"],
    ["mcp-memory-service[sqlite]==99.0.0", "update agentbrew"],
    [null, "pin cannot be read"],
  ])("fails and names both pins for an installed pin of %s", async (pin, next) => {
    const report = await runMemoryDoctor({ ...healthy, installedPin: () => pin });
    const check = report.checks.find((entry) => entry.name === "package_pin");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain(MEMORY_PINNED_SPEC);
    expect(check?.detail).toContain(next);
    expect(report.ok).toBe(false);
  });

  it("passes the expected pin and writes no record unless asked", async () => {
    const report = await runMemoryDoctor({ ...healthy, installedPin: () => MEMORY_PINNED_SPEC });
    expect(report.checks).toContainEqual({ name: "package_pin", ok: true, detail: MEMORY_PINNED_SPEC });
    expect(report.checks.map((check) => check.name)).not.toContain("round_trip");
  });

  it("fails when the opt-in round trip fails", async () => {
    const report = await runMemoryDoctor({
      ...healthy,
      installedPin: () => undefined,
      roundTrip: async () => ({ ok: false, step: "store", detail: "synthetic failure" }),
    });
    expect(report.checks).toContainEqual({ name: "round_trip", ok: false, detail: "store failed: synthetic failure" });
    expect(report.ok).toBe(false);
  });

  it("names the pre-upgrade backup and the restore command without failing (#2494)", async () => {
    const report = await runMemoryDoctor({
      ...healthy,
      installedPin: () => undefined,
      preUpgradeRestore: () => ({ dbBackup: "/fixture/pre-upgrade-x.sqlite", command: "synthetic restore" }),
    });
    const check = report.checks.find((entry) => entry.name === "pre_upgrade_backup");
    expect(check).toMatchObject({ ok: true, severity: "advisory" });
    expect(check?.detail).toContain("/fixture/pre-upgrade-x.sqlite");
    expect(check?.detail).toContain("synthetic restore");
  });
});

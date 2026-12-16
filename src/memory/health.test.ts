import { describe, expect, it, vi } from "vitest";
import { runMemoryDoctor, runMemoryReadinessDoctor } from "./health.js";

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

  it("surfaces stale project-memory ingestion as advisory without failing daemon health", async () => {
    const report = await runMemoryDoctor({
      mcpHealthy: async () => true,
      toolsListHealthy: async () => true,
      bootstrapHealthy: async () => true,
      checkDb: () => true,
      newestBackup: () => "/tmp/memory-backup.db",
      backupFresh: () => true,
      verifyBackup: () => true,
      projectSyncCheck: () => ({ stores: 2, stale: 1, status: "drifted" }),
      maintainMarkerPath: () => "/tmp/no-memory-maintain-marker",
    });

    expect(report.checks).toContainEqual({
      name: "project_memory_sync",
      ok: false,
      severity: "advisory",
      detail: "1/2 stores need sync",
    });
    expect(report.checks.filter((check) => check.severity !== "advisory").every((check) => check.ok)).toBe(true);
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
});

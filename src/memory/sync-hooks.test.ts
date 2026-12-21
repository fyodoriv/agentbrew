import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentBrewState } from "../types.js";
import { rollbackMemoryDaemonUpgrade } from "./launchagent.js";
import { probeMemoryToolsList } from "./mcp-client.js";
import { prepareMemoryForMcpSync } from "./sync-hooks.js";

// Rollback talks to launchd; the tests only need to know it was asked.
vi.mock("./launchagent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./launchagent.js")>()),
  rollbackMemoryDaemonUpgrade: vi.fn(
    (backup: string, failure: string) => `${failure}; the previous memory job was restored from ${backup}`,
  ),
}));

function state(enabled: boolean): AgentBrewState {
  return {
    agents: [],
    catalogVersion: "0.3.0",
    memory: { enabled },
  };
}

describe("prepareMemoryForMcpSync", () => {
  it("does nothing when memory is disabled", async () => {
    const installLaunchAgents = vi.fn();
    await prepareMemoryForMcpSync(state(false), { installLaunchAgents });
    expect(installLaunchAgents).not.toHaveBeenCalled();
  });

  it("reconciles changed LaunchAgents and waits for the daemon", async () => {
    const waitUntilHealthy = vi.fn(async () => true);
    const kickstart = vi.fn();

    await prepareMemoryForMcpSync(state(true), {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({ installed: true, changed: true }),
      initializeHealthy: vi.fn(async () => false),
      waitUntilHealthy,
      kickstart,
    });

    expect(waitUntilHealthy).toHaveBeenCalledTimes(1);
    expect(kickstart).not.toHaveBeenCalled();
  });

  it("kickstarts an unchanged but unhealthy daemon and waits for recovery", async () => {
    const kickstart = vi.fn();
    const waitUntilHealthy = vi.fn(async () => true);

    await prepareMemoryForMcpSync(state(true), {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({ installed: true, changed: false }),
      initializeHealthy: vi.fn(async () => false),
      waitUntilHealthy,
      kickstart,
    });

    expect(kickstart).toHaveBeenCalledTimes(1);
    expect(waitUntilHealthy).toHaveBeenCalledTimes(1);
  });

  it("does not kick-start during a refused daemon upgrade", async () => {
    const kickstart = vi.fn();
    await expect(
      prepareMemoryForMcpSync(state(true), {
        launchAgentSupported: () => true,
        installLaunchAgents: () => ({
          installed: false,
          upgradeBlocked: true,
          reason: "memory upgrade requires a protected backup",
        }),
        initializeHealthy: vi.fn(async () => false),
        kickstart,
      }),
    ).rejects.toThrow("memory upgrade requires a protected backup");
    expect(kickstart).not.toHaveBeenCalled();
  });

  it("requires tools/list during unchanged-daemon readiness", async () => {
    const toolsListHealthy = vi.fn(async () => false);
    const kickstart = vi.fn();
    const waitUntilHealthy = vi.fn(async () => true);

    await prepareMemoryForMcpSync(state(true), {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({ installed: true, changed: false }),
      initializeHealthy: vi.fn(async () => true),
      toolsListHealthy,
      waitUntilHealthy,
      kickstart,
    });

    expect(toolsListHealthy).toHaveBeenCalledTimes(1);
    expect(kickstart).toHaveBeenCalledTimes(1);
    expect(waitUntilHealthy).toHaveBeenCalledTimes(1);
  });

  describe("after an upgrade restart", () => {
    const upgraded = {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({ installed: true, changed: true, upgradeBackup: "/backups/pre-upgrade.plist" }),
      waitUntilHealthy: vi.fn(async () => true),
    };

    beforeEach(() => vi.mocked(rollbackMemoryDaemonUpgrade).mockClear());

    it("keeps the upgraded job when it serves a bootstrap profile", async () => {
      const bootstrapProbe = vi.fn(async () => ({ ok: true }) as const);
      await prepareMemoryForMcpSync(state(true), { ...upgraded, bootstrapProbe });
      expect(bootstrapProbe).toHaveBeenCalledTimes(1);
      expect(rollbackMemoryDaemonUpgrade).not.toHaveBeenCalled();
    });

    it("rolls back and names the server error when the profile build fails", async () => {
      const bootstrapProbe = vi.fn(async () => ({ ok: false, reason: "profile-failed" }) as const);
      await expect(
        prepareMemoryForMcpSync(state(true), {
          ...upgraded,
          bootstrapProbe,
          bootstrapServerError: () => "Unknown format code 'f' for object of type 'str'",
        }),
      ).rejects.toThrow(
        /upgraded memory job could not serve a bootstrap profile \(the memory server failed to build the profile: Unknown format code 'f' for object of type 'str'.*previous memory job was restored/s,
      );
      expect(rollbackMemoryDaemonUpgrade).toHaveBeenCalledWith(
        "/backups/pre-upgrade.plist",
        expect.stringContaining("Unknown format code 'f'"),
      );
    });

    it("does not ask for a profile when no upgrade happened", async () => {
      const bootstrapProbe = vi.fn(async () => ({ ok: false, reason: "profile-failed" }) as const);
      await prepareMemoryForMcpSync(state(true), {
        launchAgentSupported: () => true,
        installLaunchAgents: () => ({ installed: true, changed: true }),
        waitUntilHealthy: vi.fn(async () => true),
        bootstrapProbe,
      });
      expect(bootstrapProbe).not.toHaveBeenCalled();
    });
  });

  it("fails when the shared endpoint remains unavailable", async () => {
    await expect(
      prepareMemoryForMcpSync(state(true), {
        launchAgentSupported: () => true,
        installLaunchAgents: () => ({ installed: true, changed: false }),
        initializeHealthy: vi.fn(async () => false),
        waitUntilHealthy: vi.fn(async () => false),
        kickstart: vi.fn(),
      }),
    ).rejects.toThrow("shared memory MCP unavailable");
  });

  it("does not kickstart a daemon whose tools/list is slow twice and then answers", async () => {
    const daemon = slowToolsListFetch(2);
    const kickstart = vi.fn();

    await prepareMemoryForMcpSync(state(true), {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({ installed: true, changed: false }),
      initializeHealthy: vi.fn(async () => true),
      toolsListHealthy: async () =>
        (await probeMemoryToolsList({ fetchImpl: daemon.fetchImpl, timeoutMs: 20, sleep: async () => {} })).ok,
      waitUntilHealthy: vi.fn(async () => true),
      kickstart,
    });

    expect(daemon.toolsListCalls()).toBe(3);
    expect(kickstart).toHaveBeenCalledTimes(0);
  });

  it("still kickstarts once when tools/list never answers", async () => {
    const daemon = slowToolsListFetch(Number.POSITIVE_INFINITY);
    const kickstart = vi.fn();

    await prepareMemoryForMcpSync(state(true), {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({ installed: true, changed: false }),
      initializeHealthy: vi.fn(async () => true),
      toolsListHealthy: async () =>
        (await probeMemoryToolsList({ fetchImpl: daemon.fetchImpl, timeoutMs: 20, sleep: async () => {} })).ok,
      waitUntilHealthy: vi.fn(async () => true),
      kickstart,
    });

    expect(daemon.toolsListCalls()).toBe(3);
    expect(kickstart).toHaveBeenCalledTimes(1);
  });
});

/** A daemon whose first `slowToolsLists` tools/list calls hang until the client aborts. */
function slowToolsListFetch(slowToolsLists: number) {
  let toolsListCalls = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body)) as { method: string };
    if (payload.method === "initialize") {
      return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}', {
        status: 200,
      });
    }
    if (payload.method === "notifications/initialized") return new Response("", { status: 202 });
    toolsListCalls += 1;
    if (toolsListCalls <= slowToolsLists) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return new Response('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"memory_search"}]}}', { status: 200 });
  };
  return { fetchImpl, toolsListCalls: () => toolsListCalls };
}

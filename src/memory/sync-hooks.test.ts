import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBrewState } from "../types.js";
import { probeMemoryConnection, probeMemoryToolsList } from "./mcp-client.js";
import { prepareMemoryForMcpSync } from "./sync-hooks.js";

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
      recheck: async () => "refused",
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

  describe("when the job upgrade is blocked", () => {
    const blocked = {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({
        installed: false,
        upgradeBlocked: true,
        reason: "memory upgrade requires a protected backup and a verified job: unknown launchd property",
      }),
    };

    it("returns the reason as a warning, not an error, when the running job answers", async () => {
      const kickstart = vi.fn();
      const warning = await prepareMemoryForMcpSync(state(true), {
        ...blocked,
        readinessHealthy: vi.fn(async () => true),
        kickstart,
      });
      expect(warning).toContain("unknown launchd property");
      expect(warning).toContain("The memory job was not changed");
      expect(kickstart).not.toHaveBeenCalled();
    });

    it("still fails when the running job does not answer, and names the block", async () => {
      const kickstart = vi.fn();
      await expect(
        prepareMemoryForMcpSync(state(true), {
          ...blocked,
          readinessHealthy: vi.fn(async () => false),
          kickstart,
        }),
      ).rejects.toThrow("unknown launchd property");
      expect(kickstart).not.toHaveBeenCalled();
    });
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
      recheck: async () => "refused",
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
      roundTrip: vi.fn(async () => ({ ok: true }) as const),
    };

    it("fails with the failed step when the round trip fails, and asks for no profile (#2494)", async () => {
      const bootstrapProbe = vi.fn(async () => ({ ok: true }) as const);
      await expect(
        prepareMemoryForMcpSync(state(true), {
          ...upgraded,
          bootstrapProbe,
          roundTrip: async () => ({ ok: false, step: "recall", detail: "synthetic failure" }),
        }),
      ).rejects.toThrow("failed the recall check (synthetic failure)");
      expect(bootstrapProbe).not.toHaveBeenCalled();
    });

    it("returns no warning when the upgraded job serves a bootstrap profile", async () => {
      const bootstrapProbe = vi.fn(async () => ({ ok: true }) as const);
      await expect(prepareMemoryForMcpSync(state(true), { ...upgraded, bootstrapProbe })).resolves.toBeUndefined();
      expect(bootstrapProbe).toHaveBeenCalledTimes(1);
    });

    it("bounds each probe request to 15 s", async () => {
      const bootstrapProbe = vi.fn(async (_options: { timeoutMs: number }) => ({ ok: true }) as const);
      await prepareMemoryForMcpSync(state(true), { ...upgraded, bootstrapProbe });
      expect(bootstrapProbe).toHaveBeenCalledWith({ timeoutMs: 15_000 });
    });

    it("keeps the upgraded job and warns with the server error and the next step", async () => {
      const kickstart = vi.fn();
      const bootstrapProbe = vi.fn(async () => ({ ok: false, reason: "profile-failed" }) as const);
      const warning = await prepareMemoryForMcpSync(state(true), {
        ...upgraded,
        kickstart,
        bootstrapProbe,
        bootstrapServerError: () => "Unknown format code 'f' for object of type 'str'",
      });
      expect(warning).toContain("Unknown format code 'f' for object of type 'str'");
      expect(warning).toContain("agentbrew memory repair-confidence");
      expect(warning).toContain("The job stays upgraded");
      expect(kickstart).not.toHaveBeenCalled();
    });

    it("names the doctor as the next step when the cause is unknown", async () => {
      const warning = await prepareMemoryForMcpSync(state(true), {
        ...upgraded,
        bootstrapProbe: async () => ({ ok: false, reason: "unavailable" }),
      });
      expect(warning).toContain("agentbrew memory doctor");
    });

    it("does not ask for a profile when no upgrade happened", async () => {
      const bootstrapProbe = vi.fn(async () => ({ ok: false, reason: "profile-failed" }) as const);
      await expect(
        prepareMemoryForMcpSync(state(true), {
          launchAgentSupported: () => true,
          installLaunchAgents: () => ({ installed: true, changed: true }),
          waitUntilHealthy: vi.fn(async () => true),
          bootstrapProbe,
        }),
      ).resolves.toBeUndefined();
      expect(bootstrapProbe).not.toHaveBeenCalled();
    });
  });

  describe("with an unreachable daemon, on the real probes and a fake clock", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    async function syncAgainst(
      fetchImpl: typeof fetch,
      job: { changed: boolean; upgradeBackup?: string },
      kickstarted = true,
    ) {
      vi.useFakeTimers();
      vi.stubGlobal("fetch", fetchImpl);
      const kickstart = vi.fn(() => kickstarted);
      const startedAt = Date.now();
      const outcome = prepareMemoryForMcpSync(state(true), {
        launchAgentSupported: () => true,
        installLaunchAgents: () => ({ installed: true, ...job }),
        kickstart,
      }).then(
        () => ({ error: "", elapsedMs: Date.now() - startedAt }),
        (error: Error) => ({ error: error.message, elapsedMs: Date.now() - startedAt }),
      );
      await vi.advanceTimersByTimeAsync(600_000);
      return { ...(await outcome), kickstart };
    }

    const refused: typeof fetch = async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    };
    const silent: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });

    it.each([
      { daemon: "refuses connections", fetchImpl: refused, changed: false },
      { daemon: "refuses connections", fetchImpl: refused, changed: true },
      { daemon: "never answers", fetchImpl: silent, changed: false },
      { daemon: "never answers", fetchImpl: silent, changed: true },
    ])("reports the error within 15 s when it $daemon (job changed: $changed)", async ({ fetchImpl, changed }) => {
      const result = await syncAgainst(fetchImpl, { changed });
      expect(result.error).toContain("shared memory MCP unavailable");
      expect(result.error).toContain("agentbrew memory doctor");
      expect(result.elapsedMs).toBeLessThanOrEqual(15_000);
    });

    it("does not restart a job that sync has just started", async () => {
      const result = await syncAgainst(refused, { changed: true });
      expect(result.kickstart).not.toHaveBeenCalled();
    });

    it("does not wait when the restart did not happen", async () => {
      const result = await syncAgainst(refused, { changed: false }, false);
      expect(result.kickstart).toHaveBeenCalledTimes(1);
      expect(result.elapsedMs).toBe(0);
    });

    it("does not restart a live daemon after one slow initialize", async () => {
      const daemon = slowToolsListFetch(0);
      let stalled = false;
      const oneSlowInitialize: typeof fetch = (input, init) => {
        if (stalled) return daemon.fetchImpl(input, init);
        stalled = true;
        return silent(input, init);
      };
      const result = await syncAgainst(oneSlowInitialize, { changed: false });
      expect(result.kickstart).not.toHaveBeenCalled();
      expect(result.error).toBe("");
    });

    it("does not restart a daemon that never answers", async () => {
      const result = await syncAgainst(silent, { changed: false });
      expect(result.kickstart).not.toHaveBeenCalled();
    });

    it("waits the full 120 s for an upgraded job before it gives up on it", async () => {
      const result = await syncAgainst(refused, { changed: true, upgradeBackup: "/backups/missing.plist" }, false);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(120_000);
    });
  });

  it("fails when the shared endpoint remains unavailable", async () => {
    await expect(
      prepareMemoryForMcpSync(state(true), {
        launchAgentSupported: () => true,
        installLaunchAgents: () => ({ installed: true, changed: false }),
        initializeHealthy: vi.fn(async () => false),
        waitUntilHealthy: vi.fn(async () => false),
        recheck: async () => "refused",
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

  it("does not kickstart a daemon whose tools/list never answers", async () => {
    const daemon = slowToolsListFetch(Number.POSITIVE_INFINITY);
    const kickstart = vi.fn();

    const outcome = prepareMemoryForMcpSync(state(true), {
      launchAgentSupported: () => true,
      installLaunchAgents: () => ({ installed: true, changed: false }),
      initializeHealthy: vi.fn(async () => true),
      toolsListHealthy: async () =>
        (await probeMemoryToolsList({ fetchImpl: daemon.fetchImpl, timeoutMs: 20, sleep: async () => {} })).ok,
      waitUntilHealthy: vi.fn(async () => true),
      recheck: () => probeMemoryConnection({ fetchImpl: daemon.fetchImpl, timeoutMs: 20 }),
      kickstart,
    });
    await expect(outcome).rejects.toThrow("shared memory MCP unavailable");

    expect(daemon.toolsListCalls()).toBe(4);
    expect(kickstart).toHaveBeenCalledTimes(0);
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

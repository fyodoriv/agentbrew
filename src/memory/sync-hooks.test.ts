import { describe, expect, it, vi } from "vitest";
import type { AgentBrewState } from "../types.js";
import { probeMemoryToolsList } from "./mcp-client.js";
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

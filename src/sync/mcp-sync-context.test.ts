import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectAgents } from "../agents.js";
import { createTestContext } from "../core/context.js";
import { MEMORY_MCP_URL } from "../memory/constants.js";
import type { AgentBrewState, McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { addMcpServer, removeMcpServer, syncMcpServers } from "./mcp-sync.js";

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

function makeState(overrides: Partial<AgentBrewState> = {}): AgentBrewState {
  return {
    agents: [],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
    ...overrides,
  };
}

describe("mcp-sync with Context (zero mocks)", () => {
  describe("addMcpServer", () => {
    it("returns early when state is undefined", async () => {
      const ctx = createTestContext();
      await addMcpServer("new", "npx", [], {}, { ctx });
      expect(ctx.stateManager.current).toBeUndefined();
    });

    it("adds a new server to in-memory state", async () => {
      const ctx = createTestContext(makeState());
      await addMcpServer("new-server", "npx", ["-y", "@test/mcp"], { TOKEN: "abc" }, { ctx });

      const state = ctx.stateManager.current;
      expect(state?.mcpServers).toHaveLength(1);
      expect((state?.mcpServers ?? [])[0].name).toBe("new-server");
      expect((state?.mcpServers ?? [])[0].command).toBe("npx");
      expect((state?.mcpServers ?? [])[0].args).toEqual(["-y", "@test/mcp"]);
      expect((state?.mcpServers ?? [])[0].env).toEqual({ TOKEN: "abc" });
      expect((state?.mcpServers ?? [])[0].source).toBe("user");
    });

    it("updates existing server in-memory", async () => {
      const ctx = createTestContext(makeState({ mcpServers: [makeServer({ name: "existing" })] }));
      await addMcpServer("existing", "node", ["server.js"], {}, { ctx });

      const state = ctx.stateManager.current;
      expect(state?.mcpServers).toHaveLength(1);
      expect((state?.mcpServers ?? [])[0].command).toBe("node");
      expect((state?.mcpServers ?? [])[0].args).toEqual(["server.js"]);
    });
  });

  describe("removeMcpServer", () => {
    it("returns early when state is undefined", async () => {
      const ctx = createTestContext();
      await removeMcpServer("nonexistent", ctx);
      expect(ctx.stateManager.current).toBeUndefined();
    });

    it("does nothing when server not found", async () => {
      const ctx = createTestContext(makeState());
      await removeMcpServer("nonexistent", ctx);
      expect(ctx.stateManager.current?.mcpServers).toHaveLength(0);
    });

    it("removes server from in-memory state", async () => {
      const ctx = createTestContext(
        makeState({
          mcpServers: [makeServer({ name: "keep-me" }), makeServer({ name: "remove-me" })],
        }),
      );
      await removeMcpServer("remove-me", ctx);

      const state = ctx.stateManager.current;
      expect(state?.mcpServers).toHaveLength(1);
      expect((state?.mcpServers ?? [])[0].name).toBe("keep-me");
    });
  });
});

describe("global memory MCP sync", () => {
  it.each([
    ["openhands", "~/.openhands"],
    ["kimi-cli", "~/.kimi-code"],
  ])("detects %s and preserves manual servers across syncs", async (name, dir) => {
    mkdirSync(expandHome(dir), { recursive: true });
    const path = expandHome(`${dir}/mcp.json`);
    const manual = { command: "local-tool" };
    const agents = detectAgents().filter((agent) => agent.name === name);
    const memory = makeServer({ name: "memory", command: "", args: [], url: MEMORY_MCP_URL });
    const ctx = createTestContext(makeState({ agents, mcpServers: [memory] }));

    const warnings: string[] = [];
    ctx.logger.warn = (message) => {
      warnings.push(message);
    };
    await syncMcpServers({}, ctx);
    const initial = JSON.parse(readFileSync(path, "utf8"));
    expect(initial).toEqual({ mcpServers: { memory: { url: MEMORY_MCP_URL } } });
    expect(warnings.join("\n")).not.toContain("installed but not configured");

    initial.mcpServers.manual = manual;
    writeFileSync(path, JSON.stringify(initial));
    for (let run = 0; run < 2; run++) {
      await syncMcpServers({ quiet: true }, ctx);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        mcpServers: { manual, memory: { url: MEMORY_MCP_URL } },
      });
    }
  });
});

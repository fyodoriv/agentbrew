/**
 * A sync keeps a same-name MCP entry that a person wrote into an agent's config (#3084).
 * Runs on real files in the scratch HOME of this test file.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestContext } from "../core/context.js";
import type { Manifest } from "../manifest.js";
import { makeMcpAgentDef } from "../test-utils/mcp-fixtures.js";
import type { AgentBrewState, McpServer } from "../types.js";
import { expandHome } from "../utils.js";

vi.mock("./orca-codex-homes.js", () => ({ getOrcaMcpHomes: () => [], getOrcaCodexHomes: () => [] }));
vi.mock("./mcp-delegate.js", async (original) => ({
  ...(await original<typeof import("./mcp-delegate.js")>()),
  isMcpmAvailable: vi.fn(() => false),
}));
vi.mock("../import.js", () => ({ discoverUnmanagedServers: vi.fn(() => []) }));

import { syncMcpServers } from "./mcp-sync.js";

const CONFIG = expandHome("~/.kiro/settings/mcp.json");

function server(name: string): McpServer {
  return { name, command: "node", args: [`/opt/example/${name}.js`], env: {}, source: "user" };
}

const mine = { command: "node", args: ["/opt/person/my-tool.js"], env: { MODE: "mine" } };

function writeConfig(entries: Record<string, unknown>): void {
  mkdirSync(dirname(CONFIG), { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({ mcpServers: entries }));
}

const readConfig = (): Record<string, unknown> => JSON.parse(readFileSync(CONFIG, "utf-8")).mcpServers;

async function sync(servers: McpServer[], manifest: Manifest, prune = false): Promise<string[]> {
  const state: AgentBrewState = {
    agents: [makeMcpAgentDef("kiro", { mcpConfig: "~/.kiro/settings/mcp.json" })],
    sources: [],
    mcpServers: servers,
    catalogVersion: "0.1.0",
  };
  const ctx = { ...createTestContext(state), manifest };
  const warnings: string[] = [];
  ctx.logger.warn = (line: string) => void warnings.push(line);
  await syncMcpServers({ quiet: true, prune }, ctx);
  return warnings.filter((line) => line.includes("own entry"));
}

beforeEach(() => writeConfig({}));

describe("a same-name MCP entry that a person wrote", () => {
  it("stays, is named once per sync, and survives a later prune", async () => {
    writeConfig({ notes: mine });
    const manifest: Manifest = { hashes: {} };

    for (const _pass of [1, 2]) {
      const warnings = await sync([server("notes"), server("other")], manifest);
      expect(readConfig().notes).toEqual(mine);
      expect(readConfig().other).toBeDefined();
      expect(warnings).toEqual([expect.stringContaining('MCP "notes"')]);
      expect(warnings[0]).toContain("agentbrew sync");
    }

    await sync([server("other")], manifest, true);
    expect(readConfig().notes).toEqual(mine);
  });

  it("goes to agentbrew after the person deletes it", async () => {
    writeConfig({ notes: mine });
    const manifest: Manifest = { hashes: {} };
    await sync([server("notes")], manifest);

    writeConfig({});
    await sync([server("notes")], manifest);

    expect(readConfig().notes).toMatchObject({ args: ["/opt/example/notes.js"] });
  });

  it("stays when agentbrew manages that name in another app only", async () => {
    writeConfig({ notes: mine });

    await sync([server("notes")], { hashes: {}, managedMcpServers: ["notes"], mcpEntryOwners: { cursor: ["notes"] } });

    expect(readConfig().notes).toEqual(mine);
  });
});

describe("entries that agentbrew wrote", () => {
  const old = { command: "node", args: ["/opt/example/old-notes.js"], env: {} };

  it("still update after an upgrade from a manifest with no entry records", async () => {
    writeConfig({ notes: old, extra: mine });
    const manifest: Manifest = { hashes: {}, managedMcpServers: ["notes"] };

    expect(await sync([server("notes")], manifest)).toEqual([]);

    expect(readConfig().notes).toMatchObject({ args: ["/opt/example/notes.js"] });
    expect(readConfig().extra).toEqual(mine);
    expect(manifest.mcpEntryOwners).toEqual({ kiro: ["notes"] });
  });

  it("are taken over silently when equal and the manifest is missing", async () => {
    writeConfig({ notes: { command: "node", args: ["/opt/example/notes.js"] } });
    const manifest: Manifest = { hashes: {} };

    expect(await sync([server("notes")], manifest)).toEqual([]);

    expect(manifest.mcpEntryOwners).toEqual({ kiro: ["notes"] });
  });
});

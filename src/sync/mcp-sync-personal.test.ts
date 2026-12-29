/**
 * A sync keeps a same-name MCP entry that a person wrote into an agent's config (#3084).
 * Runs on real files in the scratch HOME of this test file.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestContext } from "../core/context.js";
import { contentHash, loadManifest, type Manifest, saveManifest } from "../manifest.js";
import { makeMcpAgentDef } from "../test-utils/mcp-fixtures.js";
import type { AgentBrewState, McpServer } from "../types.js";
import { expandHome } from "../utils.js";

vi.mock("./orca-codex-homes.js", () => ({ getOrcaMcpHomes: () => [], getOrcaCodexHomes: () => [] }));
vi.mock("./mcp-delegate.js", async (original) => ({
  ...(await original<typeof import("./mcp-delegate.js")>()),
  isMcpmAvailable: vi.fn(() => false),
}));
vi.mock("../import.js", () => ({ discoverUnmanagedServers: vi.fn(() => []) }));

import { entryRecord, launchOf } from "./mcp-ownership.js";
import { removeMcpServer, syncMcpServers } from "./mcp-sync.js";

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

    await sync([server("notes")], { hashes: {}, managedMcpServers: ["notes"] });

    expect(readConfig().notes).toEqual(mine);
  });
});

describe("the sweeps after a sync", () => {
  const theirs = { command: "npx", args: ["-y", "@playwright/mcp@0.0.1"] };
  const playwright: McpServer = {
    name: "playwright",
    command: "npx",
    args: ["-y", "@playwright/mcp@0.0.87", "--isolated"],
    env: {},
    source: "user",
  };

  it("leave a person's own entry and name it", async () => {
    writeConfig({ playwright: theirs });

    const warnings = await sync([playwright], { hashes: {} });

    expect(readConfig().playwright).toEqual(theirs);
    expect(warnings).toEqual([expect.stringContaining('MCP "playwright"')]);
  });

  it("leave a project's own entry", async () => {
    const projects = { "/fixture/project": { mcpServers: { playwright: theirs } } };
    mkdirSync(dirname(CONFIG), { recursive: true });
    writeFileSync(CONFIG, JSON.stringify({ mcpServers: {}, projects }));

    const warnings = await sync([playwright], { hashes: {} });

    expect(JSON.parse(readFileSync(CONFIG, "utf-8")).projects).toEqual(projects);
    expect(warnings).toEqual([expect.stringContaining('MCP "playwright"')]);
  });

  it("keeps the updated top-level hash when a project has its own playwright launch", async () => {
    const projects = { example: { mcpServers: { playwright: theirs } } };
    const prior = { command: "npx", args: [...playwright.args, "--headless"] };
    const key = "kiro/playwright";
    const manifest = { hashes: {}, mcpEntryOwners: { [key]: entryRecord(prior) } };
    writeFileSync(CONFIG, JSON.stringify({ mcpServers: { playwright: prior }, projects }));
    await sync([playwright], manifest);
    const written = readConfig().playwright as Record<string, unknown>;
    expect(written).not.toEqual(prior);
    expect.soft(manifest.mcpEntryOwners[key]).toBe(entryRecord(written));
    const ctx = createTestContext({
      agents: [makeMcpAgentDef("kiro")],
      sources: [],
      mcpServers: [playwright],
      catalogVersion: "0",
    });
    ctx.manifest = manifest;
    await removeMcpServer("playwright", ctx);
    expect(readConfig()).not.toHaveProperty("playwright");
    expect(JSON.parse(readFileSync(CONFIG, "utf8")).projects).toEqual(projects);
  });
});

describe("entries that agentbrew wrote", () => {
  const equal = { command: "node", args: ["/opt/example/notes.js"] };

  it("update while the saved hash matches, and stay after a person edits them", async () => {
    const manifest: Manifest = { hashes: {} };
    await sync([server("notes")], manifest);

    const moved = { ...server("notes"), args: ["/opt/example/moved.js"] };
    expect(await sync([moved], manifest)).toEqual([]);
    expect(readConfig().notes).toMatchObject({ args: moved.args });

    writeConfig({ notes: mine });
    expect(await sync([moved], manifest, true)).toEqual([expect.stringContaining('MCP "notes"')]);
    expect(readConfig().notes).toEqual(mine);
  });

  it("stay after a person adds a value, even when the launch receipt still matches", async () => {
    const manifest: Manifest = { hashes: {} };
    await sync([server("notes")], manifest);
    const written = readConfig().notes as Record<string, unknown>;
    manifest.directMcpLaunches = { "kiro/notes": contentHash(launchOf(written)) };
    const changed = { ...written, env: { MODE: "mine" } };
    writeConfig({ notes: changed });

    await sync([{ ...server("notes"), env: { MODE: "theirs" } }], manifest);
    expect(readConfig().notes).toEqual(changed);

    await sync([server("other")], manifest, true);
    expect(readConfig().notes).toEqual(changed);
  });

  it("are removed by prune when no longer wanted", async () => {
    const manifest: Manifest = { hashes: {} };
    await sync([server("notes")], manifest);

    await sync([server("other")], manifest, true);

    expect(readConfig().notes).toBeUndefined();
  });

  it("are taken over silently when equal and the manifest has no records", async () => {
    writeConfig({ notes: equal });
    const manifest: Manifest = { hashes: {}, managedMcpServers: ["notes"] };

    expect(await sync([server("notes")], manifest)).toEqual([]);

    expect(Object.keys(manifest.mcpEntryOwners ?? {})).toEqual(["kiro/notes"]);
  });

  it("are not claimed on their name alone when no longer wanted", async () => {
    writeConfig({ "ask-human": mine });
    const manifest: Manifest = { hashes: {}, managedMcpServers: ["ask-human"] };

    await sync([server("ask-human")], manifest, true);
    await sync([server("other")], manifest, true);

    expect(readConfig()["ask-human"]).toEqual(mine);
  });
});

describe("the saved ownership records", () => {
  const path = expandHome("~/.config/agentbrew/manifest.json");
  const stored = (value: unknown): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };

  it.each([
    { mcpEntryOwners: null },
    { mcpEntryOwners: ["notes"] },
    { mcpEntryOwners: { "kiro/notes": 1 } },
    { managedMcpServers: "notes" },
  ])("are rejected when damaged: %o", (damaged) => {
    stored({ hashes: {}, ...damaged });

    expect(() => loadManifest()).toThrow("not a valid manifest");
  });

  it("keep both changes when two syncs save records of one app", () => {
    stored({ hashes: {}, mcpEntryOwners: { "kiro/old": "1" } });
    const first = loadManifest();
    const second = loadManifest();
    first.mcpEntryOwners = { ...first.mcpEntryOwners, "kiro/a": "2" };
    second.mcpEntryOwners = { "kiro/b": "3" };

    saveManifest(first);
    saveManifest(second);

    expect(loadManifest().mcpEntryOwners).toEqual({ "kiro/a": "2", "kiro/b": "3" });
  });
});

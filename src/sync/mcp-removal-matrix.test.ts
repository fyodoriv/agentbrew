import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stringify } from "@iarna/toml";
import yaml from "js-yaml";
import { afterEach, expect, it, vi } from "vitest";
import { withConfigLock } from "../core/codex-config-lock.js";
import { createTestContext } from "../core/context.js";
import type { Manifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import { AGENT_DEFINITIONS, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { delegateMcpUninstall } from "./mcp-delegate.js";
import { handOverDirectServers } from "./mcp-handover.js";
import { createMcpOwnership, entryRecord } from "./mcp-ownership.js";
import { removeMcpServer, syncWithAdapter } from "./mcp-sync.js";

vi.mock("./mcp-delegate.js", async (original) => ({
  ...(await original<typeof import("./mcp-delegate.js")>()),
  isMcpmAvailable: () => true,
  readMcpmServer: () => undefined,
  delegateMcpUninstall: vi.fn(() => ({ ok: true, perClient: [], globalUninstall: { ok: true } })),
}));

const server: McpServer = { name: "testsrv", command: "node", args: ["server.js"], env: {}, source: "user" };
const wrapper = "mcpm_testsrv";
const apps = ["claude-code", "codex", "goose"];
const callers = ["remove", "sync prune", "handover"];
const cases = callers.flatMap((caller) =>
  apps.flatMap((app) => ["same", "edited", "extra field", "unreadable"].map((form) => ({ caller, app, form }))),
);

function fixture(app: string, form: string) {
  const agent = { ...AGENT_DEFINITIONS.find((def) => def.name === app)!, detected: true };
  const path = expandHome(agent.mcpConfig!);
  const key = agent.mcpKey ?? "mcpServers";
  const adapter = getAdapter(agent);
  const args = ["run", server.name];
  const original: Record<string, string | string[]> =
    app === "goose" ? { type: "stdio", cmd: "mcpm", args } : { command: "mcpm", args };
  const entry =
    form === "edited"
      ? { ...original, args: ["run", "mine"] }
      : form === "extra field"
        ? { ...original, timeout: 9 }
        : original;
  const config = { [key]: { [wrapper]: entry } };
  const text = app === "goose" ? yaml.dump(config) : app === "codex" ? stringify(config) : JSON.stringify(config);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, form === "unreadable" ? "[" : text);
  return { agent, path, key, adapter, original };
}

afterEach(() => {
  vi.clearAllMocks();
  for (const agent of AGENT_DEFINITIONS) {
    if (apps.includes(agent.name) && agent.mcpConfig) rmSync(expandHome(agent.mcpConfig), { force: true });
  }
});

it.each(cases)("$caller in $app with $form wrapper", async ({ caller, app, form }) => {
  const { agent, path, key, adapter } = fixture(app, form);
  const before = readFileSync(path, "utf8");
  const manifest: Manifest = { hashes: {}, managedMcpServers: [server.name] };
  const ctx = {
    ...createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" }),
    manifest,
  };
  const warn = vi.spyOn(ctx.logger, "warn");
  const ownership = createMcpOwnership(manifest, [agent], { managed: new Set([server.name]), persist: true });
  if (caller === "remove") {
    const removal = removeMcpServer(server.name, ctx);
    if (form === "unreadable" && app !== "goose") await expect(removal).rejects.toThrow(path);
    else await removal;
    if (form !== "same") expect(delegateMcpUninstall).not.toHaveBeenCalled();
    if (form === "unreadable" && app === "goose") expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
  } else if (caller === "sync prune") {
    const result = syncWithAdapter(adapter, path, [], app, { mcpKey: key, prune: true, ownership, manifest });
    if (form === "unreadable") expect(result.error).toContain(path);
    else expect(result.error).toBeUndefined();
  } else {
    const [result] = handOverDirectServers([agent], [server], {
      dryRun: false,
      prune: true,
      receipts: {},
      warn,
      manifest,
      write: () => syncWithAdapter(adapter, path, [server], app, { mcpKey: key, ownership, manifest }),
    });
    if (form === "unreadable" && app !== "goose") expect(result.error).toContain(path);
    if (form === "unreadable" && app === "goose") expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
  }
  // Goose cannot take a direct launch, so handover must keep its only working copy.
  if (form === "same" && !(caller === "handover" && app === "goose")) {
    expect(adapter.readEntries(path, key, true)).not.toHaveProperty(wrapper);
    expect(existsSync(`${path}.agentbrew.lock`)).toBe(true);
  } else {
    expect(readFileSync(path, "utf8")).toBe(before);
  }
});

it("removes the untouched copy but keeps a changed Goose wrapper and its registry definition", async () => {
  const first = fixture("claude-code", "same");
  const second = fixture("goose", "extra field");
  const ctx = createTestContext({
    agents: [first.agent, second.agent],
    sources: [],
    mcpServers: [server],
    catalogVersion: "0",
  });
  ctx.manifest = { hashes: {} };
  const warn = vi.spyOn(ctx.logger, "warn");
  await removeMcpServer(server.name, ctx);
  expect(first.adapter.readEntries(first.path, first.key)).not.toHaveProperty(wrapper);
  expect(second.adapter.readEntries(second.path, second.key, true)[wrapper]).toHaveProperty("timeout", 9);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("goose"));
  expect(delegateMcpUninstall).not.toHaveBeenCalled();
});

it("rejects an edit after the ownership snapshot and does not adopt it on commit", () => {
  const { agent, adapter, path, key, original } = fixture("codex", "same");
  const record = `codex/${wrapper}`;
  const manifest = { hashes: {}, mcpEntryOwners: { [record]: entryRecord(original) } };
  const ownership = createMcpOwnership(manifest, [agent], { managed: new Set([server.name]), persist: true });
  fixture("codex", "extra field");
  syncWithAdapter(adapter, path, [], agent.name, { mcpKey: key, prune: true, ownership, manifest });
  ownership.commit();
  expect(adapter.readEntries(path, key)[wrapper]).toHaveProperty("timeout", 9);
  expect(manifest.mcpEntryOwners[record]).toBe(entryRecord(original));
});

it("checks the current bare entry while a second writer is locked out", () => {
  const { agent, adapter, path, key } = fixture("claude-code", "same");
  const original = { command: "node", args: ["server.js"] };
  const edited = { ...original, env: { MODE: "mine" } };
  const save = (value: typeof original) => writeFileSync(path, JSON.stringify({ [key]: { testsrv: value } }));
  save(original);
  const record = "claude-code/testsrv";
  const manifest = { hashes: {}, mcpEntryOwners: { [record]: entryRecord(original) } };
  const ownership = createMcpOwnership(manifest, [agent], { managed: new Set([server.name]), persist: true });
  const remove = adapter.removeServer.bind(adapter);
  let locked = false;
  const spy = vi.spyOn(adapter, "removeServer").mockImplementationOnce((file, name, section, approve) => {
    save(edited);
    return remove(file, name, section, (current) => {
      expect(() => withConfigLock(file, () => {}, "another writer", 0)).toThrow("Cannot lock");
      locked = true;
      return approve(current);
    });
  });
  const result = syncWithAdapter(adapter, path, [], agent.name, { mcpKey: key, prune: true, ownership, manifest });
  spy.mockRestore();
  ownership.commit();
  expect(result.error).toBeUndefined();
  expect(locked).toBe(true);
  expect(result.pruned).toBe(0);
  expect(adapter.readEntries(path, key).testsrv).toEqual(edited);
  expect(manifest.mcpEntryOwners[record]).toBe(entryRecord(original));
});

it("keeps a wrapper edited between handover readback and deletion", () => {
  const { agent, adapter, path, key } = fixture("claude-code", "same");
  const manifest = { hashes: {} };
  const remove = adapter.removeServer.bind(adapter);
  const spy = vi.spyOn(adapter, "removeServer").mockImplementationOnce((file, name, section, approve) => {
    const entries = adapter.readEntries(path, key);
    entries[wrapper].timeout = 9;
    adapter.writeEntries(path, entries, key);
    return remove(file, name, section, approve);
  });
  const [result] = handOverDirectServers([agent], [server], {
    dryRun: false,
    prune: true,
    receipts: {},
    warn: vi.fn(),
    manifest,
    write: () => syncWithAdapter(adapter, path, [server], agent.name, { mcpKey: key, manifest }),
  });
  spy.mockRestore();
  expect(result.error).toBeUndefined();
  expect(result.pruned).toBe(0);
  expect(adapter.readEntries(path, key)[wrapper]).toHaveProperty("timeout", 9);
});

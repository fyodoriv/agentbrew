import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stringify } from "@iarna/toml";
import yaml from "js-yaml";
import { afterEach, expect, it, vi } from "vitest";
import { withConfigLock } from "../core/codex-config-lock.js";
import { createTestContext } from "../core/context.js";
import { contentHash, type Manifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import { AGENT_DEFINITIONS, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { isMcpmAvailable, readMcpmServer } from "./mcp-delegate.js";
import { handOverDirectServers } from "./mcp-handover.js";
import { createMcpOwnership, entryRecord, launchOf } from "./mcp-ownership.js";
import { previewMcpRemoval, removeMcpServer, syncMcpServers, syncWithAdapter } from "./mcp-sync.js";

vi.mock("./mcp-delegate.js", async (original) => ({
  ...(await original<typeof import("./mcp-delegate.js")>()),
  isMcpmAvailable: vi.fn(() => true),
  readMcpmServer: vi.fn(() => undefined),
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
  const original: Record<string, string | string[] | boolean> =
    app === "goose"
      ? { type: "stdio", cmd: "mcpm", args, name: wrapper, enabled: true, description: wrapper }
      : { command: "mcpm", args };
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
  vi.unstubAllEnvs();
  vi.mocked(isMcpmAvailable).mockReturnValue(true);
  for (const agent of AGENT_DEFINITIONS) {
    if ((apps.includes(agent.name) || agent.name === "kiro") && agent.mcpConfig)
      rmSync(expandHome(agent.mcpConfig), { force: true });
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
    if (form === "unreadable" && app === "goose") expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
  } else if (caller === "sync prune") {
    const result = syncWithAdapter(adapter, path, [], app, { mcpKey: key, prune: true, ownership, manifest });
    if (form === "unreadable") expect(result.error).toContain(path);
    else expect(result.error).toBeUndefined();
  } else {
    const [result] = handOverDirectServers([agent], [server], {
      dryRun: false,
      prune: true,
      warn,
      manifest,
      write: () => syncWithAdapter(adapter, path, [server], app, { mcpKey: key, ownership, manifest }),
    });
    if (form === "unreadable" && app !== "goose") expect(result.error).toContain(path);
    if (form === "same" && app !== "goose")
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("mcpm uninstall testsrv"));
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

it("keeps the definition for project wrappers and gives one manual cleanup command after removal", async () => {
  const { agent, path, key, original } = fixture("claude-code", "same");
  const projects = { example: { [key]: { [wrapper]: original } } };
  writeFileSync(path, JSON.stringify({ [key]: { [wrapper]: original }, projects }));
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" });
  ctx.manifest = { hashes: {} };
  const log = vi.spyOn(ctx.logger, "log");
  previewMcpRemoval(server.name, ctx);
  expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/mcpm would remove|mcpm uninstall/));
  await removeMcpServer(server.name, ctx);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ [key]: {}, projects });
  expect(log.mock.calls.filter(([line]) => String(line).includes("mcpm uninstall testsrv"))).toHaveLength(1);
});

it.each([true, false])("shows a cleanup hint without a wrapper only for a found definition (%s)", async (found) => {
  const { agent, path } = fixture("claude-code", "same");
  writeFileSync(path, "{}");
  vi.mocked(readMcpmServer).mockReturnValueOnce(found ? server : undefined);
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" });
  ctx.manifest = { hashes: {} };
  const log = vi.spyOn(ctx.logger, "log");
  await removeMcpServer(server.name, ctx);
  expect(log.mock.calls.some(([line]) => String(line).includes("mcpm uninstall testsrv"))).toBe(found);
  vi.mocked(readMcpmServer).mockReset();
});

it.each([
  "short",
  "no envs",
  "matching envs",
  "edited envs",
])("checks Goose %s against the registered server", async (form) => {
  const { agent, path, key, adapter, original } = fixture("goose", "same");
  const env = { MODE: "example" };
  const entry =
    form === "short"
      ? { type: "stdio", cmd: "mcpm", args: original.args }
      : form === "no envs"
        ? original
        : { ...original, envs: form === "matching envs" ? env : { MODE: "mine" } };
  writeFileSync(path, yaml.dump({ [key]: { [wrapper]: entry } }));
  const ctx = createTestContext({
    agents: [agent],
    sources: [],
    mcpServers: [{ ...server, env }],
    catalogVersion: "0",
  });
  ctx.manifest = { hashes: {} };
  await removeMcpServer(server.name, ctx);
  expect(adapter.readEntries(path, key)[wrapper]).toEqual(form === "edited envs" ? entry : undefined);
});

it("keeps Goose comments on removal and warns once when a flow mapping needs a rewrite", () => {
  const { path, key, adapter } = fixture("goose", "same");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const heading = "# local settings\nextensions: # installed\n";
  const other = "  # personal\n  other: {cmd: node} # keep\nmode: 'manual'\n";
  const entry = "  mcpm_testsrv:\n    cmd: mcpm\n    args: [run, testsrv]\n";
  const remove = () => expect(adapter.removeServer(path, wrapper, key, () => true)).toBe(true);
  try {
    writeFileSync(path, heading + entry + other);
    remove();
    expect(readFileSync(path, "utf8")).toBe(heading + other);
    writeFileSync(path, heading + entry);
    remove();
    expect(readFileSync(path, "utf8")).toBe("# local settings\nextensions: {} # installed\n");
    expect(warn).not.toHaveBeenCalled();
    writeFileSync(path, "extensions: {mcpm_testsrv: {cmd: mcpm}} # local note\n");
    remove();
    expect(adapter.readEntries(path, key)).toEqual({});
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("comments"));
  } finally {
    warn.mockRestore();
  }
});

it("keeps Kiro's unpinned catalog launch even when state has the same arguments", async () => {
  const { agent, path, key, adapter } = fixture("kiro", "same");
  const entry = { command: "npx", args: ["-y", "@upstash/context7-mcp"] };
  writeFileSync(path, JSON.stringify({ [key]: { context7: entry } }));
  const ctx = createTestContext({
    agents: [agent],
    sources: [],
    mcpServers: [{ ...server, name: "context7", ...entry }],
    catalogVersion: "0",
  });
  ctx.manifest = { hashes: {} };
  await removeMcpServer("context7", ctx);
  expect(adapter.readEntries(path, key).context7).toEqual(entry);
});

it("preserves a concurrent wrapper timeout while adding the direct JSON entry", () => {
  const { agent, path, key, adapter, original } = fixture("claude-code", "same");
  const edited = { ...original, timeout: 9 };
  const write = adapter.writeEntries.bind(adapter);
  const spy = vi.spyOn(adapter, "writeEntries").mockImplementationOnce((...args) => {
    writeFileSync(path, JSON.stringify({ [key]: { [wrapper]: edited } }));
    write(...args);
  });
  const [result] = handOverDirectServers([agent], [server], {
    dryRun: false,
    prune: true,
    manifest: { hashes: {} },
    warn: vi.fn(),
    write: () => syncWithAdapter(adapter, path, [server], agent.name, { mcpKey: key }),
  });
  spy.mockRestore();
  expect(result).toMatchObject({ added: 1, pruned: 0 });
  expect(adapter.readEntries(path, key)).toEqual({
    [wrapper]: edited,
    testsrv: { command: "node", args: server.args },
  });
});

it.each([
  "handover",
  "sync",
  "remove",
  "edited env",
  "different hash",
])("limits a legacy receipt during %s", async (caller) => {
  const { agent, path, key, adapter } = fixture("claude-code", "same");
  const old = { command: "node", args: ["old.js"] };
  const entry = caller === "edited env" ? { ...old, env: { MODE: "mine" } } : old;
  writeFileSync(path, JSON.stringify({ [key]: { testsrv: entry } }));
  const manifest: Manifest = { hashes: {}, directMcpLaunches: { "claude-code/testsrv": contentHash(launchOf(old)) } };
  if (caller === "different hash")
    manifest.mcpEntryOwners = { "claude-code/testsrv": entryRecord({ ...old, timeout: 9 }) };
  const ownership = createMcpOwnership(manifest, [agent], { managed: new Set([server.name]), persist: true });
  const write = () => syncWithAdapter(adapter, path, [server], agent.name, { mcpKey: key, ownership, manifest });
  if (caller === "sync") write();
  else if (caller !== "remove")
    handOverDirectServers([agent], [server], { manifest, ownership, write, warn: vi.fn(), dryRun: false, prune: true });
  else {
    const ctx = createTestContext({
      agents: [agent],
      sources: [],
      mcpServers: [{ ...server, env: { MODE: "${MODE}" } }],
      catalogVersion: "0",
    });
    ctx.manifest = manifest;
    await removeMcpServer(server.name, ctx);
  }
  const updated = caller === "handover" || caller === "sync";
  expect(adapter.readEntries(path, key).testsrv).toEqual(
    updated ? { command: server.command, args: server.args } : entry,
  );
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
});

it("records the successful write even if a person changes the command before commit", async () => {
  const { agent, path, key, adapter } = fixture("kiro", "same");
  writeFileSync(path, "{}");
  const manifest: Manifest = { hashes: {} };
  const ownership = createMcpOwnership(manifest, [agent], { managed: new Set([server.name]), persist: true });
  const result = syncWithAdapter(adapter, path, [server], agent.name, { mcpKey: key, manifest, ownership });
  expect(result.added).toBe(1);
  const written = adapter.readEntries(path, key).testsrv;
  const personal = { ...written, command: "personal" };
  writeFileSync(path, JSON.stringify({ [key]: { testsrv: personal } }));
  ownership.commit();
  expect.soft(manifest.mcpEntryOwners?.["kiro/testsrv"]).toBe(entryRecord(written));
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" });
  ctx.manifest = manifest;
  await removeMcpServer(server.name, ctx);
  expect(adapter.readEntries(path, key).testsrv).toEqual(personal);
});

it("checks the environment of a quarantined Goose wrapper before pruning", async () => {
  const { agent, path, key, adapter, original } = fixture("goose", "same");
  const env = { MODE: "example" };
  const held = { ...server, env, quarantine: { reason: "fixture", since: "2026-01-01T00:00:00Z" } };
  writeFileSync(path, yaml.dump({ [key]: { [wrapper]: { ...original, envs: env } } }));
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [held], catalogVersion: "0" });
  ctx.manifest = { hashes: {}, managedMcpServers: [server.name] };
  await syncMcpServers({ prune: true }, ctx);
  expect(adapter.readEntries(path, key)).not.toHaveProperty(wrapper);
});

function useCaBundle(path: string) {
  const bundle = `${path}.pem`;
  writeFileSync(bundle, "fixture");
  vi.stubEnv("AGENTBREW_CA_BUNDLE", bundle);
  return bundle;
}

it("removes a uvx entry after sync adds its CA bundle", async () => {
  const { agent, path, key, adapter } = fixture("kiro", "same");
  const prior = { command: "uvx", args: ["other"] };
  const personal = { ...prior, timeout: 42 };
  writeFileSync(path, JSON.stringify({ [key]: { other: personal } }));
  const bundle = useCaBundle(path);
  const uvx = { ...server, command: "uvx", args: ["example"] };
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [uvx], catalogVersion: "0" });
  ctx.manifest = { hashes: {}, mcpEntryOwners: { "kiro/other": entryRecord(prior) } };
  vi.mocked(isMcpmAvailable).mockReturnValue(false);
  await syncMcpServers({}, ctx);
  const written = adapter.readEntries(path, key).testsrv;
  expect(written).toMatchObject({ env: { SSL_CERT_FILE: bundle } });
  expect.soft(ctx.manifest.mcpEntryOwners?.["kiro/testsrv"]).toBe(entryRecord(written));
  await removeMcpServer(server.name, ctx);
  expect(adapter.readEntries(path, key)).toEqual({ other: personal });
  expect(ctx.manifest.mcpEntryOwners?.["kiro/other"]).toBe(entryRecord(prior));
});

it.each(["kiro", "goose"])("keeps the placeholder spelling of a personal edit in %s", async (app) => {
  const { agent, path, key } = fixture(app, "same");
  const env = app === "goose" ? "envs" : "env";
  const launch = app === "goose" ? { type: "stdio", cmd: "node" } : { command: "node" };
  const prior = { ...launch, [env]: { MODE: "${MODE:-}" } };
  const bare = { ...launch, [env]: { MODE: "${MODE}" } };
  // Separate env maps let Goose repair one entry without changing a shared YAML anchor.
  const edited = { ...structuredClone(bare), timeout: 42 };
  const config = { [key]: { personal: edited, owned: bare } };
  writeFileSync(path, app === "goose" ? yaml.dump(config) : JSON.stringify(config));
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" });
  const hash = entryRecord(prior);
  ctx.manifest = { hashes: {}, mcpEntryOwners: { [`${app}/personal`]: hash, [`${app}/owned`]: hash } };
  vi.mocked(isMcpmAvailable).mockReturnValue(false);
  await syncMcpServers({}, ctx);
  const result = yaml.load(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
  expect(result[key].personal).toEqual(edited);
  expect(result[key].owned).toEqual(prior);
  expect(ctx.manifest.mcpEntryOwners?.[`${app}/personal`]).toBe(hash);
});

it.each([false, true])("checks a native receipt in an undetected app unless excluded (%s)", async (excluded) => {
  const { agent, path, key, adapter } = fixture("claude-code", "same");
  const native = { command: "node", args: ["server.js"] };
  writeFileSync(path, JSON.stringify({ [key]: { testsrv: native } }));
  const settings = expandHome(agent.mcpPermissionsConfig!.file);
  mkdirSync(dirname(settings), { recursive: true });
  const grant = "mcp__testsrv__*";
  writeFileSync(settings, JSON.stringify({ permissions: { allow: [grant] } }));
  agent.detected = false;
  if (excluded) agent.excludedByAgentfiles = ["example"];
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" });
  ctx.manifest = {
    hashes: {},
    managedMcpServers: [server.name],
    mcpEntryOwners: { "claude-code/testsrv": entryRecord(native) },
  };
  const log = vi.spyOn(ctx.logger, "log");
  previewMcpRemoval(server.name, ctx);
  expect(log.mock.calls.some(([line]) => String(line).includes("claude-code — would remove"))).toBe(!excluded);
  expect(adapter.readEntries(path, key).testsrv).toEqual(native);
  await removeMcpServer(server.name, ctx);
  expect(adapter.readEntries(path, key).testsrv).toEqual(excluded ? native : undefined);
  expect(JSON.parse(readFileSync(settings, "utf8")).permissions.allow).toEqual(excluded ? [grant] : []);
  expect(agent.detected).toBe(false);
});

it("removes the native node entry and grant after mcpm becomes available", async () => {
  const { agent, path, key, adapter } = fixture("claude-code", "same");
  writeFileSync(path, "{}");
  const settings = expandHome(agent.mcpPermissionsConfig!.file);
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, "{}");
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" });
  ctx.manifest = { hashes: {} };
  vi.mocked(isMcpmAvailable).mockReturnValue(false);
  await syncMcpServers({}, ctx);
  const grants = () => JSON.parse(readFileSync(settings, "utf8")).permissions.allow;
  expect(adapter.readEntries(path, key).testsrv).toMatchObject({ command: "node" });
  expect(grants()).toContain("mcp__testsrv__*");
  vi.mocked(isMcpmAvailable).mockReturnValue(true);
  await removeMcpServer(server.name, ctx);
  expect(adapter.readEntries(path, key)).not.toHaveProperty(server.name);
  expect(grants()).not.toContain("mcp__testsrv__*");
});

it.each([
  { scenario: "retiring an HTTPS wrapper", ca: false, project: false },
  { scenario: "pruning an HTTPS wrapper before CA repair", ca: true, project: false },
  { scenario: "keeping a project wrapper", ca: false, project: true },
  { scenario: "quarantining a never-deployed server", ca: false, project: false, held: true },
])("calculates Claude permissions after $scenario", async ({ ca, project, held }) => {
  const { agent, path, key, adapter } = fixture("claude-code", "same");
  if (ca) useCaBundle(path);
  const settings = expandHome(agent.mcpPermissionsConfig!.file);
  mkdirSync(dirname(settings), { recursive: true });
  const grant = held ? "mcp__held__*" : "mcp__mcpm_remote__*";
  writeFileSync(settings, JSON.stringify({ permissions: { allow: ["Read", grant] } }));
  const entries = held ? {} : { mcpm_remote: { command: "mcpm", args: ["run", "remote"] } };
  const projects = project ? { example: { [key]: entries } } : undefined;
  writeFileSync(path, JSON.stringify({ [key]: entries, projects }));
  const remote = { ...server, name: "remote", command: "", args: [], url: "https://example.com/mcp" };
  const quarantined = { ...server, name: "held", quarantine: { reason: "fixture", since: "2026-01-01T00:00:00Z" } };
  const mcpServers = held ? [remote, quarantined] : [remote];
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers, catalogVersion: "0" });
  ctx.manifest = held ? { hashes: {} } : { hashes: {}, managedMcpServers: ["remote"] };
  await syncMcpServers({ prune: true }, ctx);
  expect(adapter.readEntries(path, key)).not.toHaveProperty("mcpm_remote");
  const expected = project || held ? ["Read", grant, "mcp__remote__*"] : ["Read", "mcp__remote__*"];
  expect(JSON.parse(readFileSync(settings, "utf8")).permissions.allow).toEqual(expected);
  if (held) {
    expect(ctx.manifest.managedMcpServers).toEqual(["remote"]);
    await syncMcpServers({ prune: true }, ctx);
    expect(JSON.parse(readFileSync(settings, "utf8")).permissions.allow).toEqual(expected);
  }
  if (project) {
    await removeMcpServer("remote", ctx);
    expect(JSON.parse(readFileSync(settings, "utf8")).permissions.allow).toEqual(["Read", "mcp__mcpm_remote__*"]);
  }
});

it("keeps a command changed during a refused update through the next removal", async () => {
  const { agent, path, key, adapter } = fixture("kiro", "same");
  const prior = { command: "node", args: ["old.js"] };
  const mine = { command: "personal", args: ["mine.js"] };
  const save = (entry: typeof prior) => writeFileSync(path, JSON.stringify({ [key]: { testsrv: entry } }));
  save(prior);
  const manifest = { hashes: {}, mcpEntryOwners: { "kiro/testsrv": entryRecord(prior) } };
  const ownership = createMcpOwnership(manifest, [agent], { managed: new Set([server.name]), persist: true });
  const write = adapter.writeEntries.bind(adapter);
  const spy = vi.spyOn(adapter, "writeEntries").mockImplementationOnce((...args) => {
    save(mine);
    write(...args);
  });
  const result = syncWithAdapter(adapter, path, [server], agent.name, { mcpKey: key, manifest, ownership });
  spy.mockRestore();
  expect(result.error).toContain("changed during sync");
  ownership.commit();
  expect.soft(manifest.mcpEntryOwners["kiro/testsrv"]).toBe(entryRecord(prior));
  const ctx = createTestContext({ agents: [agent], sources: [], mcpServers: [server], catalogVersion: "0" });
  ctx.manifest = manifest;
  await removeMcpServer(server.name, ctx);
  expect(adapter.readEntries(path, key).testsrv).toEqual(mine);
});

it("keeps a Codex timeout edited between planning and the locked write", () => {
  const { agent, path, key, adapter } = fixture("codex", "same");
  const prior = { command: "node", args: ["old.js"] };
  const edited = { ...prior, startup_timeout_sec: 42 };
  const save = (entry: typeof prior) => writeFileSync(path, stringify({ [key]: { testsrv: entry } }));
  save(prior);
  const manifest = { hashes: {}, mcpEntryOwners: { "codex/testsrv": entryRecord(prior) } };
  const ownership = createMcpOwnership(manifest, [agent], { managed: new Set([server.name]), persist: true });
  const racing: typeof adapter = Object.create(adapter);
  racing.writeChanges = (...args) => {
    save(edited);
    adapter.writeChanges!(...args);
  };
  const result = syncWithAdapter(racing, path, [server], agent.name, { mcpKey: key, manifest, ownership });
  expect(result.error).toContain("changed during sync");
  ownership.commit();
  expect(adapter.readEntries(path, key).testsrv).toEqual(edited);
  expect(manifest.mcpEntryOwners["codex/testsrv"]).toBe(entryRecord(prior));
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
    warn: vi.fn(),
    manifest,
    write: () => syncWithAdapter(adapter, path, [server], agent.name, { mcpKey: key, manifest }),
  });
  spy.mockRestore();
  expect(result.error).toBeUndefined();
  expect(result.pruned).toBe(0);
  expect(adapter.readEntries(path, key)[wrapper]).toHaveProperty("timeout", 9);
});

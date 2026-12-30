import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "@iarna/toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverMcpServers } from "../mcp/adapters.js";

// An SSE server is written as SSE, or the app is named and skipped (#3235).
// The commands, the registry mapping and the MCP writes run for real, in the scratch HOME.

import { resolveRegistryServer } from "../adapters/mcp-registry.js";
import { keepNewMcpOwners, withMcpDefinitions } from "../agentfile-mcp-owners.js";
import { buildEntry } from "../agentfile-mutate.js";
import { installMcpServer } from "../catalog/install-other.js";
import { loadCatalog } from "../catalog/types.js";
import { contentHash, loadManifest } from "../manifest.js";
import { requireState, saveState } from "../state.js";
import * as delegate from "../sync/mcp-delegate.js";
import { launchOf, mayUpdateMcpEntry } from "../sync/mcp-ownership.js";
import { syncMcpServers } from "../sync/mcp-sync.js";
import { AGENT_DEFINITIONS, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { registerInstallCommand } from "./cli-install.js";
import { registerMcpCommands } from "./cli-mcp.js";
import { buildTestProgram } from "./test-program.js";

vi.mock("../sync/agents-sync.js", async (load) => ({ ...(await load<object>()), syncAgentDefs: vi.fn() }));
vi.mock("../sync/command-sync.js", async (load) => ({ ...(await load<object>()), syncCommands: vi.fn() }));
vi.mock("../sync/delivery-engines.js", async (load) => ({
  ...(await load<object>()),
  syncHooks: vi.fn(),
  syncRules: vi.fn(),
  syncSkillsOrThrow: vi.fn(),
}));
vi.mock("../sync/instructions-sync.js", async (load) => ({ ...(await load<object>()), syncInstructions: vi.fn() }));
vi.mock("../sync/model-sync.js", async (load) => ({ ...(await load<object>()), syncModels: vi.fn() }));

const URL_SSE = "https://s.example.com/events";

const configDir = () => join(homedir(), ".config", "agentbrew");
const app = (name: string) => {
  const def = AGENT_DEFINITIONS.find((agent) => agent.name === name);
  if (!def?.mcpConfig) throw new Error(`no MCP file for ${name}`);
  return { ...def, detected: true };
};
const configOf = (name: string) => expandHome(app(name).mcpConfig as string);

/** The documented SSE entry of each app that accepts the form. */
const ACCEPTS: Record<string, Record<string, string>> = {
  "claude-code": { type: "sse", url: URL_SSE },
  copilot: { type: "sse", url: URL_SSE },
  cline: { type: "sse", url: URL_SSE },
  "roo-code": { type: "sse", url: URL_SSE },
  "kimi-cli": { transport: "sse", url: URL_SSE },
  "gemini-cli": { type: "sse", url: URL_SSE },
};
const REFUSES = ["codex", "opencode", "kiro", "amp", "openhands"];
const APPS = [...Object.keys(ACCEPTS), ...REFUSES];

function readEntry(name: string, server = "s"): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(configOf(name), "utf8");
  } catch {
    return undefined;
  }
  const def = app(name);
  const config = (def.mcpFormat === "toml" ? parse(text) : JSON.parse(text)) as Record<string, unknown>;
  return (config[def.mcpKey ?? "mcpServers"] as Record<string, Record<string, unknown>> | undefined)?.[server];
}

const printed = () =>
  [console.log, console.warn, console.error].flatMap((print) => vi.mocked(print).mock.calls.map((c) => c.join(" ")));

function start(mcpServers: McpServer[] = [], apps: string[] = APPS): void {
  saveState({ agents: apps.map(app), sources: [], mcpServers, catalogVersion: "0.1.0" } as never);
}

async function agentbrew(...args: string[]): Promise<void> {
  process.argv = ["node", "agentbrew", ...args];
  const program = buildTestProgram((p) => {
    registerInstallCommand(p);
    registerMcpCommands(p, async () => syncMcpServers({ quiet: true }));
  });
  await program.parseAsync(process.argv);
}

async function addFromRegistry(type: string): Promise<void> {
  const server = { name: "io.example/s", version: "1.0.0", remotes: [{ type, url: URL_SSE }] };
  const resolved = await resolveRegistryServer(server.name, {
    fetchImpl: async () => new Response(JSON.stringify({ server }), { status: 200 }),
  });
  if (!resolved.ok) throw new Error(resolved.detail);
  await installMcpServer(resolved.server);
  await syncMcpServers({ quiet: true });
}

let savedArgv: string[];

beforeEach(() => {
  savedArgv = process.argv;
  process.exitCode = undefined;
  process.env.AGENTBREW_MCPM_BIN = join(homedir(), "no-mcpm-here");
  rmSync(configDir(), { recursive: true, force: true });
  for (const name of APPS) rmSync(configOf(name), { force: true });
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), "Agentfile.yaml"), "# Agentfile\n");
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  delete process.env.AGENTBREW_MCPM_BIN;
  vi.restoreAllMocks();
});

describe.each([
  ["a registry entry with sse", () => addFromRegistry("sse")],
  ["mcp add --transport sse", () => agentbrew("mcp", "add", "s", "--url", URL_SSE, "--transport", "sse")],
  ["install --transport sse", () => agentbrew("install", "s", "--url", URL_SSE, "--transport", "sse")],
])("%s", (_route, add) => {
  beforeEach(async () => {
    start();
    await add();
  });

  it.each(Object.entries(ACCEPTS))("is written as SSE for %s", (name, entry) => {
    expect(readEntry(name)).toEqual(entry);
  });

  it.each(REFUSES)("is skipped and named for %s", (name) => {
    expect(readEntry(name)).toBeUndefined();
    expect(printed().filter((line) => line.includes("Skipping") && line.includes(name))).not.toEqual([]);
  });

  it("keeps the form through a later sync", async () => {
    await syncMcpServers({ quiet: true });
    expect(requireState()?.mcpServers?.find((server) => server.name === "s")).toMatchObject({ transport: "sse" });
    expect(readEntry("claude-code")).toEqual(ACCEPTS["claude-code"]);
  });
});

describe("the HTTP form", () => {
  beforeEach(() => start([], ["claude-code", "codex"]));

  it.each([
    ["a registry entry with streamable-http", () => addFromRegistry("streamable-http")],
    ["mcp add without --transport", () => agentbrew("mcp", "add", "s", "--url", URL_SSE)],
    ["mcp add --transport http", () => agentbrew("mcp", "add", "s", "--url", URL_SSE, "--transport", "http")],
  ])("is written for %s", async (_route, add) => {
    await add();

    expect(readEntry("claude-code")).toEqual({ type: "http", url: URL_SSE });
    expect(readEntry("codex")).toEqual({ url: URL_SSE });
  });

  it("is not guessed from an address that ends in /sse", async () => {
    await agentbrew("mcp", "add", "s", "--url", "https://s.example.com/sse");

    expect(readEntry("claude-code")).toEqual({ type: "http", url: "https://s.example.com/sse" });
  });

  it("returns when an SSE server is added again without --transport", async () => {
    await agentbrew("mcp", "add", "s", "--url", URL_SSE, "--transport", "sse");
    await agentbrew("mcp", "add", "s", "--url", URL_SSE);

    expect(readEntry("claude-code")).toEqual({ type: "http", url: URL_SSE });
    expect(readEntry("codex")).toEqual({ url: URL_SSE });
  });
});

const savedArgs = () => requireState()?.mcpServers?.find((server) => server.name === "s")?.args;

describe("a local server with its own --transport option", () => {
  beforeEach(() => start([], ["claude-code"]));

  it.each([
    [["--transport", "stdio"]],
    [["--transport=stdio"]],
    [["--transport", "sse"]],
    [["--port", "3000", "--transport", "stdio", "--verbose"]],
  ])("gets %j from mcp add", async (serverArgs) => {
    await agentbrew("mcp", "add", "s", "-c", "server", ...serverArgs);

    expect(savedArgs()).toEqual(serverArgs);
  });

  it.each([
    [["-a", "--transport", "stdio"]],
    [["--", "server", "--transport", "stdio"]],
  ])("gets its option from install %j", async (rest) => {
    const command = rest[0] === "--" ? [] : ["-c", "server"];

    await agentbrew("install", "s", ...command, ...rest);

    expect(savedArgs()).toEqual(["--transport", "stdio"]);
  });
});

describe("mcp add --url with --transport", () => {
  beforeEach(() => start([], ["claude-code"]));

  it.each([
    [["s", "--url", URL_SSE, "--transport=sse"]],
    [["--transport", "sse", "s", "--url", URL_SSE]],
  ])("reads the form from %j", async (args) => {
    await agentbrew("mcp", "add", ...args);

    expect(readEntry("claude-code")).toEqual({ type: "sse", url: URL_SSE });
  });

  it.each([[["--transport", "pigeon"]], [["--transport=stdio"]], [["--transport"]]])("refuses %j", async (form) => {
    await agentbrew("mcp", "add", "s", "--url", URL_SSE, ...form);

    expect(process.exitCode).toBe(1);
    expect(requireState()?.mcpServers ?? []).toEqual([]);
  });

  it("lists --transport in the help", () => {
    const program = buildTestProgram((p) => registerMcpCommands(p, async () => {}));
    const add = program.commands.find((c) => c.name() === "mcp")?.commands.find((c) => c.name() === "add");
    let help = "";
    add?.configureOutput({
      writeOut: (text) => {
        help += text;
      },
    });
    add?.outputHelp();

    expect(help).toContain("--transport <form>");
  });
});

it("writes Gemini HTTP with httpUrl and retires the owned SSE field", async () => {
  start([], ["gemini-cli"]);
  await agentbrew("mcp", "add", "s", "--url", URL_SSE);
  expect(readEntry("gemini-cli")).toEqual({ httpUrl: URL_SSE });
  await agentbrew("mcp", "add", "s", "--url", URL_SSE, "--transport", "sse");
  expect(readEntry("gemini-cli")).toEqual({ type: "sse", url: URL_SSE });
  expect(discoverMcpServers([app("gemini-cli")])[0]).toMatchObject({ url: URL_SSE, transport: "sse" });
  await agentbrew("mcp", "add", "s", "--url", URL_SSE, "--transport", "http");
  await syncMcpServers({ quiet: true });
  expect(readEntry("gemini-cli")).toEqual({ httpUrl: URL_SSE });
  const [server] = discoverMcpServers([app("gemini-cli")]);
  expect(server.url).toBe(URL_SSE);
  expect(server.transport).toBeUndefined();
});

it("leaves the entries of an old record as they are on disk", async () => {
  const url = "https://s.example.com/sse";
  const onDisk: Record<string, object> = {
    "claude-code": { type: "http", url },
    cline: { url },
    "kimi-cli": { url },
    "gemini-cli": { url, type: "http" },
  };
  for (const [name, entry] of Object.entries(onDisk)) {
    mkdirSync(dirname(configOf(name)), { recursive: true });
    writeFileSync(configOf(name), JSON.stringify({ mcpServers: { s: entry } }));
  }
  start([{ name: "s", command: "", args: [], env: {}, url, source: "user" }], Object.keys(onDisk));

  await syncMcpServers({ quiet: true });

  for (const [name, entry] of Object.entries(onDisk)) expect(readEntry(name)).toEqual(entry);
});

it("migrates only a bare same-address Gemini URL without a receipt", async () => {
  const path = configOf("gemini-cli");
  const url = URL_SSE;
  const personal = { url, timeout: 5000 };
  const other = { url: "https://other.example.com/events" };
  const mcpServers = { s: { url }, personal, other };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ mcpServers }));
  start(
    Object.keys(mcpServers).map((name) => ({ name, command: "", args: [], env: {}, url, source: "user" })),
    ["gemini-cli"],
  );
  await syncMcpServers({ quiet: true });
  expect(readEntry("gemini-cli")).toEqual({ httpUrl: url });
  expect(readEntry("gemini-cli", "personal")).toEqual(personal);
  expect(readEntry("gemini-cli", "other")).toEqual(other);
});

it("recognizes the legacy Gemini launch receipt across URL fields", () => {
  const old = { url: URL_SSE };
  const wanted = { httpUrl: URL_SSE };
  const key = "gemini-cli/s";
  const manifest = { hashes: {}, directMcpLaunches: { [key]: contentHash(launchOf(old)) } };
  expect(launchOf(wanted)).toBe(launchOf(old));
  expect(mayUpdateMcpEntry(manifest, key, old, wanted)).toBe(true);
  expect(mayUpdateMcpEntry(manifest, key, { ...old, timeout: 5000 }, wanted)).toBe(false);
});

it("keeps an owned Gemini httpUrl when wrapper registration fails", async () => {
  const url = "http://127.0.0.1:8098/mcp";
  start([{ name: "s", command: "", args: [], env: {}, url, source: "user" }], ["gemini-cli"]);
  await syncMcpServers({ quiet: true });
  expect(loadManifest().mcpEntryOwners?.["gemini-cli/s"]).toBeDefined();
  vi.spyOn(delegate, "isMcpmAvailable").mockReturnValue(true);
  vi.spyOn(delegate, "readMcpmServer").mockReturnValue(undefined);
  const register = vi.spyOn(delegate, "delegateMcpNew").mockReturnValue({ ok: false });
  await syncMcpServers({ quiet: true, prune: true });
  expect(register).toHaveBeenCalled();
  expect(readEntry("gemini-cli")).toEqual({ httpUrl: url });
});

describe("an entry that an app without SSE already has", () => {
  it.each(REFUSES)("stays in %s through sync --prune", async (name) => {
    start([], [name]);
    await agentbrew("mcp", "add", "s", "--url", URL_SSE);
    const before = readEntry(name);
    expect(before).toBeDefined();
    await agentbrew("mcp", "add", "s", "--url", URL_SSE, "--transport", "sse");

    await syncMcpServers({ quiet: true, prune: true });

    expect(readEntry(name)).toEqual(before);
    expect(printed().filter((line) => line.includes("Skipping") && line.includes("stays"))).not.toEqual([]);
  });
});

it("writes an SSE server in full when only the form differs from the catalog", () => {
  const shipped = loadCatalog().mcp_servers.find((server) => server.url);
  if (!shipped) throw new Error("the catalog has no URL server");
  const saved = {
    ...shipped,
    command: shipped.command ?? "",
    args: shipped.args ?? [],
    env: shipped.env ?? {},
    source: "user",
  } as McpServer;

  expect(buildEntry(saved)).toBe(shipped.name);
  expect(buildEntry({ ...saved, transport: "sse" })).toMatchObject({ name: shipped.name, transport: "sse" });
});

describe("an HTTP definition that comes back", () => {
  const http = { command: "", args: [], env: {}, url: URL_SSE };
  const sse = (): McpServer => ({ name: "s", ...http, transport: "sse", source: "agentfile" });

  it("replaces the SSE mark of an Agentfile owner", () => {
    const next = withMcpDefinitions(sse(), new Map([["/a/Agentfile.yaml", http]]));
    expect(next?.transport).toBeUndefined();
  });

  it("replaces the SSE mark with the personal settings", () => {
    const saved = { ...sse(), declaredBy: ["/a/Agentfile.yaml"], personalSettings: { ...http, source: "user" } };
    expect(withMcpDefinitions(saved as McpServer, new Map())?.transport).toBeUndefined();
  });

  it("replaces the SSE mark when only a newer owner is left", () => {
    const older = "/a/Agentfile.yaml";
    const newer = "/b/Agentfile.yaml";
    const target = { ...sse(), declaredBy: [newer, older], fallbackSettings: { [newer]: http } } as McpServer;

    expect(keepNewMcpOwners(target, { ...sse(), declaredBy: [older] } as McpServer)).toBe(true);
    expect(target.transport).toBeUndefined();
  });
});

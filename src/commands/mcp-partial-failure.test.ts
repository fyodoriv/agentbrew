import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "@iarna/toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A fault in one app, or in one server, leaves the others alone (#3234).
// The commands and the MCP writes run for real, in the scratch HOME.

import { applyAgentfile } from "../agentfile.js";
import { installMcpServer } from "../catalog/install-other.js";
import { loadManifest } from "../manifest.js";
import { requireState, saveState } from "../state.js";
import { removeMcpServer, syncMcpServers } from "../sync/mcp-sync.js";
import { AGENT_DEFINITIONS, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { registerCoreCommands } from "./cli-core.js";
import { registerInstallCommand } from "./cli-install.js";
import { registerMcpCommands } from "./cli-mcp.js";
import { buildTestProgram } from "./test-program.js";

// `autoSync` runs for real for the MCP part. The other parts have no part here.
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

const configDir = () => join(homedir(), ".config", "agentbrew");
const agentfile = () => join(configDir(), "Agentfile.yaml");

const app = (name: string) => {
  const def = AGENT_DEFINITIONS.find((agent) => agent.name === name);
  if (!def?.mcpConfig) throw new Error(`no MCP file for ${name}`);
  return { ...def, detected: true };
};
const configOf = (name: string) => expandHome(app(name).mcpConfig as string);

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const jsonServers = (name: string) =>
  Object.keys((JSON.parse(readFileSync(configOf(name), "utf8")) as { mcpServers?: object }).mcpServers ?? {});
const codexServers = () =>
  (parse(readFileSync(configOf("codex"), "utf8")) as { mcp_servers?: Record<string, { url?: string }> }).mcp_servers ??
  {};
const stateNames = () => (requireState()?.mcpServers ?? []).map((server) => server.name);
const printed = () =>
  [console.log, console.warn, console.error].flatMap((print) => vi.mocked(print).mock.calls.map((c) => c.join(" ")));

function start(apps: string[], mcpServers: McpServer[] = []): void {
  saveState({ agents: apps.map(app), sources: [], mcpServers, catalogVersion: "0.1.0" } as never);
}

async function agentbrew(...args: string[]): Promise<void> {
  process.argv = ["node", "agentbrew", ...args];
  const program = buildTestProgram((p) => {
    registerInstallCommand(p);
    registerMcpCommands(p, async () => true);
    registerCoreCommands(p);
  });
  await program.parseAsync(process.argv);
}

let savedArgv: string[];

beforeEach(() => {
  savedArgv = process.argv;
  process.exitCode = undefined;
  process.env.AGENTBREW_MCPM_BIN = join(homedir(), "no-mcpm-here");
  for (const dir of [".config/agentbrew", ".claude", ".kiro", ".codex"])
    rmSync(join(homedir(), dir), { recursive: true, force: true });
  rmSync(configOf("claude-code"), { force: true });
  write(agentfile(), "# Agentfile\n");
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  delete process.env.AGENTBREW_MCPM_BIN;
  vi.restoreAllMocks();
});

const URL_B = "https://b.example.com/mcp";
const URL_A = "https://a.example.com/mcp";
const ODD_HEADER = "Token ${A_TOKEN}";
const skipLines = () => printed().filter((line) => line.includes("Skipping") && line.includes("codex"));

describe("a server is added while one app file is broken", () => {
  beforeEach(() => {
    start(["claude-code", "kiro"]);
    write(configOf("kiro"), "{ broken");
  });

  it.each([
    ["mcp add", "b", () => agentbrew("mcp", "add", "b", "--url", URL_B)],
    ["install --url", "b", () => agentbrew("install", "b", "--url", URL_B)],
    ["install -- command", "b", () => agentbrew("install", "b", "--", "node", "b.js")],
    ["install @scope/name", "b", () => agentbrew("install", "@example/b")],
    ["install from the catalog", "b", () => installMcpServer({ name: "b", description: "b", url: URL_B } as never)],
  ])("is recorded and reaches the other app: %s", async (_route, name, add) => {
    const failure = await add().then(
      () => undefined,
      (error: unknown) => error as Error,
    );

    // The command fails, with one line that names the broken file.
    expect(failure?.message).toContain(configOf("kiro"));
    expect(failure?.message).not.toContain("\n");
    expect(stateNames()).toEqual([name]);
    expect(readFileSync(agentfile(), "utf8")).toContain(`name: ${name}`);
    expect(jsonServers("claude-code")).toEqual([name]);
    // Only the write that happened is recorded.
    expect(Object.keys(loadManifest().mcpEntryOwners ?? {})).toEqual([`claude-code/${name}`]);
  });

  it("stays through the Agentfile and `sync --prune`, and `mcp remove` finds it", async () => {
    await expect(agentbrew("mcp", "add", "b", "--url", URL_B)).rejects.toThrow(configOf("kiro"));
    write(configOf("kiro"), "{}");

    // The next `sync` reads the Agentfile first, and drops what it does not list.
    applyAgentfile(agentfile(), { authoritative: true, quiet: true });
    await syncMcpServers({ prune: true });
    expect(jsonServers("claude-code")).toEqual(["b"]);
    expect(jsonServers("kiro")).toEqual(["b"]);

    await removeMcpServer("b");
    expect(printed().join("\n")).toContain("'b' removed from registry");
    expect(jsonServers("claude-code")).toEqual([]);
    expect(jsonServers("kiro")).toEqual([]);
  });

  it("records an update of a server too", async () => {
    start(["claude-code", "kiro"], [{ name: "b", command: "old", args: [], env: {}, source: "user" }]);

    await expect(agentbrew("mcp", "add", "b", "--url", URL_B)).rejects.toThrow(configOf("kiro"));

    expect(requireState()?.mcpServers?.[0].url).toBe(URL_B);
    expect(readFileSync(agentfile(), "utf8")).toContain(URL_B);
  });
});

describe("a Codex header that mixes text with a variable", () => {
  const OLD_A = '[mcp_servers.a]\nurl = "https://old.example.com/mcp"\n';
  const odd = (name: string, url = `https://${name}.example.com/mcp`): McpServer => ({
    name,
    command: "",
    args: [],
    env: {},
    url,
    headers: { Authorization: "Token ${A_TOKEN}" },
    source: "user",
  });
  // A variable in a form that Codex takes, so agentbrew writes it itself, with and without mcpm.
  const plain = (name: string, url: string): McpServer => ({
    ...odd(name, url),
    headers: { Authorization: "Bearer ${B_TOKEN}" },
  });

  function fakeMcpm(): string {
    const bin = join(homedir(), "fake-mcpm");
    write(bin, "#!/bin/sh\necho 2.0.0\n");
    chmodSync(bin, 0o755);
    return bin;
  }

  it.each([
    ["without mcpm", "https", false],
    ["with mcpm", "https", true],
    ["without mcpm", "http", false],
    ["with mcpm", "http", true],
  ])("holds back that server only, %s, %s", async (_case, scheme, mcpm) => {
    if (mcpm) process.env.AGENTBREW_MCPM_BIN = fakeMcpm();
    write(configOf("codex"), OLD_A);
    const a = odd("a", `${scheme}://a.example.com/mcp`);
    const run = async (servers: McpServer[], prune = false) => {
      start(["codex"], servers);
      vi.mocked(console.log).mockClear();
      vi.mocked(console.warn).mockClear();
      vi.mocked(console.error).mockClear();
      await syncMcpServers({ prune });
      expect(process.exitCode).toBeUndefined();
      expect(codexServers().a).toEqual({ url: "https://old.example.com/mcp" });
      expect(skipLines()).toHaveLength(1);
      expect(skipLines()[0]).toContain("(a)");
      expect(skipLines()[0]).toContain("Bearer ${NAME}");
    };

    await run([a, plain("b", `${scheme}://b.example.com/mcp`)]);
    expect(codexServers().b?.url).toBe(`${scheme}://b.example.com/mcp`);

    await run([a, plain("b", `${scheme}://b2.example.com/mcp`)]);
    expect(codexServers().b?.url).toBe(`${scheme}://b2.example.com/mcp`);

    await run([a, plain("b", `${scheme}://b2.example.com/mcp`)], true);
    await removeMcpServer("b");
    expect(codexServers()).toEqual({ a: { url: "https://old.example.com/mcp" } });
  });

  it("names every such server in one line, and writes each good one", async () => {
    start(["codex"], [odd("a"), odd("c"), plain("b", URL_B), plain("d", "https://d.example.com/mcp")]);

    await syncMcpServers();

    expect(Object.keys(codexServers()).sort()).toEqual(["b", "d"]);
    expect(skipLines()).toHaveLength(1);
    expect(skipLines()[0]).toContain("(a, c)");
  });
});

describe("a person who adds a server that Codex cannot hold is told once", () => {
  const KEPT: McpServer = { name: "b", command: "", args: [], env: {}, url: URL_B, source: "discovered" };

  function importBundle(): Promise<void> {
    const file = join(homedir(), "bundle.json");
    const server = { name: "a", url: URL_A, headers: { Authorization: ODD_HEADER }, source: "user" };
    write(file, JSON.stringify({ version: "1", mcpServers: [server], sources: [] }));
    return agentbrew("import", "--bundle", file);
  }

  it.each([
    ["mcp add", () => agentbrew("mcp", "add", "a", "--url", URL_A, "--headers", `Authorization=${ODD_HEADER}`)],
    ["install --url", () => agentbrew("install", "a", "--url", URL_A, "--headers", `Authorization=${ODD_HEADER}`)],
    [
      "install from the catalog",
      () =>
        installMcpServer({ name: "a", description: "a", url: URL_A, headers: { Authorization: ODD_HEADER } } as never),
    ],
    ["import --bundle", importBundle],
  ])("%s", async (_route, add) => {
    start(["codex"], [KEPT]);

    await add();

    // The write of the good server went through.
    expect(Object.keys(codexServers())).toEqual(["b"]);
    expect(stateNames().sort()).toEqual(["a", "b"]);
    expect(skipLines()).toHaveLength(1);
    expect(skipLines()[0]).toContain("(a)");
  });
});

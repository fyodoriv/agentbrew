import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Add, install, apply and sync run for real, in the scratch HOME. The one change:
// the sync after a command runs its MCP module only, because no other module owns
// a server.
vi.mock("../sync-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sync-runner.js")>();
  return {
    ...actual,
    autoSync: () =>
      actual.runSyncWithErrorCollection(
        actual.buildSyncModules({ quiet: true }).filter((module) => module.name === "mcp"),
        { installAgentfileItems: true, skipAgentfileRulesCheck: true, syncModules: ["mcp"] },
      ),
  };
});

import { addSource } from "../add-source.js";
import { addSkillToAgentfile, applyAgentfile, globalAgentfileDir } from "../agentfile.js";
import { loadCatalog } from "../catalog/types.js";
import { saveState } from "../state.js";
import { autoSync, buildSyncModules, runSyncWithErrorCollection } from "../sync-runner.js";
import { registerCoreCommands } from "./cli-core.js";
import { registerInstallCommand } from "./cli-install.js";
import { registerMcpCommands } from "./cli-mcp.js";
import { buildTestProgram } from "./test-program.js";

interface Entry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

const configDir = () => join(homedir(), ".config", "agentbrew");
const agentConfig = () => join(homedir(), ".kiro", "settings", "mcp.json");
const DOCS_URL = "https://docs.example.com/mcp";
const DOCS_AUTH = "Bearer ${DOCS_TOKEN}";
let savedArgv: string[];

async function agentbrew(...args: string[]): Promise<void> {
  process.argv = ["node", "agentbrew", ...args];
  const program = buildTestProgram((p) => {
    registerInstallCommand(p);
    registerMcpCommands(p, autoSync);
    registerCoreCommands(p);
  });
  await program.parseAsync(process.argv);
}

/** `agentbrew sync`, the MCP part: it prunes by default. */
async function syncTwice(): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    await runSyncWithErrorCollection(
      buildSyncModules({ quiet: true, prune: true }).filter((module) => module.name === "mcp"),
      { skipAgentfileRulesCheck: true, syncModules: ["mcp"] },
    );
  }
}

const agentServers = (): Record<string, Entry> => JSON.parse(readFileSync(agentConfig(), "utf8")).mcpServers ?? {};
const stateServers = (): Array<Entry & { name: string }> =>
  (yaml.load(readFileSync(join(configDir(), "state.yaml"), "utf8")) as { mcpServers?: never[] }).mcpServers ?? [];
const stateServer = (name: string) => stateServers().find((server) => server.name === name);
const agentfileText = () => readFileSync(join(configDir(), "Agentfile.yaml"), "utf8");

const addTool = () => agentbrew("install", "tool", "--command", "node", "--args", "tool.js");

beforeEach(() => {
  savedArgv = process.argv;
  process.exitCode = undefined;
  process.env.AGENTBREW_MCPM_BIN = join(homedir(), "no-mcpm-here");
  for (const dir of [configDir(), join(homedir(), ".kiro")]) rmSync(dir, { recursive: true, force: true });
  // No project Agentfile: the sync must not read the one of this repository.
  vi.spyOn(process, "cwd").mockReturnValue(mkdtempSync(join(homedir(), "project-")));
  mkdirSync(configDir(), { recursive: true });
  mkdirSync(join(homedir(), ".kiro", "settings"), { recursive: true });
  writeFileSync(agentConfig(), '{ "mcpServers": {} }\n');
  saveState({
    agents: [{ name: "kiro", detected: true, skillsDir: join(homedir(), ".kiro", "skills"), mcpConfig: agentConfig() }],
    sources: [],
    // `init` found this one in an agent. It belongs to no Agentfile.
    mcpServers: [{ name: "found-server", command: "node", args: ["found.js"], env: {}, source: "discovered" }],
    catalogVersion: "0.1.0",
  } as never);
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  delete process.env.AGENTBREW_MCPM_BIN;
  vi.restoreAllMocks();
});

describe("import with one config that cannot be read", () => {
  it("syncs the others and exits with 1", async () => {
    const broken = join(homedir(), ".claude.json");
    writeFileSync(broken, "{");

    await agentbrew("import");

    expect(agentServers()["found-server"]).toBeDefined();
    expect(process.exitCode).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("not read"));
    expect(readFileSync(broken, "utf8")).toBe("{");
    rmSync(broken);
  });
});

describe("the first install keeps the servers a person added before", () => {
  it("keeps a server from `mcp add`, with its env", async () => {
    await agentbrew("mcp", "add", "added-server", "--command", "node", "--args", "server.js", "--env", "MODE=own");
    expect(existsSync(join(configDir(), "Agentfile.yaml"))).toBe(false);

    await addTool();
    await syncTwice();

    const expected = { command: "node", args: ["server.js"], env: { MODE: "own" } };
    expect(agentServers()["added-server"]).toMatchObject(expected);
    expect(stateServer("added-server")).toMatchObject(expected);
    expect(agentServers().tool).toBeDefined();
  });

  it("keeps the url and headers of a remote server", async () => {
    await agentbrew("mcp", "add", "docs", "--url", DOCS_URL, "--headers", `Authorization=${DOCS_AUTH}`);

    await addTool();
    await syncTwice();

    expect(stateServer("docs")).toMatchObject({ url: DOCS_URL, headers: { Authorization: DOCS_AUTH } });
    expect(agentServers().docs?.headers?.Authorization).toContain("DOCS_TOKEN");
  });

  it("keeps the person's own settings under a catalog name", async () => {
    const name = loadCatalog().mcp_servers.find((s) => s.command && s.name !== "playwright")?.name ?? "";
    expect(name).not.toBe("");
    await agentbrew("mcp", "add", name, "--command", "node", "--args", "mine.js");

    await addTool();
    await syncTwice();

    expect(stateServer(name)).toMatchObject({ command: "node", args: ["mine.js"] });
  });

  it("keeps it when the first install is a skill", async () => {
    await agentbrew("mcp", "add", "added-server", "--command", "node", "--args", "server.js");

    addSkillToAgentfile(globalAgentfileDir(), "some-skill");
    await syncTwice();

    expect(agentServers()["added-server"]).toMatchObject({ args: ["server.js"] });
    expect(stateServer("added-server")).toBeDefined();
  });

  it("keeps an imported server that an Agentfile listed on the other machine", async () => {
    const bundle = join(homedir(), "bundle.yaml");
    const imported = { name: "imported-server", command: "node", args: ["imported.js"], env: {}, source: "agentfile" };
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [imported], sources: [] }));
    await agentbrew("import", "--bundle", bundle);

    await addTool();
    await syncTwice();

    expect(agentServers()["imported-server"]).toMatchObject({ args: ["imported.js"] });
    expect(stateServer("imported-server")).toBeDefined();
  });

  it("keeps a bundle server through automatic sync with an existing Agentfile", async () => {
    writeFileSync(join(configDir(), "Agentfile.yaml"), "mcp: []\n");
    const bundle = join(homedir(), "bundle.yaml");
    const server = { name: "demo", command: "node", args: ["demo.js"], env: {}, source: "user" };
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [server], sources: [] }));

    await agentbrew("import", "--bundle", bundle, "--dry-run");
    expect(agentfileText()).toBe("mcp: []\n");
    await agentbrew("import", "--bundle", bundle);
    expect(stateServer("demo")).toMatchObject({ args: ["demo.js"] });
    await syncTwice();
    expect(agentServers().demo).toMatchObject({ args: ["demo.js"] });

    server.args = ["updated.js"];
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [server], sources: [] }));
    await agentbrew("import", "--bundle", bundle);
    expect(stateServer("demo")).toMatchObject({ args: ["demo.js"] });
    await agentbrew("import", "--bundle", bundle, "--replace");
    expect(agentServers().demo).toMatchObject({ args: ["updated.js"] });
  });

  it("keeps credentials from older bundles out of the Agentfile", async () => {
    writeFileSync(join(configDir(), "Agentfile.yaml"), "mcp: []\n");
    const bundle = join(homedir(), "bundle.yaml");
    const server = { name: "demo", command: "node", env: { API_KEY: "example-value" }, source: "user" };
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [server], sources: [] }));
    await agentbrew("import", "--bundle", bundle);

    expect(agentfileText()).not.toContain("example-value");
    expect(stateServer("demo")).toBeDefined();
  });

  it("retires the old declaration when its replacement belongs only in state", async () => {
    await addTool();
    const bundle = join(homedir(), "bundle.yaml");
    const server = {
      name: "tool",
      command: "node",
      args: ["new.js"],
      env: { API_KEY: "example-value" },
      source: "user",
    };
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [server], sources: [] }));
    await agentbrew("import", "--bundle", bundle, "--replace");
    await syncTwice();
    expect(agentfileText()).not.toContain("example-value");
    expect(stateServer("tool")).toMatchObject({ args: ["new.js"], env: server.env });
  });

  it("keeps an imported source without skills when the Agentfile lists sources", async () => {
    writeFileSync(join(configDir(), "Agentfile.yaml"), "sources: []\n");
    const bundle = join(homedir(), "bundle.yaml");
    const source = { url: "example/demo", type: "github", skillsInstalled: [] };
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [], sources: [source] }));
    await agentbrew("import", "--bundle", bundle);
    // The MCP-only auto-sync above does not apply sources.
    applyAgentfile(configDir(), { authoritative: true, quiet: true, includeSkillInstallReport: false });
    expect(agentfileText()).toContain(source.url);
    expect(yaml.load(readFileSync(join(configDir(), "state.yaml"), "utf8"))).toMatchObject({ sources: [source] });
  });

  it("tracks one source after importing and adding the same local folder", async () => {
    writeFileSync(join(configDir(), "Agentfile.yaml"), "sources: []\n");
    const folder = join(homedir(), "demo-source");
    mkdirSync(folder, { recursive: true });
    const bundle = join(homedir(), "bundle.yaml");
    const source = { url: "~/demo-source", type: "local", skillsInstalled: [] };
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [], sources: [source] }));
    await agentbrew("import", "--bundle", bundle);
    expect(agentfileText()).toContain("~/demo-source");
    expect(agentfileText()).not.toContain(folder);
    applyAgentfile(configDir(), { authoritative: true, quiet: true, includeSkillInstallReport: false });
    expect(await addSource(folder, {})).toBe(true);
    expect(yaml.load(readFileSync(join(configDir(), "state.yaml"), "utf8"))).toMatchObject({
      sources: [{ url: folder }],
    });
  });

  it("keeps source logins from old bundles out of the Agentfile and state", async () => {
    writeFileSync(join(configDir(), "Agentfile.yaml"), "sources: []\n");
    const bundle = join(homedir(), "bundle.yaml");
    const source = { url: "https://user:example-value@example.com/demo", type: "url", skillsInstalled: [] };
    writeFileSync(bundle, yaml.dump({ version: "1", mcpServers: [], sources: [source] }));
    await agentbrew("import", "--bundle", bundle);
    expect(agentfileText()).not.toContain("example-value");
    expect(readFileSync(join(configDir(), "state.yaml"), "utf8")).not.toContain("example-value");
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain("example-value");
  });

  it("lets only the owner read the new global Agentfile", async () => {
    await agentbrew("mcp", "add", "added-server", "--command", "node", "--env", "MODE=own");

    await addTool();

    expect(statSync(join(configDir(), "Agentfile.yaml")).mode & 0o777).toBe(0o600);
  });

  it("keeps a server away after the person removed it from the Agentfile", async () => {
    await agentbrew("mcp", "add", "added-server", "--command", "node", "--args", "server.js");
    await addTool();
    const file = join(configDir(), "Agentfile.yaml");
    const listed = yaml.load(agentfileText()) as { mcp: Array<{ name: string }> };
    writeFileSync(file, yaml.dump({ ...listed, mcp: listed.mcp.filter((e) => e.name !== "added-server") }));

    await agentbrew("install", "other", "--command", "node", "--args", "other.js");
    await syncTwice();

    expect(agentfileText()).not.toContain("added-server");
    expect(stateServer("added-server")).toBeUndefined();
    expect(agentServers()["added-server"]).toBeUndefined();
  });

  it("does not take over a server that `init` found", async () => {
    await addTool();
    await syncTwice();

    expect(agentfileText()).not.toContain("found-server");
    expect(stateServer("found-server")).toBeDefined();
  });
});

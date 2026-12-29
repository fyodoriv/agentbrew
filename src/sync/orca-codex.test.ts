import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import TOML from "@iarna/toml";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyAgentfile } from "../agentfile-apply.js";
import { createTestContext } from "../core/context.js";
import { saveManifest } from "../manifest.js";
import { findOrcaMcpDuplicates } from "../mcp/orca-ownership.js";
import { loadState, saveState } from "../state.js";
import { entryRecord } from "./mcp-ownership.js";
import { syncMcpServers } from "./mcp-sync.js";
import { syncRules } from "./rules-sync.js";
import { syncSkills } from "./skills-sync.js";

vi.mock("./mcp-delegate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mcp-delegate.js")>()),
  isMcpmAvailable: () => false,
}));

const config = readFileSync(new URL("./fixtures/orca-codex.toml", import.meta.url), "utf-8");
const rules = "# Orca owner rules\n\n";
const homes = () => {
  const orca = join(homedir(), "Library", "Application Support", "orca");
  return {
    orca,
    runtime: join(orca, "codex-runtime-home", "home"),
    account: join(orca, "codex-accounts", "example", "home"),
    missing: join(orca, "codex-accounts", "missing", "home"),
    botTools: join(orca, "mcp-servers", ".orca", "bot-tools.json"),
  };
};

beforeEach(() => {
  rmSync(join(homedir(), "Library", "Application Support", "orca"), { recursive: true, force: true });
  const project = join(homedir(), "example-project");
  const source = join(project, "skills", "example-skill");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: example-skill\ndescription: Fixture\n---\nExample.\n");
  mkdirSync(join(homedir(), ".config", "agentbrew"), { recursive: true });
  writeFileSync(join(homedir(), ".config", "agentbrew", "shared-rules.md"), "# Shared rules\n");
  saveState({
    catalogVersion: "fixture",
    agents: [{ name: "codex", detected: true, skillsDir: "~/.codex/skills" }],
    mcpServers: [{ name: "example-server", command: "example-tool", args: [], env: {}, source: "user" }],
  });
  writeFileSync(join(project, "Agentfile.yaml"), "skillDirectories: [skills]\n");
  applyAgentfile(project, { quiet: true, authoritative: false });
});

function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function syncCodexSurfaces(dryRun = false) {
  const options = { quiet: true, dryRun };
  await syncMcpServers(options);
  await syncRules(options);
  await syncSkills(options);
}

describe("sync for Codex in Orca", () => {
  it("previews changes and adds only managed entries to both existing home layouts", async () => {
    const { runtime, account, missing } = homes();
    mkdirSync(join(missing, ".."), { recursive: true });
    for (const home of [runtime, account]) {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.toml"), config);
    }
    writeFileSync(join(runtime, "AGENTS.md"), rules);

    await syncCodexSurfaces(true);
    expect(readFileSync(join(runtime, "config.toml"), "utf-8")).toBe(config);
    expect(readFileSync(join(runtime, "AGENTS.md"), "utf-8")).toBe(rules);
    expect(existsSync(join(runtime, "skills"))).toBe(false);

    await syncCodexSurfaces();
    for (const home of [runtime, account]) {
      const updated = readFileSync(join(home, "config.toml"), "utf-8");
      expect(updated).toContain(config);
      expect(TOML.parse(updated).mcp_servers).toMatchObject({
        owner: { command: "owner-tool" },
        "example-server": { command: "example-tool" },
      });
      expect(readFileSync(join(home, "AGENTS.md"), "utf-8")).toContain("# agentbrew\n\n# Shared rules");
      expect(readlinkSync(join(home, "skills", "example-skill"))).toBe(
        join(homedir(), "example-project", "skills", "example-skill"),
      );
    }
    expect(readFileSync(join(runtime, "AGENTS.md"), "utf-8")).toMatch(/^# Orca owner rules\n\n/);
    expect(existsSync(missing)).toBe(false);
  });

  it("refuses variable arguments in Orca as well as terminal Codex", async () => {
    const { runtime } = homes();
    mkdirSync(runtime, { recursive: true });
    const state = loadState()!;
    state.mcpServers!.push({ ...state.mcpServers![0], name: "docs", args: ["--dir", "${DOCS_DIR}"] });
    const ctx = createTestContext(state);
    const warn = vi.spyOn(ctx.logger, "warn");
    await syncMcpServers({}, ctx);
    expect(TOML.parse(readFileSync(join(runtime, "config.toml"), "utf-8")).mcp_servers).not.toHaveProperty("docs");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("codex, codex (Orca) (docs)"));
  });

  it("keeps a refused Orca entry on upgrade and prunes a retired managed entry", async () => {
    const { runtime } = homes();
    mkdirSync(runtime, { recursive: true });
    const file = join(runtime, "config.toml");
    const entries = () => TOML.parse(readFileSync(file, "utf-8")).mcp_servers;
    const state = loadState()!;
    const docs = { ...state.mcpServers![0], name: "docs", args: ["--dir", "old"] };
    saveState({ ...state, mcpServers: [docs, { ...docs, name: "retired" }] });
    await syncMcpServers({ quiet: true });
    expect(entries()).toHaveProperty("retired");

    saveState({ ...state, mcpServers: [{ ...docs, args: ["--dir", "${DOCS_DIR}"] }] });
    await syncMcpServers({ quiet: true, prune: true });

    const after = entries();
    expect(after).toMatchObject({ docs: { command: docs.command, args: docs.args } });
    expect(after).not.toHaveProperty("retired");
  });

  it("leaves the Orca directory absent when Orca has no home", async () => {
    await syncMcpServers({ quiet: true });
    await syncRules({ quiet: true });
    await syncSkills({ quiet: true });
    expect(existsSync(homes().runtime)).toBe(false);
    expect(existsSync(homes().account)).toBe(false);
  });

  it("updates and prunes managed MCP entries while keeping foreign settings and native links", async () => {
    const { runtime } = homes();
    const file = join(runtime, "config.toml");
    const skills = join(runtime, "skills");
    mkdirSync(skills, { recursive: true });
    symlinkSync("/example/native-skill", join(skills, "example-skill"));
    writeFileSync(file, config);
    await syncMcpServers({ quiet: true });
    const state = loadState()!;
    state.mcpServers![0].command = "updated-tool";
    saveState(state);
    await syncMcpServers({ quiet: true });
    const updated = readFileSync(file, "utf-8");
    expect(updated).toContain(config);
    expect(TOML.parse(updated).mcp_servers).toMatchObject({ "example-server": { command: "updated-tool" } });

    saveState({ ...state, mcpServers: [] });
    await syncMcpServers({ quiet: true, prune: true });
    const pruned = readFileSync(file, "utf-8");
    expect(pruned).toContain(config);
    expect(TOML.parse(pruned).mcp_servers).toEqual({ owner: { command: "owner-tool" } });

    await syncSkills({ quiet: true });
    expect(readlinkSync(join(skills, "example-skill"))).toBe("/example/native-skill");
  });

  it("keeps plain entries and skips a stdio entry that would hide an Orca URL tool", async () => {
    const { orca, runtime, account, botTools } = homes();
    mkdirSync(runtime, { recursive: true });
    mkdirSync(account, { recursive: true });
    mkdirSync(join(botTools, ".."), { recursive: true });
    const url = "https://example.com/mcp";
    writeFileSync(
      botTools,
      JSON.stringify({
        servers: [
          { name: "playwright", command: "orca-tool" },
          { name: "memory", url },
          { name: "levels", url },
        ],
      }),
    );
    const state = loadState()!;
    const server = state.mcpServers![0];
    state.mcpServers!.push(
      { ...server, name: "playwright" },
      { ...server, name: "memory", url },
      { ...server, name: "levels" },
    );
    saveState(state);

    const context = createTestContext(state);
    const log = vi.spyOn(context.logger, "log");
    await syncMcpServers({ verbose: true }, context);
    for (const home of [runtime, account]) {
      const entries = TOML.parse(readFileSync(join(home, "config.toml"), "utf-8")).mcp_servers;
      expect(entries).toMatchObject({
        "example-server": { command: "example-tool" },
        playwright: { command: "example-tool" },
        memory: { url },
      });
      expect(entries).not.toHaveProperty("levels");
    }
    const terminal = TOML.parse(readFileSync(join(homedir(), ".codex", "config.toml"), "utf-8")).mcp_servers;
    expect(terminal).toHaveProperty("levels");
    expect(log.mock.calls.filter(([line]) => line.includes("would hide Orca's URL tool"))).toEqual([
      ["  Skipping levels in Orca homes because its stdio entry would hide Orca's URL tool."],
    ]);
    expect(findOrcaMcpDuplicates(state, orca)).toEqual(["memory", "playwright"]);
  });

  it.each([
    {
      name: "memory",
      orcaRegistration: { url: "https://example.com/memory" },
      agentbrewChange: {},
    },
    {
      name: "search",
      orcaRegistration: { command: "orca-tool" },
      agentbrewChange: { quarantine: { reason: "fixture withdrawal", since: "2026-12-23T00:00:00Z" } },
    },
  ])("reports no Orca overlap when sync skips or withdraws $name", async ({
    name,
    orcaRegistration,
    agentbrewChange,
  }) => {
    const { orca, runtime, botTools } = homes();
    mkdirSync(runtime, { recursive: true });
    mkdirSync(join(botTools, ".."), { recursive: true });
    const state = loadState()!;
    const server = { ...state.mcpServers![0], name };
    state.mcpServers!.push(server);
    saveState(state);
    await syncMcpServers({ quiet: true });
    const configPath = join(runtime, "config.toml");
    expect(TOML.parse(readFileSync(configPath, "utf-8")).mcp_servers).toHaveProperty(name);

    Object.assign(server, agentbrewChange);
    saveState(state);
    writeFileSync(botTools, JSON.stringify({ servers: [{ name, ...orcaRegistration }] }));
    await syncMcpServers({ quiet: true, prune: true });

    expect(TOML.parse(readFileSync(configPath, "utf-8")).mcp_servers).not.toHaveProperty(name);
    expect(findOrcaMcpDuplicates(state, orca)).toEqual([]);
  });

  it("prunes a previously managed stdio collision and preserves a same-name URL entry", async () => {
    const { runtime, account, botTools } = homes();
    for (const home of [runtime, account]) mkdirSync(home, { recursive: true });
    mkdirSync(join(botTools, ".."), { recursive: true });
    const state = loadState()!;
    state.mcpServers!.push({ ...state.mcpServers![0], name: "levels" });
    saveState(state);
    await syncMcpServers({ quiet: true });
    const runtimeConfig = join(runtime, "config.toml");
    const accountConfig = join(account, "config.toml");
    const runtimeBefore = readFileSync(runtimeConfig, "utf-8");
    const accountUrl = '[mcp_servers.levels]\nurl = "https://example.com/account"\n';
    writeFileSync(accountConfig, accountUrl);
    writeFileSync(botTools, JSON.stringify({ servers: [{ name: "levels", url: "https://example.com/orca" }] }));
    await syncMcpServers({ quiet: true, prune: true, dryRun: true });
    expect(readFileSync(runtimeConfig, "utf-8")).toBe(runtimeBefore);
    await syncMcpServers({ quiet: true, prune: true });
    expect(TOML.parse(readFileSync(runtimeConfig, "utf-8")).mcp_servers).not.toHaveProperty("levels");
    expect(readFileSync(accountConfig, "utf-8")).toContain(accountUrl);
  });

  it("warns once and skips Orca homes when the bot tool file is malformed", async () => {
    const { runtime, botTools } = homes();
    mkdirSync(runtime, { recursive: true });
    mkdirSync(join(botTools, ".."), { recursive: true });
    writeFileSync(botTools, "{ malformed");
    const context = createTestContext(loadState()!);
    const warn = vi.spyOn(context.logger, "warn");
    await syncMcpServers({}, context);
    expect(warn.mock.calls.filter(([line]) => line.includes("Skipping Orca MCP sync"))).toHaveLength(1);
    expect(existsSync(join(runtime, "config.toml"))).toBe(false);
  });

  it("leaves config, rules, and skill links unchanged on the second sync", async () => {
    const { runtime } = homes();
    mkdirSync(runtime, { recursive: true });
    await syncCodexSurfaces();
    const configPath = join(runtime, "config.toml");
    const rulesPath = join(runtime, "AGENTS.md");
    const skillPath = join(runtime, "skills", "example-skill");
    const snapshot = () => ({
      config: [digest(configPath), lstatSync(configPath).ino],
      rules: [digest(rulesPath), lstatSync(rulesPath).ino],
      skill: [readlinkSync(skillPath), lstatSync(skillPath).ino],
    });
    const before = snapshot();
    await syncCodexSurfaces();
    expect(snapshot()).toEqual(before);
  });

  it("leaves auth and Orca account metadata unchanged", async () => {
    const { account } = homes();
    mkdirSync(account, { recursive: true });
    const files = [join(account, "auth.json"), join(account, "..", "account.json")];
    for (const file of files) writeFileSync(file, JSON.stringify({ fixture: "placeholder" }));
    const before = files.map(digest);
    await syncCodexSurfaces(true);
    expect(files.map(digest)).toEqual(before);
    await syncCodexSurfaces();
    expect(files.map(digest)).toEqual(before);
  });

  it("re-pins managed catalog entries in an Orca home without changing unrelated bytes", async () => {
    const { runtime } = homes();
    mkdirSync(runtime, { recursive: true });
    const codex = join(homedir(), ".codex");
    mkdirSync(codex, { recursive: true });
    const configPath = join(runtime, "config.toml");
    const codexConfigPath = join(codex, "config.toml");
    // An earlier test in this file leaves entries that no record covers: they would be kept.
    rmSync(codexConfigPath, { force: true });
    writeFileSync(
      configPath,
      `${config}\n[mcp_servers.tasks-mcp]\ncommand = "npx"\nargs = ["-y", "tasks-mcp@latest"]\n`,
    );
    // The sweeps repair only what agentbrew can show it wrote.
    const written = entryRecord({ command: "npx", args: ["-y", "tasks-mcp@latest"] });
    saveManifest({
      hashes: {},
      managedMcpServers: ["tasks-mcp"],
      mcpEntryOwners: { "codex (Orca runtime)/tasks-mcp": written },
    });
    const state = loadState()!;
    state.mcpServers!.push({
      name: "playwright",
      command: "npm",
      args: ["exec", "--", "@playwright/mcp@latest", "--isolated"],
      env: {},
      source: "user",
    });
    saveState(state);
    await syncMcpServers({ quiet: true });
    const updated = readFileSync(configPath, "utf-8");
    expect(updated).toContain(config);
    expect(updated).toContain('"@playwright/mcp@0.0.87"');
    expect(TOML.parse(updated).mcp_servers).toMatchObject({
      "tasks-mcp": { command: "npx", args: ["-y", "tasks-mcp@0.10.2"] },
    });
    expect(readFileSync(codexConfigPath, "utf-8")).toContain('"@playwright/mcp@0.0.87"');
    const manifest = join(homedir(), ".config", "agentbrew", "manifest.json");
    const snapshot = () => [configPath, codexConfigPath, manifest].map((path) => [digest(path), lstatSync(path).ino]);
    const first = snapshot();
    await syncMcpServers({ quiet: true });
    expect(snapshot()).toEqual(first);
  });
});

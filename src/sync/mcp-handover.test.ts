// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the placeholders are the data under test
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkMcpmLiteralPlaceholders } from "../drift-checks/mcp.js";
import type { Manifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import { AGENT_DEFINITIONS, type AgentConfig, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { handOverDirectServers } from "./mcp-handover.js";

const VALUE = "fixture-value-not-a-secret";
const server: McpServer = {
  name: "fixture",
  command: "npx",
  args: ["-y", "fixture-mcp"],
  env: { FIXTURE_TOKEN: "${FIXTURE_TOKEN}" },
  source: "catalog",
};
const wrapper = { command: "mcpm", args: ["run", "fixture"] };

const agentNamed = (name: string): AgentConfig => ({
  ...(AGENT_DEFINITIONS.find((def) => def.name === name) as AgentConfig),
  detected: true,
});
const claude = agentNamed("claude-code");
const claudePath = () => expandHome(claude.mcpConfig ?? "");

let root: string;
let warnings: string[];
let receipts: Record<string, string>;
let manifest: Manifest;

const definitionPath = () => join(root, "servers.json");
const uninstallLog = () => join(root, "calls.log");
const writeDefinition = (over: Partial<McpServer> = {}) =>
  writeFileSync(definitionPath(), JSON.stringify({ fixture: { ...server, ...over } }));
const writeClaude = (mcpServers: Record<string, unknown>) =>
  writeFileSync(claudePath(), JSON.stringify({ mcpServers }));
const claudeEntries = () => JSON.parse(readFileSync(claudePath(), "utf-8")).mcpServers;

interface RunOptions {
  prune?: boolean;
  dryRun?: boolean;
  failWrite?: boolean;
  agent?: AgentConfig;
  input?: McpServer;
  /** A second writer, right after the direct entry is written. */
  meanwhile?: () => void;
}

function run(options: RunOptions = {}) {
  return handOverDirectServers([options.agent ?? claude], [options.input ?? server], {
    manifest,
    receipts,
    dryRun: options.dryRun ?? false,
    prune: options.prune ?? true,
    warn: (line) => warnings.push(line),
    write: (agent, input) => {
      if (options.failWrite) return { added: 0, updated: 0, pruned: 0, error: "disk full" };
      if (options.dryRun) return { added: 1, updated: 0, pruned: 0 };
      const adapter = getAdapter(agent);
      const path = expandHome(agent.mcpConfig ?? "");
      const entries = adapter.readEntries(path, "mcpServers");
      entries[input.name] = adapter.toEntry(input, agent.name);
      adapter.writeEntries(path, entries, "mcpServers");
      options.meanwhile?.();
      return { added: 1, updated: 0, pruned: 0 };
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agentbrew-handover-"));
  warnings = [];
  receipts = {};
  manifest = { hashes: {} };
  const fakeMcpm = join(root, "mcpm.sh");
  writeFileSync(fakeMcpm, `#!/bin/sh\necho "$@" >> "${uninstallLog()}"\n`);
  chmodSync(fakeMcpm, 0o755);
  process.env.AGENTBREW_MCPM_BIN = fakeMcpm;
  process.env.AGENTBREW_MCPM_CONFIG_DIR = root;
  process.env.FIXTURE_TOKEN = VALUE;
  mkdirSync(join(claudePath(), ".."), { recursive: true });
  writeClaude({ mcpm_fixture: wrapper });
  writeDefinition();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(claudePath(), { force: true });
  delete process.env.AGENTBREW_MCPM_BIN;
  delete process.env.AGENTBREW_MCPM_CONFIG_DIR;
  delete process.env.FIXTURE_TOKEN;
});

describe("handOverDirectServers", () => {
  it("writes the direct entry, then removes the entry and definition agentbrew wrote", () => {
    const [result] = run();
    expect(result).toMatchObject({ added: 1, pruned: 1 });
    expect(Object.keys(claudeEntries())).toEqual(["fixture"]);
    expect(readFileSync(uninstallLog(), "utf-8")).toContain("fixture");
    expect(warnings).toEqual([]);
  });

  it("keeps the old entry when the direct write fails", () => {
    run({ failWrite: true });
    expect(claudeEntries()).toEqual({ mcpm_fixture: wrapper });
    expect(existsSync(uninstallLog())).toBe(false);
  });

  it("keeps both entries without prune", () => {
    run({ prune: false });
    expect(Object.keys(claudeEntries()).sort()).toEqual(["fixture", "mcpm_fixture"]);
    expect(existsSync(uninstallLog())).toBe(false);
  });

  it("changes nothing in a dry run", () => {
    run({ dryRun: true });
    expect(claudeEntries()).toEqual({ mcpm_fixture: wrapper });
    expect(existsSync(uninstallLog())).toBe(false);
  });

  it.each([
    ["client entry", () => writeClaude({ mcpm_fixture: { ...wrapper, env: { EXTRA: "1" } } })],
    ["MCPM definition", () => writeDefinition({ args: ["-y", "my-fork"] })],
  ])("keeps a %s the user changed and says the next step in one line", (_what, change) => {
    change();
    run();
    expect(Object.keys(claudeEntries())).toEqual(["mcpm_fixture"]);
    expect(existsSync(uninstallLog())).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Next step:");
    expect(warnings[0]).not.toContain("\n");
  });

  it.each([
    ["command", { command: "my-server", args: ["-y", "fixture-mcp"] }],
    ["arguments", { command: "npx", args: ["-y", "my-fork"] }],
  ])("keeps a same-name entry with the user's own %s when no old entry exists", (_what, own) => {
    writeClaude({ fixture: own });
    run();
    expect(claudeEntries()).toEqual({ fixture: own });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Next step:");
  });

  it("updates an entry agentbrew wrote when the server's arguments change", () => {
    run();
    run({ input: { ...server, args: ["-y", "fixture-mcp@2"] } });
    expect(claudeEntries().fixture.args).toEqual(["-y", "fixture-mcp@2"]);
    expect(warnings).toEqual([]);
  });

  it("keeps an old entry that a second writer edits before the delete", () => {
    const edited = { ...wrapper, env: { EXTRA: "1" } };
    run({ meanwhile: () => writeClaude({ ...claudeEntries(), mcpm_fixture: edited }) });
    expect(claudeEntries().mcpm_fixture).toEqual(edited);
    expect(existsSync(uninstallLog())).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it("keeps an old entry that appears during the write when the user changed its definition", () => {
    writeClaude({});
    writeDefinition({ args: ["-y", "my-fork"] });
    run({ meanwhile: () => writeClaude({ ...claudeEntries(), mcpm_fixture: wrapper }) });
    expect(claudeEntries().mcpm_fixture).toEqual(wrapper);
    expect(existsSync(uninstallLog())).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it("leaves a client that cannot expand the variable on MCPM, with one line", () => {
    run({ agent: agentNamed("claude-desktop") });
    expect(claudeEntries()).toEqual({ mcpm_fixture: wrapper });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("variable references");
    // Another client still points at the definition, so it stays.
    expect(existsSync(uninstallLog())).toBe(false);
  });

  it("does not blame a forwarded Codex variable when an argument blocks setup", () => {
    run({ agent: agentNamed("codex"), input: { ...server, args: ["--dir", "${DIR}"] } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("variable references");
    expect(warnings[0]).not.toMatch(/FIXTURE_TOKEN|DIR/);
  });

  it("never writes or prints the value of a variable", () => {
    run();
    run({ agent: agentNamed("goose") });
    expect(readFileSync(claudePath(), "utf-8")).not.toContain(VALUE);
    expect(warnings.join("\n")).not.toContain(VALUE);
  });
});

describe("checkMcpmLiteralPlaceholders", () => {
  it("names the server and the variables, never a value", () => {
    const items = checkMcpmLiteralPlaceholders();
    expect(items).toEqual([
      { agent: "fixture", type: "mcp-env-vars", detail: "the MCPM file holds the text ${FIXTURE_TOKEN}" },
    ]);
    expect(JSON.stringify(items)).not.toContain(VALUE);
  });

  it("skips a null entry in the MCPM file", () => {
    writeFileSync(definitionPath(), JSON.stringify({ broken: null, fixture: server }));
    expect(checkMcpmLiteralPlaceholders().map((item) => item.agent)).toEqual(["fixture"]);
  });

  it("is quiet when the MCPM file holds no placeholder", () => {
    writeDefinition({ env: {} });
    expect(checkMcpmLiteralPlaceholders()).toEqual([]);
  });
});

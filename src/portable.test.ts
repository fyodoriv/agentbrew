import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => ""),
    readdirSync: vi.fn(() => []),
    mkdirSync: vi.fn(),
  };
});

vi.mock("write-file-atomic", () => ({
  sync: vi.fn(),
}));

vi.mock("./state.js", () => ({
  loadState: vi.fn(),
  requireState: vi.fn(),
  saveState: vi.fn(),
}));

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sync as writeFileSync } from "write-file-atomic";
import type { ExportBundle } from "./portable.js";
import { applyBundle, buildExportBundle, exportConfig, importConfig, parseBundle } from "./portable.js";
import { loadState, requireState, saveState } from "./state.js";
import type { AgentBrewState } from "./types.js";

const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockReaddirSync = vi.mocked(readdirSync);
const mockRequireState = vi.mocked(requireState);
const mockLoadState = vi.mocked(loadState);
const mockSaveState = vi.mocked(saveState);

beforeEach(() => {
  vi.clearAllMocks();
});

function makeState(): AgentBrewState {
  return {
    agents: [{ name: "claude-code", detected: true, skillsDir: "~/.claude/skills" }],
    sources: [
      {
        url: "user/repo",
        type: "github" as const,
        skillsInstalled: ["commit"],
        availableItems: [],
        addedAt: "2025-01-01",
      },
    ],
    mcpServers: [
      { name: "pg", command: "npx", args: ["-y", "@pg/mcp"], env: { DB: "local" }, source: "catalog" as const },
      { name: "fs", command: "npx", args: ["-y", "@fs/mcp"], env: {}, source: "user" as const },
    ],
    catalogVersion: "0.1.0",
  };
}

function makeBundle(overrides?: Partial<ExportBundle>): ExportBundle {
  return {
    version: "1",
    exportedAt: "2025-06-01T00:00:00.000Z",
    mcpServers: [{ name: "new-mcp", command: "npx", args: ["-y", "new-mcp"], env: {}, source: "catalog" as const }],
    sources: [{ url: "new/repo", type: "github" as const, skillsInstalled: ["test-skill"] }],
    ...overrides,
  };
}

describe("buildExportBundle", () => {
  it("throws when state is not initialized", () => {
    mockRequireState.mockReturnValue(undefined);
    expect(() => buildExportBundle()).toThrow("agentbrew not initialized");
  });

  it("exports MCP servers and sources", () => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockReturnValue(false);

    const bundle = buildExportBundle();
    expect(bundle.version).toBe("1");
    expect(bundle.exportedAt).toBeTruthy();
    expect(bundle.mcpServers).toHaveLength(2);
    expect(bundle.mcpServers[0].name).toBe("pg");
    expect(bundle.mcpServers[1].name).toBe("fs");
    expect(bundle.sources).toHaveLength(1);
    expect(bundle.sources[0].url).toBe("user/repo");
  });

  it("strips source fields to portable subset", () => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockReturnValue(false);

    const bundle = buildExportBundle();
    const source = bundle.sources[0];
    expect(source).toEqual({
      url: "user/repo",
      type: "github",
      skillsInstalled: ["commit"],
    });
    expect((source as Record<string, unknown>).availableItems).toBeUndefined();
    expect((source as Record<string, unknown>).addedAt).toBeUndefined();
  });

  it("includes shared rules when file exists", () => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    mockReadFileSync.mockReturnValue("# My Rules\nBe nice.");

    const bundle = buildExportBundle();
    expect(bundle.sharedRules).toBe("# My Rules\nBe nice.");
  });

  it.each(["shared-rules.md", "deploy.md"])("keeps the previous export when %s is unreadable (#3212)", async (name) => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockReturnValue(true);
    mockReaddirSync.mockReturnValue(["deploy.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockImplementation((path) => {
      if (String(path).endsWith(name)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return "content";
    });

    await expect(exportConfig({ output: "my-setup.yaml" })).rejects.toThrow("Nothing was exported");
    expect(writeFileSync).not.toHaveBeenCalled();
    mockReadFileSync.mockReturnValue("");
  });

  it("includes commands when directory exists", () => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("commands"));
    mockReaddirSync.mockReturnValue(["deploy.md", "test.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue("# Command content");

    const bundle = buildExportBundle();
    expect(bundle.commands).toEqual({
      deploy: "# Command content",
      test: "# Command content",
    });
  });

  it("includes skillSourceDirs when present", () => {
    const state = makeState();
    state.skillSourceDirs = [
      { label: "my-project", path: "/Users/me/projects/skills" },
      { label: "shared", path: "~/shared-skills" },
    ];
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockReturnValue(false);

    const bundle = buildExportBundle();
    expect(bundle.skillSourceDirs).toHaveLength(2);
    expect(bundle.skillSourceDirs![0].label).toBe("my-project");
    expect(bundle.skillSourceDirs![1].path).toBe("~/shared-skills");
  });

  it("omits optional fields when empty", () => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockReturnValue(false);

    const bundle = buildExportBundle();
    expect(bundle.skillSourceDirs).toBeUndefined();
    expect(bundle.sharedRules).toBeUndefined();
    expect(bundle.commands).toBeUndefined();
  });
});

describe("parseBundle", () => {
  it("throws when file does not exist", () => {
    mockExistsSync.mockReturnValue(false);
    expect(() => parseBundle("missing.yaml")).toThrow("File not found");
  });

  it("parses valid YAML bundle", () => {
    mockExistsSync.mockReturnValue(true);
    const yamlContent = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers: []\nsources: []`;
    mockReadFileSync.mockReturnValue(yamlContent);

    const bundle = parseBundle("export.yaml");
    expect(bundle.version).toBe("1");
    expect(bundle.mcpServers).toEqual([]);
    expect(bundle.sources).toEqual([]);
  });

  it("names the line of a JSON error and does not quote the file", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('{\n  "version": "1",\n  "token": secret-value\n}');

    expect(() => parseBundle("export.json")).toThrow(/not valid JSON at line 3, column \d+/);
    expect(() => parseBundle("export.json")).not.toThrow(/secret-value/);
  });

  it("shows the read error for a folder with a .json name", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => {
      throw new Error("EISDIR: illegal operation on a directory, read");
    });

    expect(() => parseBundle("x.json")).toThrow("EISDIR");
    expect(() => parseBundle("x.json")).not.toThrow("not valid JSON");
    mockReadFileSync.mockReset();
  });

  it("parses valid JSON bundle", () => {
    mockExistsSync.mockReturnValue(true);
    const jsonContent = JSON.stringify({ version: "1", exportedAt: "2025-01-01", mcpServers: [], sources: [] });
    mockReadFileSync.mockReturnValue(jsonContent);

    const bundle = parseBundle("export.json");
    expect(bundle.version).toBe("1");
  });

  it("throws on unsupported version", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(`version: "2"\nmcpServers: []\nsources: []`);

    expect(() => parseBundle("bad.yaml")).toThrow("Unsupported bundle version: 2");
  });

  it("throws when mcpServers is missing", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(`version: "1"\nsources: []`);

    expect(() => parseBundle("bad.yaml")).toThrow("mcpServers must be an array");
  });

  it("throws when sources is missing", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(`version: "1"\nmcpServers: []`);

    expect(() => parseBundle("bad.yaml")).toThrow("sources must be an array");
  });
});

describe("applyBundle", () => {
  it("adds new MCP servers", () => {
    const state = makeState();
    const bundle = makeBundle();

    const result = applyBundle(state, bundle, true);
    expect(result.mcpServersAdded).toEqual(["new-mcp"]);
    expect(state.mcpServers ?? []).toHaveLength(3);
    expect((state.mcpServers ?? [])[2].name).toBe("new-mcp");
  });

  it("skips existing MCP servers in merge mode", () => {
    const state = makeState();
    const bundle = makeBundle({
      mcpServers: [{ name: "pg", command: "other", args: [], env: {}, source: "user" as const }],
    });

    const result = applyBundle(state, bundle, true);
    expect(result.mcpServersSkipped).toEqual(["pg"]);
    expect(result.mcpServersAdded).toEqual([]);
    expect((state.mcpServers ?? [])[0].command).toBe("npx"); // unchanged
  });

  it("replaces existing MCP servers in replace mode", () => {
    const state = makeState();
    const bundle = makeBundle({
      mcpServers: [{ name: "pg", command: "other-cmd", args: ["--new"], env: {}, source: "user" as const }],
    });

    const result = applyBundle(state, bundle, false);
    expect(result.mcpServersAdded).toEqual(["pg"]);
    expect(result.mcpServersSkipped).toEqual([]);
    expect((state.mcpServers ?? [])[0].command).toBe("other-cmd");
  });

  it("adds new sources", () => {
    const state = makeState();
    const bundle = makeBundle();

    const result = applyBundle(state, bundle, true);
    expect(result.sourcesAdded).toEqual(["new/repo"]);
    expect(state.sources).toHaveLength(2);
    // Imported sources are stamped as user-added so the team overlay
    // auto-register/auto-remove loop will not touch them.
    const imported = (state.sources ?? []).find((s) => s.url === "new/repo");
    expect(imported?.origin).toBe("user");
  });

  it("skips existing sources", () => {
    const state = makeState();
    const bundle = makeBundle({
      sources: [{ url: "user/repo", type: "github" as const, skillsInstalled: [] }],
    });

    const result = applyBundle(state, bundle, true);
    expect(result.sourcesSkipped).toEqual(["user/repo"]);
    expect(result.sourcesAdded).toEqual([]);
  });

  it("adds new skillSourceDirs from bundle", () => {
    const state = makeState();
    mockExistsSync.mockReturnValue(true);
    const bundle = makeBundle({
      skillSourceDirs: [{ label: "imported", path: "~/imported-skills" }],
    });

    const result = applyBundle(state, bundle, true);
    expect(result.skillSourceDirsAdded).toEqual(["imported"]);
    expect(state.skillSourceDirs).toHaveLength(1);
    expect(state.skillSourceDirs![0].path).toBe(join(homedir(), "imported-skills"));
  });

  it("skips skillSourceDirs that already exist by path", () => {
    const state = makeState();
    state.skillSourceDirs = [{ label: "existing", path: "~/my-skills" }];
    const bundle = makeBundle({
      skillSourceDirs: [{ label: "dupe", path: "~/my-skills" }],
    });

    const result = applyBundle(state, bundle, true);
    expect(result.skillSourceDirsSkipped).toEqual(["dupe"]);
    expect(result.skillSourceDirsAdded).toEqual([]);
    expect(state.skillSourceDirs).toHaveLength(1);
  });

  it("skips absolute local paths that do not exist on this machine", () => {
    const state = makeState();
    mockExistsSync.mockReturnValue(false);
    const bundle = makeBundle({
      skillSourceDirs: [{ label: "remote-only", path: "/Users/other/skills" }],
    });

    const result = applyBundle(state, bundle, true);
    expect(result.skillSourceDirsSkipped).toHaveLength(1);
    expect(result.skillSourceDirsSkipped[0]).toContain("path not found");
    expect(state.skillSourceDirs ?? []).toHaveLength(0);
  });

  it("skips missing local sources and skill directories after expanding tilde", () => {
    const state = makeState();
    mockExistsSync.mockReturnValue(false);
    const bundle = makeBundle({
      sources: [{ type: "local", url: "~/portable-source", skillsInstalled: [] }],
      skillSourceDirs: [{ label: "tilde", path: "~/portable-skills" }],
    });

    const result = applyBundle(state, bundle, true);
    expect(mockExistsSync).toHaveBeenCalledWith(`${homedir()}/portable-source`);
    expect(mockExistsSync).toHaveBeenCalledWith(`${homedir()}/portable-skills`);
    expect(result.sourcesAdded).toEqual([]);
    expect(result.skillSourceDirsAdded).toEqual([]);
  });

  it.each([true, false])("compares local paths in both spellings (absolute in state=%s)", (absolute) => {
    mockExistsSync.mockReturnValue(true);
    const state = makeState();
    const saved = absolute ? homedir() : "~";
    const incoming = absolute ? "~" : homedir();
    Object.assign(state.sources![0], { type: "local", url: `${saved}/demo` });
    state.skillSourceDirs = [{ label: "demo", path: `${saved}/demo/skills` }];
    const result = applyBundle(
      state,
      makeBundle({
        sources: [{ type: "local", url: `${incoming}/demo`, skillsInstalled: [] }],
        skillSourceDirs: [{ label: "demo", path: `${incoming}/demo/skills` }],
      }),
      true,
    );
    expect(result.sourcesAdded).toEqual([]);
    expect(result.skillSourceDirsAdded).toEqual([]);
    expect(state.sources).toHaveLength(1);
    expect(state.skillSourceDirs).toHaveLength(1);
  });

  it("handles v1 bundles without skillSourceDirs gracefully", () => {
    const state = makeState();
    const bundle = makeBundle();
    // v1 bundles don't have skillSourceDirs — simulate by setting to undefined
    bundle.skillSourceDirs = undefined;

    const result = applyBundle(state, bundle, true);
    expect(result.skillSourceDirsAdded).toEqual([]);
    expect(result.skillSourceDirsSkipped).toEqual([]);
  });

  it("writes shared rules to filesystem when file does not exist", () => {
    mockExistsSync.mockReturnValue(false);
    const state = makeState();
    const bundle = makeBundle({ sharedRules: "# Imported rules" });

    const result = applyBundle(state, bundle, true);
    expect(result.rulesWritten).toBe(true);
    expect(writeFileSync).toHaveBeenCalledWith(expect.stringContaining("shared-rules.md"), "# Imported rules", "utf-8");
  });

  it("skips shared rules when file already exists and merge is true", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("# Existing user rules");
    const state = makeState();
    const bundle = makeBundle({ sharedRules: "# Imported rules" });

    const result = applyBundle(state, bundle, true);
    expect(result.rulesWritten).toBe(false);
    expect(result.rulesSkipped).toBe(true);
  });

  it("writes commands to filesystem when files do not exist", () => {
    mockExistsSync.mockReturnValue(false);
    const state = makeState();
    const bundle = makeBundle({ commands: { deploy: "# Deploy cmd", test: "# Test cmd" } });

    const result = applyBundle(state, bundle, true);
    expect(result.commandsWritten).toEqual(["deploy", "test"]);
    expect(writeFileSync).toHaveBeenCalledWith(expect.stringContaining("deploy.md"), "# Deploy cmd", "utf-8");
  });

  it("skips commands when files already exist and merge is true", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("# Existing user command");
    const state = makeState();
    const bundle = makeBundle({ commands: { deploy: "# Deploy cmd" } });

    const result = applyBundle(state, bundle, true);
    expect(result.commandsWritten).toEqual([]);
    expect(result.commandsSkipped).toEqual(["deploy"]);
  });

  it("returns empty result when nothing to add", () => {
    const state = makeState();
    const bundle = makeBundle({
      mcpServers: [{ name: "pg", command: "npx", args: [], env: {}, source: "catalog" as const }],
      sources: [{ url: "user/repo", type: "github" as const, skillsInstalled: [] }],
    });

    const result = applyBundle(state, bundle, true);
    expect(result.mcpServersAdded).toEqual([]);
    expect(result.mcpServersSkipped).toEqual(["pg"]);
    expect(result.sourcesAdded).toEqual([]);
    expect(result.sourcesSkipped).toEqual(["user/repo"]);
  });
});

describe("importConfig", () => {
  const validBundleYaml = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers:\n  - name: new-server\n    command: npx\n    args: []\n    env: {}\n    source: user\nsources: []`;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockExistsSync.mockImplementation((path) => path === "bundle.yaml");
    mockReadFileSync.mockReturnValue(validBundleYaml);
  });

  it("throws when state is not initialized", async () => {
    mockLoadState.mockReturnValue(undefined);

    await expect(importConfig({ file: "bundle.yaml" })).rejects.toThrow("agentbrew not initialized");
  });

  it("applies bundle and saves state in normal mode", async () => {
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml" });

    expect(mockSaveState).toHaveBeenCalledOnce();
    const savedState = mockSaveState.mock.calls[0][0] as AgentBrewState;
    const addedServer = (savedState.mcpServers ?? []).find((s) => s.name === "new-server");
    expect(addedServer).toBeDefined();
  });

  it("merges by default (skips existing servers)", async () => {
    const yamlWithExisting = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers:\n  - name: pg\n    command: other\n    args: []\n    env: {}\n    source: user\nsources: []`;
    mockReadFileSync.mockReturnValue(yamlWithExisting);
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml" });

    const savedState = mockSaveState.mock.calls[0][0] as AgentBrewState;
    const pgServer = (savedState.mcpServers ?? []).find((s) => s.name === "pg");
    expect(pgServer?.command).toBe("npx"); // not replaced — merge mode skips
  });

  it("replaces existing servers when merge is false", async () => {
    const yamlWithExisting = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers:\n  - name: pg\n    command: replaced-cmd\n    args: []\n    env: {}\n    source: user\nsources: []`;
    mockReadFileSync.mockReturnValue(yamlWithExisting);
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml", merge: false });

    const savedState = mockSaveState.mock.calls[0][0] as AgentBrewState;
    const pgServer = (savedState.mcpServers ?? []).find((s) => s.name === "pg");
    expect(pgServer?.command).toBe("replaced-cmd");
  });

  it.each([true, false])("previews rules and commands without writes (merge=%s)", async (merge) => {
    mockLoadState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => !merge || path === "bundle.yaml");
    mockReadFileSync.mockReturnValueOnce(`${validBundleYaml}\nsharedRules: Replacement\ncommands: { demo: New }`);
    mockReadFileSync.mockReturnValue("Original");

    await importConfig({ file: "bundle.yaml", dryRun: true, merge });

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("demo"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Shared rules would be written"));
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(mkdirSync).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it("does not save state in dry-run mode", async () => {
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml", dryRun: true });

    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it("logs dry-run header when dryRun is true", async () => {
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml", dryRun: true });

    const logCalls = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
    const dryRunLog = logCalls.find((line) => line.includes("Dry run"));
    expect(dryRunLog).toBeDefined();
  });

  it("logs sync reminder after successful import", async () => {
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml" });

    const logCalls = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
    const syncLog = logCalls.find((line) => line.includes("agentbrew sync"));
    expect(syncLog).toBeDefined();
  });

  it("logs skipped sources when all sources already exist", async () => {
    const yamlWithExistingSource = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers: []\nsources:\n  - url: user/repo\n    type: github\n    skillsInstalled: []`;
    mockReadFileSync.mockReturnValue(yamlWithExistingSource);
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml" });

    const logCalls = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
    expect(logCalls.some((line) => line.includes("skipped"))).toBe(true);
  });

  it("logs rules written when bundle contains sharedRules and rules file does not exist", async () => {
    const yamlWithRules = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers: []\nsources: []\nsharedRules: "# project rules"`;
    mockReadFileSync.mockReturnValue(yamlWithRules);
    mockLoadState.mockReturnValue(makeState());
    // Bundle file exists, but shared-rules.md does not
    mockExistsSync.mockImplementation((p) => !String(p).includes("shared-rules"));

    await importConfig({ file: "bundle.yaml" });

    const logCalls = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
    expect(logCalls.some((line) => line.includes("Shared rules written"))).toBe(true);
  });

  it("logs commands written when bundle contains commands", async () => {
    const yamlWithCommands = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers: []\nsources: []\ncommands:\n  deploy: "# Deploy cmd"`;
    mockReadFileSync.mockReturnValue(yamlWithCommands);
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml" });

    const logCalls = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
    expect(logCalls.some((line) => line.includes("deploy"))).toBe(true);
  });

  it("logs skipped messages when everything already exists", async () => {
    const yamlAllExisting = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers:\n  - name: pg\n    command: npx\n    args: []\n    env: {}\n    source: user\nsources:\n  - url: user/repo\n    type: github\n    skillsInstalled: []`;
    mockReadFileSync.mockReturnValue(yamlAllExisting);
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml" });

    const logCalls = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
    expect(logCalls.some((line) => line.includes("skipped"))).toBe(true);
  });

  it("logs sources added when a new source is imported", async () => {
    const yamlWithNewSource = `version: "1"\nexportedAt: "2025-01-01"\nmcpServers: []\nsources:\n  - url: brand-new/repo\n    type: github\n    skillsInstalled: []`;
    mockReadFileSync.mockReturnValue(yamlWithNewSource);
    mockLoadState.mockReturnValue(makeState());

    await importConfig({ file: "bundle.yaml" });

    const logCalls = vi.mocked(console.log).mock.calls.map((args) => String(args[0]));
    expect(logCalls.some((line) => line.includes("brand-new/repo"))).toBe(true);
  });
});

describe("parseBundle errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("throws when YAML content cannot be parsed", () => {
    mockExistsSync.mockReturnValue(true);
    // Return malformed YAML that yaml.load will throw on (indentation error)
    mockReadFileSync.mockReturnValue("key: :\n  bad: [invalid");
    expect(() => parseBundle("bad.yaml")).toThrow("Failed to parse bundle file");
  });

  it("throws when parsed YAML is not an object", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("just a plain string");
    expect(() => parseBundle("bad.yaml")).toThrow("Invalid bundle");
  });

  it("throws user-friendly error when readFileSync fails", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });
    expect(() => parseBundle("locked.yaml")).toThrow("Failed to parse bundle file");
    expect(() => parseBundle("locked.yaml")).toThrow("EACCES");
  });
});

describe("exportConfig", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it.each([
    { env: { API_KEY: "example-value" } },
    { headers: { Authorization: "example-value" } },
    { args: ["--token", "example-value"] },
    { url: "https://example.com/?token=example-value" },
  ])("refuses literal credentials before YAML or JSON output", async (fields) => {
    const state = makeState();
    Object.assign(state.mcpServers![0], fields);
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockReturnValue(false);

    for (const json of [false, true]) {
      await expect(exportConfig({ json })).rejects.toThrow(
        /^Cannot export a literal secret\. Replace credentials with \$\{NAME\} references and retry\.$/,
      );
    }
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it.each([
    "AWS_SECRET_ACCESS_KEY=example-value",
    "SECRET_KEY=example-value",
    "PRIVATE_KEY=example-value",
    "DB_PASSWD=example-value",
    '"apiKey": "example-value"',
    "- accessToken: example-1234",
  ])("detects a credential assignment in prose (case %#)", (assignment) => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    mockReadFileSync.mockReturnValue(`# Rules\n${assignment}`);
    expect(buildExportBundle).toThrow("shared-rules.md:2");
  });

  it.each([
    "Basic internationalization",
    "token: <your-token>",
    "password: never-share",
    "Credentials: never commit them",
    "Token: see the vault",
    "Auth: use OAuth",
    "author: some-name",
    "Secrets: never-share",
    "API_KEY=<value>",
    "API_KEY=***",
    "API_KEY=changeme",
    "API_KEY=your-key",
    '"apiKey": ""',
    "accessToken: example-value",
    "Token: example-123",
    "Use token: example-1234",
  ])("keeps instructions and placeholders in prose (case %#)", (line) => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    mockReadFileSync.mockReturnValue(line);
    expect(buildExportBundle().sharedRules).toBe(line);
  });

  it.each([
    ["--token=abc123", "refuse"],
    ["--password=hunter2", "refuse"],
    ["client-secret=abc", "refuse"],
    ["https://example.com/x?api-key=abc", "refuse"],
    ["MAX_TOKENS=4096", "pass"],
    ['"max_tokens": 1024', "pass"],
    ["TOKEN=$TOKEN", "pass"],
    ["TOKEN=$(gh auth token)", "pass"],
    ['"author": "Jane"', "pass"],
    ["API_KEY=${API_KEY:-real-value}", "refuse"],
    ['api_key = "abc123"', "refuse"],
    ["API_KEY=${API_KEY}", "pass"],
    ["API_KEY=${API_KEY:-}", "pass"],
    ["--password-store=basic", "pass"],
    ["api_key_file=/x", "pass"],
    ["TOKEN_ENV=GITHUB_TOKEN", "pass"],
    ["client_id=abc", "pass"],
    ['client_key = "amp"', "pass"],
    ['client_key = "kiro"', "pass"],
    ["const token = getToken()", "pass"],
    ["const apiKey = process.env.API_KEY", "pass"],
    ["token = await login()", "pass"],
    ["TOKEN=getToken()", "pass"],
    ["token=process.env.TOKEN", "pass"],
  ])("checks assignments in Markdown and fenced code (case %#)", (text, expected) => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    for (const content of [text, `~~~sh\n${text}\n~~~`]) {
      mockReadFileSync.mockReturnValue(content);
      if (expected === "refuse") expect(buildExportBundle).toThrow("literal secret in shared-rules.md");
      else expect(buildExportBundle().sharedRules).toBe(content);
    }
  });

  it("rejects one-dot credentials in settings and shell lines but keeps code properties", () => {
    const state = makeState();
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    for (const content of [
      "export api_key=abc.def123",
      "~~~sh\napi_key=abc.def123\n~~~",
      "```toml\napi_key = abc.def123\n```",
      "~~~yaml\napi_key: abc.def123\n~~~",
    ]) {
      mockReadFileSync.mockReturnValue(content);
      expect(buildExportBundle).toThrow("literal secret in shared-rules.md");
    }
    const code = [
      "~~~python",
      "api_key=abc.def123",
      "client_secret=settings.OAUTH2_CLIENT_SECRET",
      "token=self.oauth2_token",
      "~~~",
      "api_key=import.meta.env.VITE_S3_KEY",
      "COOKIE_DOMAIN=app2.example.com",
    ].join("\n");
    mockReadFileSync.mockReturnValue(code);
    expect(buildExportBundle().sharedRules).toBe(code);
    state.mcpServers![0].command = "env api_key=abc.def123 run";
    expect(buildExportBundle).toThrow("Cannot export a literal secret");
  });

  it("exports every tracked Markdown document, skill, command and rule", async () => {
    const root = join(import.meta.dirname, "..");
    const files = execFileSync(
      "git",
      ["ls-files", "-z", "--", "docs", "skill-plugins", "commands", "templates", "rules"],
      {
        cwd: root,
        encoding: "utf8",
      },
    )
      .split("\0")
      .filter((file) => /\.mdc?$/i.test(file));
    expect(files).toContain("docs/shared-rules.md");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    for (const file of files) {
      mockReadFileSync.mockReturnValue(fs.readFileSync(join(root, file), "utf8"));
      expect(buildExportBundle, file).not.toThrow();
    }
  });

  it("keeps ordinary Markdown headings and labels", () => {
    const prose = "## Basic usage\nauthor: Jane\nKey: be concise\nSecrets: never commit them";
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    mockReadFileSync.mockReturnValue(prose);
    expect(buildExportBundle().sharedRules).toBe(prose);
  });

  it("reports the original rule line for an embedded token without printing it", () => {
    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("shared-rules.md"));
    const token = `ghp_${"a".repeat(36)}`;
    mockReadFileSync.mockReturnValue(`\n# Rule\nKeep ${token} out of logs.`);
    expect(buildExportBundle).toThrow(/^Cannot export a literal secret in shared-rules\.md:3\.$/);
  });

  it("keeps token limits and author names but checks their values", () => {
    const state = makeState();
    const env = { MAX_TOKENS: "4096", GIT_AUTHOR_NAME: "Jane" };
    state.mcpServers![0].env = env;
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockReturnValue(false);
    expect(buildExportBundle().mcpServers[0].env).toEqual(env);
    env.GIT_AUTHOR_NAME = `ghp_${"a".repeat(36)}`;
    expect(buildExportBundle).toThrow("literal secret");
  });

  it("shortens local sources and directories under the current home", () => {
    const state = makeState();
    Object.assign(state.sources![0], { type: "local", url: `${homedir()}/demo` });
    state.skillSourceDirs = [{ label: "demo", path: `${homedir()}/demo/skills` }];
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockReturnValue(false);
    const bundle = buildExportBundle();
    expect(bundle.sources[0].url).toBe("~/demo");
    expect(bundle.skillSourceDirs?.[0].path).toBe("~/demo/skills");
  });

  it("checks source URLs and command text before returning a bundle", () => {
    const state = makeState();
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockReturnValue(false);
    state.sources![0].url = "https://example.com/?token=example-value";
    expect(buildExportBundle).toThrow("literal secret");

    mockRequireState.mockReturnValue(makeState());
    mockExistsSync.mockImplementation((path) => String(path).includes("commands"));
    mockReaddirSync.mockReturnValue(["deploy.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue("# Deploy\nAPI_KEY=example-value");
    expect(buildExportBundle).toThrow("commands/deploy.md:2");
    mockReadFileSync.mockReturnValue("See https://user:example-value@example.com/docs for details.");
    expect(buildExportBundle).toThrow("commands/deploy.md:1");
  });

  it("keeps references and explains how to preserve permission prompts", async () => {
    const state = makeState();
    state.mcpServers![0].env = { API_KEY: "${API_KEY}" };
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockReturnValue(false);

    await exportConfig();

    expect(writeFileSync).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("${API_KEY}"), "utf-8");
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("agentbrew config set claudePermissions keep"));

    consoleSpy.mockClear();
    await exportConfig({ json: true });
    expect(consoleSpy).toHaveBeenCalledOnce();
    expect(JSON.parse(String(consoleSpy.mock.calls[0][0])).version).toBe("1");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("claudePermissions keep"));
  });

  it("logs commands count when bundle has commands", async () => {
    const state = makeState();
    mockRequireState.mockReturnValue(state);
    mockExistsSync.mockImplementation((path) => String(path).includes("commands"));
    mockReaddirSync.mockReturnValue(["deploy.md"] as unknown as ReturnType<typeof readdirSync>);
    mockReadFileSync.mockReturnValue("# Deploy");

    await exportConfig();

    const logCalls = consoleSpy.mock.calls.map((args: unknown[]) => String(args[0]));
    expect(logCalls.some((line: string) => line.includes("commands included"))).toBe(true);
  });
});

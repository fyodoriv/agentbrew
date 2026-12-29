import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { applyAgentfile } from "./agentfile-apply.js";
import { mcpDefinitions } from "./agentfile-mcp-owners.js";
import { buildProgram } from "./cli.js";
import { registerCoreCommands } from "./commands/cli-core.js";
import { buildTestProgram } from "./commands/test-program.js";
import { INIT_REQUIRED } from "./core/cli-error.js";
import { createStateManager, replaceStateManager } from "./core/state-manager.js";
import { enableMemoryInState } from "./memory/enable.js";
import { defaultState, getStatePath, stateModuleDiskIO } from "./state.js";
import { autoSync } from "./sync-runner.js";
import type { Source } from "./types.js";

vi.mock("./sync-runner.js", async (original) => ({
  ...(await original<typeof import("./sync-runner.js")>()),
  autoSync: vi.fn(),
}));
vi.mock("./plugins/claude-native.js", async (original) => ({
  ...(await original<typeof import("./plugins/claude-native.js")>()),
  emitClaudeNative: vi.fn(),
}));
vi.mock("./drift.js", async (original) => ({
  ...(await original<typeof import("./drift.js")>()),
  collectDrift: vi.fn(() => []),
}));
vi.mock("./sync/mcp-sync.js", async (original) => ({
  ...(await original<typeof import("./sync/mcp-sync.js")>()),
  syncMcpServers: vi.fn(),
}));
vi.mock("./motd.js", () => ({ printMotd: vi.fn() }));

it.each([
  ["import"],
  ["import", "--from", "codex"],
])("stops %s %s %s before sync without saved state", async (...args) => {
  const previous = replaceStateManager(createStateManager({ read: () => undefined, write: vi.fn() }));
  const exitCode = process.exitCode;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(autoSync).mockClear();
  try {
    process.exitCode = undefined;
    await buildTestProgram(registerCoreCommands).parseAsync(["node", "test", ...args]);
    expect(process.exitCode).toBe(1);
    expect(autoSync).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(INIT_REQUIRED));
    expect(log).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
    log.mockRestore();
    process.exitCode = exitCode;
    replaceStateManager(previous);
  }
});

const CLI_SPAWN_TIMEOUT_MS = 15_000;
const CLI_TEST_TIMEOUT_MS = CLI_SPAWN_TIMEOUT_MS + 5_000;

function source(url: string): Source {
  return { url, type: "local", addedAt: "2026-01-01", skillsInstalled: [], availableItems: [] };
}

it("keeps additions and removals while a pull updates source metadata", () => {
  stateModuleDiskIO.write({ ...defaultState(), sources: [source("/one"), source("/removed")] });
  const pull = createStateManager(stateModuleDiskIO);
  const snapshot = pull.load()!;
  createStateManager(stateModuleDiskIO).update((state) => {
    state.sources = [{ ...source("/one"), skillsInstalled: ["example"] }, source("/added")];
  });
  for (const entry of snapshot.sources!) entry.indexedAt = "2026-02-01";
  pull.save(snapshot);
  expect(stateModuleDiskIO.read()?.sources).toEqual([
    { ...source("/one"), skillsInstalled: ["example"], indexedAt: "2026-02-01" },
    source("/added"),
  ]);
});

it("merges named agents without restoring removed entries", () => {
  const agent = (name: string) => ({ name, detected: false, skillsDir: "/skills" });
  stateModuleDiskIO.write({ ...defaultState(), agents: [agent("one"), agent("old")] });
  const manager = createStateManager(stateModuleDiskIO);
  const snapshot = manager.load()!;
  snapshot.agents[0].detected = true;
  stateModuleDiskIO.write({ ...defaultState(), agents: [agent("one"), agent("new")] });
  manager.save(snapshot);
  expect(stateModuleDiskIO.read()?.agents).toEqual([{ ...agent("one"), detected: true }, agent("new")]);
});

it("keeps both exclusion owners when two syncs save the same agent", () => {
  const agent = { name: "one", detected: true, skillsDir: "/skills" };
  stateModuleDiskIO.write({ ...defaultState(), agents: [agent] });
  const slow = createStateManager(stateModuleDiskIO);
  const snapshot = slow.load()!;
  const excluded = { ...agent, detected: false, detectedBeforeExclusion: true };
  snapshot.agents[0] = { ...excluded, excludedByAgentfiles: ["/a/Agentfile.yaml"] };
  createStateManager(stateModuleDiskIO).update((state) => {
    state.agents[0] = { ...excluded, excludedByAgentfiles: ["/b/Agentfile.yaml"] };
  });
  slow.save(snapshot);
  const saved = stateModuleDiskIO.read()?.agents[0];
  expect(saved?.excludedByAgentfiles?.sort()).toEqual(["/a/Agentfile.yaml", "/b/Agentfile.yaml"]);
  expect(saved?.detected).toBe(false);
});

function withMcpState(check: (project: string, machine: string) => void): void {
  const project = mkdtempSync(join(homedir(), "project-"));
  const machine = mkdtempSync(join(homedir(), "machine-"));
  const previous = replaceStateManager(createStateManager(stateModuleDiskIO));
  try {
    stateModuleDiskIO.write(defaultState());
    check(project, machine);
  } finally {
    replaceStateManager(previous);
    rmSync(project, { recursive: true, force: true });
    rmSync(machine, { recursive: true, force: true });
  }
}

function applyMcp(folder: string, command?: string, authoritative = false) {
  const mcp = command ? [{ name: "example", command }] : [];
  writeFileSync(join(folder, "Agentfile.yaml"), JSON.stringify({ mcp }));
  return applyAgentfile(folder, { quiet: true, authoritative });
}

it("keeps a saved project MCP server when the global Agentfile is applied elsewhere", () => {
  withMcpState((project, machine) => {
    expect(applyMcp(project, "example")?.serversAdded).toEqual(["example"]);
    expect(stateModuleDiskIO.read()?.mcpServers?.map((server) => server.name)).toEqual(["example"]);
    expect(applyMcp(machine, undefined, true)?.serversRemoved).toEqual([]);
    expect(stateModuleDiskIO.read()?.mcpServers?.map((server) => server.name)).toEqual(["example"]);
  });
});

it("removes a server once when the project drops its last declaration", () => {
  withMcpState((project) => {
    applyMcp(project, "example");
    expect(applyMcp(project)?.serversRemoved).toEqual(["example"]);
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([]);
    expect(applyMcp(project)?.serversRemoved).toEqual([]);
  });
});

it.each(["global", "empty folder"])("forgets a deleted project when syncing a %s", (location) => {
  withMcpState((project, machine) => {
    applyMcp(project, "example");
    rmSync(project, { recursive: true });
    if (location === "global") expect(applyMcp(machine, undefined, true)?.serversRemoved).toEqual(["example"]);
    else applyAgentfile(machine, { quiet: true });
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([]);
  });
});

it("releases a deleted project Agentfile only when syncing its folder", () => {
  withMcpState((project, machine) => {
    applyMcp(project, "example");
    rmSync(join(project, "Agentfile.yaml"));
    expect(applyMcp(machine, undefined, true)?.serversRemoved).toEqual([]);
    applyAgentfile(project, { quiet: true, scopeAgentfileContent: true, syncModules: ["hooks"] });
    expect(stateModuleDiskIO.read()?.mcpServers).toHaveLength(1);
    applyAgentfile(project, { quiet: true });
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([]);
  });
});

it.each(["project", "global"])("restores the remaining MCP settings when the %s declaration goes", (drop) => {
  withMcpState((project, machine) => {
    applyMcp(machine, "initial", true);
    applyMcp(project, "local");
    expect(applyMcp(machine, "default", true)?.serversUpdated).toEqual([]);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "local" }]);
    const damaged = stateModuleDiskIO.read()!.mcpServers![0];
    const [fallback, owner] = damaged.declaredBy!;
    damaged.fallbackSettings = { [fallback]: JSON.parse("{}") };
    expect([...mcpDefinitions(damaged).keys()]).toEqual([owner]);
    const result = drop === "project" ? applyMcp(project) : applyMcp(machine, undefined, true);
    expect(result?.serversRemoved).toEqual([]);
    expect(result?.serversUpdated).toEqual(drop === "project" ? ["example"] : []);
    const saved = stateModuleDiskIO.read()?.mcpServers;
    expect(saved).toMatchObject([{ command: drop === "project" ? "default" : "local" }]);
    expect(saved?.[0].declaredBy).toHaveLength(1);
    expect(saved?.[0].fallbackSettings).toBeUndefined();
  });
});

it("keeps the latest project settings across unrelated syncs until that project disappears", () => {
  withMcpState((first, second) => {
    const other = mkdtempSync(join(first, "other-"));
    applyMcp(first, "first");
    applyMcp(second, "second");
    applyMcp(other);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "second" }]);
    applyMcp(first, "first");
    applyMcp(other, "default", true);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "first" }]);
    applyMcp(first);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "second" }]);
    rmSync(second, { recursive: true });
    expect(applyMcp(other, "default", true)?.serversUpdated).toEqual(["example"]);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "default" }]);
  });
});

it("adopts an unchanged legacy MCP entry on project apply and still prunes unclaimed entries globally", () => {
  withMcpState((project, machine) => {
    const legacy = { command: "local", args: [], env: {}, source: "agentfile" };
    stateModuleDiskIO.write({
      ...defaultState(),
      mcpServers: [
        { ...legacy, name: "example" },
        { ...legacy, name: "unclaimed" },
      ],
    });
    const result = applyMcp(project, "local");
    expect(result).toMatchObject({ serversAdded: [], serversUpdated: [], serversRemoved: [] });
    const adopted = { ...legacy, name: "example", declaredBy: [join(realpathSync(project), "Agentfile.yaml")] };
    expect(stateModuleDiskIO.read()?.mcpServers?.[0]).toEqual(adopted);
    expect(applyMcp(machine, undefined, true)?.serversRemoved).toEqual(["unclaimed"]);
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([adopted]);
  });
});

it.each(["global", "repository", "workspace off"])(
  "sync releases a removed %s declaration while keeping an outside project",
  async (scenario) => {
    const root = mkdtempSync(join(homedir(), "workspace-"));
    const projects = join(root, "projects");
    const repo = join(projects, "repo");
    const outside = join(root, "outside");
    const machine = join(homedir(), ".config", "agentbrew", "Agentfile.yaml");
    const previous = replaceStateManager(createStateManager(stateModuleDiskIO));
    const cwd = vi.spyOn(process, "cwd");
    const exitCode = process.exitCode;
    const sync = async (dir: string) => {
      cwd.mockReturnValue(dir);
      await buildProgram().parseAsync(["node", "test", "sync", "--only", "mcp", "--no-recommended"]);
      expect(process.exitCode ?? 0).toBe(0);
    };
    const target = [{ name: "target", command: "local" }];
    const names = () =>
      stateModuleDiskIO
        .read()
        ?.mcpServers?.map((server) => server.name)
        .sort();
    try {
      process.exitCode = undefined;
      stateModuleDiskIO.write(defaultState());
      for (const folder of [repo, outside]) mkdirSync(folder, { recursive: true });
      writeFileSync(join(outside, "Agentfile.yaml"), "mcp: [{name: outside, command: stable}]");
      writeFileSync(machine, "mcp: []");
      await sync(outside);
      const file = scenario === "global" ? machine : join(repo, "Agentfile.yaml");
      writeFileSync(file, JSON.stringify({ mcp: target }));
      await sync(scenario === "repository" ? repo : root);
      const roots = { workspaceRoots: [projects] };
      writeFileSync(machine, JSON.stringify({ ...roots, mcp: scenario === "global" ? target : [] }));
      await sync(root);
      expect(names()).toEqual(["outside", "target"]);

      writeFileSync(file, JSON.stringify({ ...(scenario === "global" ? roots : {}), mcp: [] }));
      if (scenario === "workspace off") writeFileSync(machine, "mcp: []");
      await sync(root);
      expect(names()).toEqual(["outside"]);
    } finally {
      cwd.mockRestore();
      process.exitCode = exitCode;
      replaceStateManager(previous);
      rmSync(machine, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

it("releases hooks and exclusions when the generated workspace file is deleted", () => {
  withMcpState((project, machine) => {
    const file = join(machine, "generated", "workspace-Agentfile.yaml");
    mkdirSync(join(machine, "generated"));
    const agent = { name: "codex", detected: true, skillsDir: "skills" };
    stateModuleDiskIO.write({ ...defaultState(), agents: [agent] });
    writeFileSync(file, "excludeAgents: [codex]\nhooks: [{event: PreToolUse, matcher: Bash, command: example}]");
    applyAgentfile(file, { authoritative: true });
    expect(stateModuleDiskIO.read()).toMatchObject({ hooks: [{ command: "example" }], agents: [{ detected: false }] });
    rmSync(file);
    applyMcp(project);
    expect(stateModuleDiskIO.read()).toMatchObject({ hooks: [], agents: [agent] });
  });
});

it("retains workspace-only MCP state through the project apply without a generated file", () => {
  withMcpState((project, machine) => {
    const generated = join(machine, "generated");
    mkdirSync(generated);
    const temporary = join(machine, "workspace-Agentfile.yaml");
    const selected = { quiet: true, scopeAgentfileContent: true, syncModules: ["mcp"] };
    const workspace = { ...selected, authoritative: true, agentfileBaseDir: generated };
    writeFileSync(temporary, "mcp: [{name: example, command: merged}]");
    expect(applyAgentfile(temporary, workspace)?.serversAdded).toEqual(["example"]);
    rmSync(temporary);
    applyAgentfile(project, selected);
    const file = join(realpathSync(generated), "workspace-Agentfile.yaml");
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "merged", declaredBy: [file] }]);
    writeFileSync(temporary, "mcp: []");
    expect(applyAgentfile(temporary, workspace)?.serversRemoved).toEqual(["example"]);
  });
});

it.each(["bare repository", "main without an Agentfile"])("accepts worktree servers for a %s", (kind) => {
  withMcpState((main, worktree) => {
    const git = kind === "bare repository" ? main : join(main, ".git");
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(git, "worktrees", "feature")}\n`);
    expect(applyMcp(worktree, "local")?.serversAdded).toEqual(["example"]);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "local" }]);
  });
});

it.each([
  "user",
  "discovered",
])("restores the original %s MCP transport and headers after a project override", (source) => {
  withMcpState((project, machine) => {
    const original = {
      name: "example",
      source,
      command: "",
      args: [],
      env: {},
      url: "https://tools.example.com/mcp",
      headers: { "X-Example": "Keep-Case" },
    };
    stateModuleDiskIO.write({ ...defaultState(), mcpServers: [original] });
    applyMcp(project, "local");
    applyMcp(machine, undefined, true);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "local" }]);
    expect(applyMcp(project)?.serversRemoved).toEqual([]);
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([original]);
  });
});

it.each([true, false])("merges overlapping MCP claims at save time (existing server: %s)", (existing) => {
  withMcpState((project, other) => {
    const server = { name: "example", source: "agentfile", command: "base", args: [], env: {} };
    const base = existing ? [server] : [];
    stateModuleDiskIO.write({ ...defaultState(), mcpServers: base });
    const slow = createStateManager(stateModuleDiskIO);
    const snapshot = slow.load()!;
    const first = join(realpathSync(project), "Agentfile.yaml");
    const second = join(realpathSync(other), "Agentfile.yaml");
    snapshot.mcpServers = [{ ...server, command: "slow", declaredBy: [first] }];
    createStateManager(stateModuleDiskIO).update((state) => {
      state.mcpServers = [{ ...server, command: "fast", declaredBy: [second] }];
    });
    slow.save(snapshot);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "slow", declaredBy: [second, first] }]);
    applyMcp(project);
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([{ command: "fast", declaredBy: [second] }]);
  });
});

it.each([true, false])("keeps a concurrent MCP claim when the old owner leaves (release last: %s)", (releaseLast) => {
  withMcpState((project, other) => {
    const first = join(realpathSync(project), "Agentfile.yaml");
    const second = join(realpathSync(other), "Agentfile.yaml");
    const server = { name: "example", source: "agentfile", command: "base", args: [], env: {}, declaredBy: [first] };
    stateModuleDiskIO.write({ ...defaultState(), mcpServers: [server] });
    const slow = createStateManager(stateModuleDiskIO);
    const snapshot = slow.load()!;
    const added = [{ ...server, command: "other", declaredBy: [first, second] }];
    snapshot.mcpServers = releaseLast ? [] : added;
    createStateManager(stateModuleDiskIO).update((state) => {
      state.mcpServers = releaseLast ? added : [];
    });
    slow.save(snapshot);
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([{ ...server, command: "other", declaredBy: [second] }]);
  });
});

it("skips a linked worktree even when the main checkout declares only MCP servers", () => {
  withMcpState((project, worktree) => {
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(project, ".git", "worktrees", "feature")}\n`);
    applyMcp(project, "stable");
    applyMcp(worktree, "temporary");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(applyAgentfile(worktree)?.serversUpdated).toEqual([]);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("Skipped this worktree's Agentfile"));
    } finally {
      log.mockRestore();
    }
    expect(stateModuleDiskIO.read()?.mcpServers).toMatchObject([
      { command: "stable", declaredBy: [join(realpathSync(project), "Agentfile.yaml")] },
    ]);
    expect(applyMcp(project)?.serversRemoved).toEqual(["example"]);
  });
});

it("preserves discovered servers, managed memory and saved settings for an unknown catalog name", () => {
  withMcpState((project, machine) => {
    const state = defaultState();
    const discovered = { name: "example", source: "discovered", command: "local", args: [], env: {} };
    const unknown = { ...discovered, name: "missing-catalog-entry", source: "agentfile" };
    state.mcpServers = [discovered, unknown];
    const memory = enableMemoryInState(state);
    stateModuleDiskIO.write(state);
    writeFileSync(join(machine, "Agentfile.yaml"), "mcp: [missing-catalog-entry]\n");
    expect(applyAgentfile(machine, { quiet: true, authoritative: true })?.serversRemoved).toEqual([]);
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([discovered, unknown, memory]);
    applyMcp(project, "local");
    expect(applyMcp(project)?.serversRemoved).toEqual([]);
    expect(stateModuleDiskIO.read()?.mcpServers).toEqual([discovered, unknown, memory]);
  });
});

it("keeps separate directory registrations from different Agentfiles", () => {
  const dir = { label: "tools", path: "/tools", origin: "agentfile" };
  stateModuleDiskIO.write(defaultState());
  const manager = createStateManager(stateModuleDiskIO);
  const snapshot = manager.load()!;
  snapshot.skillSourceDirs = [{ ...dir, agentfile: "/one" }];
  stateModuleDiskIO.write({ ...defaultState(), skillSourceDirs: [{ ...dir, agentfile: "/two" }] });
  manager.save(snapshot);
  expect(stateModuleDiskIO.read()?.skillSourceDirs?.map((entry) => entry.agentfile)).toEqual(["/one", "/two"]);
});

it("keeps an added entry when this run removed the whole collection (#3085)", () => {
  const dir = (path: string) => ({ label: "tools", path, origin: "cli" });
  stateModuleDiskIO.write({ ...defaultState(), skillSourceDirs: [dir("/last")] });
  const manager = createStateManager(stateModuleDiskIO);
  const snapshot = manager.load()!;
  createStateManager(stateModuleDiskIO).update((state) => {
    state.skillSourceDirs!.push(dir("/added"));
  });
  delete snapshot.skillSourceDirs;
  manager.save(snapshot);
  expect(stateModuleDiskIO.read()?.skillSourceDirs).toEqual([dir("/added")]);
});

it("keeps the first writer's settings if the file appeared after load", () => {
  rmSync(getStatePath(), { force: true });
  const manager = createStateManager(stateModuleDiskIO);
  expect(manager.load()).toBeUndefined();
  stateModuleDiskIO.write({ ...defaultState(), sources: [source("/first")] });
  manager.save({ ...defaultState(), sources: [source("/second")] });
  expect(stateModuleDiskIO.read()?.sources).toEqual(expect.arrayContaining([source("/first"), source("/second")]));
});

it("saves everything when the file was removed after the load", () => {
  stateModuleDiskIO.write({ ...defaultState(), sources: [source("/one")] });
  const manager = createStateManager(stateModuleDiskIO);
  const snapshot = manager.load()!;
  rmSync(getStatePath());
  snapshot.catalogVersion = "2";
  expect(manager.save(snapshot)).toBeUndefined();
  expect(stateModuleDiskIO.read()).toMatchObject({ sources: [source("/one")], catalogVersion: "2" });
});

it("preserves concurrent edits on a direct retry after a rejected write", () => {
  stateModuleDiskIO.write(defaultState());
  const write = vi.fn(stateModuleDiskIO.write).mockReturnValueOnce(false);
  const manager = createStateManager({ ...stateModuleDiskIO, write });
  const snapshot = manager.load()!;
  snapshot.catalogVersion = "2";
  expect(manager.save(snapshot)).toBe(false);
  stateModuleDiskIO.write({ ...defaultState(), declinedMcpServers: ["example"] });
  manager.save(snapshot);
  expect(stateModuleDiskIO.read()).toMatchObject({ declinedMcpServers: ["example"], catalogVersion: "2" });
});

it("saves on Windows without a Unix descriptor lock", () => {
  const platform = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    expect(stateModuleDiskIO.write(defaultState())).toBeUndefined();
    expect(stateModuleDiskIO.read()).toEqual(defaultState());
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
});

it("keeps an intervening edit when a slow writer saves its own changes twice", () => {
  const slow = createStateManager(stateModuleDiskIO);
  const other = createStateManager(stateModuleDiskIO);
  stateModuleDiskIO.write({ ...defaultState(), agentfileSkills: ["old"] });
  const snapshot = slow.load()!;
  other.update((state) => {
    state.declinedMcpServers = ["example"];
  });
  delete snapshot.agentfileSkills;
  slow.save(snapshot);
  expect(snapshot.declinedMcpServers).toEqual(["example"]);
  other.update((state) => {
    delete state.declinedMcpServers;
    state.externalMcpServers = ["second"];
  });
  snapshot.catalogVersion = "2.0.0";
  slow.save(snapshot);
  const saved = stateModuleDiskIO.read();
  expect(saved).toMatchObject({ externalMcpServers: ["second"], catalogVersion: "2.0.0" });
  expect(saved).not.toHaveProperty("declinedMcpServers");
  expect(saved).not.toHaveProperty("agentfileSkills");
});

it.each([["status", "--ci"], ["status"], ["init", "--skip-install", "--skip-sync"]])(
  "names the required helper and installation command in %s %s",
  (...args) => {
    const home = mkdtempSync(join(homedir(), "status-"));
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      env: { HOME: home, PATH: home, AGENTBREW_EVENTS: "0", DO_NOT_TRACK: "1" },
      encoding: "utf8",
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    expect(result.error).toBeUndefined();
    if (args.includes("--ci")) expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("brew install jq");
  },
  CLI_TEST_TIMEOUT_MS,
);

it.each([
  ["selectors-pure", "PreToolUse", 2],
  ["verify-before-completion", "Stop", 0],
  ["goal-set-loads-run-goal", "UserPromptSubmit", 0],
] as const)("reports missing jq once for %s on %s", (script, event, expected) => {
  const home = mkdtempSync(join(homedir(), "hook-"));
  symlinkSync("/usr/bin/dirname", join(home, "dirname"));
  const result = spawnSync("/bin/bash", [`hooks/checks/${script}.sh`], {
    env: { HOME: home, PATH: home },
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: event }),
  });
  expect(result.status).toBe(expected);
  expect(result.stderr.match(/brew install jq/g)).toHaveLength(1);
});

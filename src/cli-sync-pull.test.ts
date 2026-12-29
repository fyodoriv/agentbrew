import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// state.ts resolves its path from HOME at import time, so HOME must point at a
// tmpdir before any module loads. The real ~/.config/agentbrew is never touched.
const { home, previousHome } = vi.hoisted(() => {
  const { mkdtempSync: mk } = require("node:fs") as typeof import("node:fs");
  const { tmpdir: td } = require("node:os") as typeof import("node:os");
  const { join: j } = require("node:path") as typeof import("node:path");
  const previous = process.env.HOME;
  const dir = mk(j(td(), "sync-pull-home-"));
  process.env.HOME = dir;
  return { home: dir, previousHome: previous };
});

vi.mock("./commands/cli-catalog.js", () => ({ registerCatalogCommands: vi.fn() }));
vi.mock("./commands/cli-classify.js", () => ({ registerClassifyCommand: vi.fn() }));
vi.mock("./commands/cli-completions.js", () => ({ registerCompletionCommands: vi.fn() }));
vi.mock("./commands/cli-core.js", () => ({ registerCoreCommands: vi.fn() }));
vi.mock("./commands/cli-env.js", () => ({ registerEnvCommands: vi.fn() }));
vi.mock("./commands/cli-infra.js", () => ({ registerInfraCommands: vi.fn() }));
vi.mock("./commands/cli-install.js", () => ({
  applyAgentfileAndInstall: vi.fn(),
  registerDefaultAction: vi.fn(),
  registerInstallCommand: vi.fn(),
}));
vi.mock("./team/commands/cli-team.js", () => ({ registerTeamCommands: vi.fn() }));
vi.mock("./commands/cli-lock.js", () => ({ registerLockCommands: vi.fn() }));
vi.mock("./commands/cli-mcp.js", () => ({ registerMcpCommands: vi.fn() }));
vi.mock("./commands/cli-ops.js", () => ({ registerOpsCommands: vi.fn() }));
vi.mock("./commands/cli-sync-subcommands.js", () => ({ registerSyncSubcommands: vi.fn() }));
vi.mock("./motd.js", () => ({ printMotd: vi.fn() }));
vi.mock("./update.js", () => ({ update: vi.fn() }));
vi.mock("./sync-runner.js", async (original) => ({
  ...(await original<typeof import("./sync-runner.js")>()),
  runSyncParallel: vi.fn(),
}));
vi.mock("./catalog/install.js", () => ({ install: vi.fn() }));

import { applyAgentfile } from "./agentfile.js";
import { LOCAL_SKILL_DIRECTORY_ORIGIN } from "./agentfile-skill-directories.js";
import { install as catalogInstall } from "./catalog/install.js";
import { buildProgram } from "./cli.js";
import { applyAgentfileAndInstall } from "./commands/cli-install.js";
import { workspaceAgentfilePath } from "./core/workspaces.js";
import { MEMORY_MANAGED_SERVER_NAME, MEMORY_MANAGED_SOURCE } from "./memory/constants.js";
import { invalidateState, loadState, saveState } from "./state.js";
import { pruneStaleAgentfileArtifacts } from "./sync/stale-agentfile-artifacts.js";
import type { Source } from "./types.js";
import { update } from "./update.js";

const mockUpdate = vi.mocked(update);
const mockCatalogInstall = vi.mocked(catalogInstall);

const STALE_URL = "your-org/example-repo";
const FIXED_URL = "git@github.example.com:your-org/example-repo.git";

function seedHome(): void {
  const configDir = join(home, ".config", "agentbrew");
  mkdirSync(configDir, { recursive: true });
  const stale: Source = {
    url: STALE_URL,
    type: "github",
    skillsInstalled: [],
    availableItems: [],
    addedAt: "2026-01-01T00:00:00.000Z",
    origin: "agentfile",
  };
  writeFileSync(join(configDir, "state.yaml"), yaml.dump({ agents: [], mcpServers: [], sources: [stale] }));
  writeFileSync(join(configDir, "Agentfile.yaml"), yaml.dump({ sources: [FIXED_URL] }));
}

/** Fixture URLs in state right now. State load may add unrelated default sources. */
function seenFixtureUrls(): string[] {
  const fixtureUrls = new Set([STALE_URL, FIXED_URL]);
  return (loadState()?.sources ?? []).map((s) => s.url).filter((url) => fixtureUrls.has(url));
}

function runSync(...flags: string[]): Promise<unknown> {
  const program = buildProgram();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  return program.parseAsync(["node", "test", "sync", ...flags]);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUpdate.mockResolvedValue("deployed");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  rmSync(join(home, ".config"), { recursive: true, force: true });
  invalidateState();
  seedHome();
});

afterAll(() => {
  process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe("sync --pull applies the global Agentfile before pulling", () => {
  it("rolls back to the rules from before the global Agentfile changed them", async () => {
    const config = join(home, ".config", "agentbrew");
    const shared = join(config, "shared-rules.md");
    const policy = join(config, "Agentfile.yaml");
    writeFileSync(policy, yaml.dump({ rules: "First rule." }));
    await runSync("--pull", "--only", "rules");
    const original = readFileSync(shared, "utf8");
    expect(original).toContain("First rule.");
    writeFileSync(policy, yaml.dump({ rules: "Second rule." }));
    await runSync("--pull", "--only", "rules");
    expect(readFileSync(shared, "utf8")).toContain("Second rule.");
    await runSync("--rollback");
    expect(readFileSync(shared, "utf8")).toBe(original);
  });

  it("rejects an empty pull selection before rewriting state or installing", async () => {
    const path = join(home, ".config", "agentbrew", "state.yaml");
    const before = readFileSync(path);
    const program = buildProgram()
      .exitOverride()
      .configureOutput({ writeErr: () => {} });
    await expect(program.parseAsync(["node", "test", "sync", "--pull", "--only", ""])).rejects.toMatchObject({
      exitCode: 1,
    });
    expect(readFileSync(path)).toEqual(before);
    expect(mockCatalogInstall).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("pulls from the corrected source URL and prunes the stale entry in one run", async () => {
    let urlsSeenByPull: string[] = [];
    mockUpdate.mockImplementation(async () => {
      invalidateState();
      urlsSeenByPull = seenFixtureUrls();
      return "deployed" as const;
    });

    await runSync("--pull");

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(urlsSeenByPull).toEqual([FIXED_URL]);
  });

  it("keeps the stale entry but still adds the corrected one with --no-prune", async () => {
    const skillsOff = { lint: "disabled for this machine" };
    writeFileSync(join(home, ".config", "agentbrew", "Agentfile.yaml"), yaml.dump({ sources: [FIXED_URL], skillsOff }));
    let urlsSeenByPull: string[] = [];
    mockUpdate.mockImplementation(async () => {
      invalidateState();
      urlsSeenByPull = seenFixtureUrls();
      return "deployed" as const;
    });

    await runSync("--pull", "--no-prune");

    expect(urlsSeenByPull).toEqual([STALE_URL, FIXED_URL]);
    expect(loadState()?.skillsOff).toEqual(skillsOff);
  });

  it("does not write state when --dry-run is set", async () => {
    let urlsSeenByPull: string[] = [];
    mockUpdate.mockImplementation(async () => {
      invalidateState();
      urlsSeenByPull = seenFixtureUrls();
      return "preview" as const;
    });

    await runSync("--pull", "--dry-run");

    expect(urlsSeenByPull).toEqual([STALE_URL]);
  });
});

describe("sync --pull dry-run", () => {
  it("tells update() to dry-run so nothing is fetched or written", async () => {
    await runSync("--pull", "--dry-run");

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith({ snapshotHandled: true, pruneGlobalAgentfileSkills: false, dryRun: true });
  });

  it("does not pass dry-run to update() on a real pull", async () => {
    await runSync("--pull");

    expect(mockUpdate).toHaveBeenCalledWith({
      snapshotHandled: true,
      pruneGlobalAgentfileSkills: false,
      dryRun: false,
    });
  });
});

describe("sync --pull selected skill pruning", () => {
  it.each([
    false,
    true,
  ])("defers dropped-skill deletion until skills are selected (source removed: %s)", async (dropSource) => {
    const name = "selected-prune-fixture";
    const config = join(home, ".config", "agentbrew");
    const staging = join(config, "installed-skills", name);
    const deployed = join(home, ".claude", "skills", name);
    mkdirSync(staging, { recursive: true });
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    writeFileSync(join(staging, "SKILL.md"), "OWNED_SKILL_FIXTURE\n");
    symlinkSync(staging, deployed, "dir");
    try {
      const state = loadState()!;
      state.agentfileSkills = [name];
      state.sources = [
        {
          url: STALE_URL,
          type: "github",
          skillsInstalled: [name],
          availableItems: [],
          addedAt: "2026-01-01",
          origin: "agentfile",
        },
      ];
      saveState(state);
      writeFileSync(join(config, "Agentfile.yaml"), yaml.dump({ sources: dropSource ? [] : [STALE_URL], skills: [] }));
      await runSync("--pull", "--only", "hooks");
      expect(existsSync(join(staging, "SKILL.md"))).toBe(true);
      expect(readFileSync(join(deployed, "SKILL.md"), "utf8")).toBe("OWNED_SKILL_FIXTURE\n");
      expect(loadState()?.agentfileSkills).toEqual([name]);

      await runSync("--pull", "--only", "skills");
      expect(existsSync(staging)).toBe(false);
      expect(loadState()?.agentfileSkills).toEqual([]);
    } finally {
      rmSync(deployed, { force: true });
    }
  });
});

describe("sync --pull selected rule aliases", () => {
  it.each([
    "source-link",
    "output-link",
  ])("retains excluded rule bytes and ownership until rules are selected: %s", async (alias) => {
    const config = join(home, ".config", "agentbrew");
    const shared = join(config, "shared-rules.md");
    const output = join(home, ".claude", "CLAUDE.md");
    mkdirSync(join(home, ".claude"), { recursive: true });
    if (alias === "source-link") {
      writeFileSync(output, "OWNER_RULE_FILE_FIXTURE\n");
      symlinkSync(output, shared);
    } else {
      writeFileSync(shared, "OWNER_RULE_FILE_FIXTURE\n");
      symlinkSync(shared, output);
    }
    try {
      const policy = join(config, "Agentfile.yaml");
      writeFileSync(policy, yaml.dump({ sources: [STALE_URL], rules: "ORIGINAL_RULE_FIXTURE" }));
      await runSync("--pull", "--only", "rules");
      const before = readFileSync(output, "utf8");
      const owners = JSON.stringify([loadState()?.agentfileRuleOwners, loadState()?.agentfileRuleHashes]);
      expect(before).toContain("ORIGINAL_RULE_FIXTURE");
      writeFileSync(policy, yaml.dump({ sources: [STALE_URL], rules: "REPLACEMENT_RULE_FIXTURE" }));

      await runSync("--pull", "--only", "hooks");
      expect(readFileSync(output, "utf8")).toBe(before);
      expect(readFileSync(shared, "utf8")).toBe(before);
      expect(JSON.stringify([loadState()?.agentfileRuleOwners, loadState()?.agentfileRuleHashes])).toBe(owners);

      await runSync("--pull", "--only", "rules");
      expect(readFileSync(output, "utf8")).toContain("REPLACEMENT_RULE_FIXTURE");
      expect(readFileSync(output, "utf8")).not.toContain("ORIGINAL_RULE_FIXTURE");
      expect(readFileSync(shared, "utf8")).toBe(readFileSync(output, "utf8"));
      expect(JSON.stringify([loadState()?.agentfileRuleOwners, loadState()?.agentfileRuleHashes])).not.toBe(owners);
    } finally {
      rmSync(output, { force: true });
    }
  });
});

describe("sync --pull installs Agentfile-requested skills in the same run", () => {
  function writeAgentfile(content: object): void {
    writeFileSync(join(home, ".config", "agentbrew", "Agentfile.yaml"), yaml.dump(content));
  }

  it("installs requested skills before the pull deploys, so their pruned sources return", async () => {
    writeAgentfile({ sources: [FIXED_URL], skills: ["task-command-center"] });
    const order: string[] = [];
    mockUpdate.mockImplementation(async () => {
      order.push("pull");
      return "deployed" as const;
    });
    mockCatalogInstall.mockImplementation(async () => {
      order.push("install");
    });

    await runSync("--pull");

    expect(order).toEqual(["install", "pull"]);
    expect(mockCatalogInstall).toHaveBeenCalledWith("task-command-center", { skillOnly: true });
  });

  it("re-adds a catalog skill source the Agentfile sources list omits (regression: pull removed skills)", async () => {
    writeAgentfile({ sources: [FIXED_URL], skills: ["task-command-center"] });
    const catalogUrl = "fyodoriv/agentbrew";
    mockCatalogInstall.mockImplementation(async () => {
      const { saveState } = await import("./state.js");
      const state = loadState();
      if (state) {
        state.sources = [
          ...(state.sources ?? []),
          {
            url: catalogUrl,
            type: "github",
            skillsInstalled: ["task-command-center"],
            availableItems: [],
            addedAt: "2026-01-01T00:00:00.000Z",
            origin: "user",
          },
        ];
        saveState(state);
        invalidateState();
      }
    });
    let sourcesAtPull: string[] = [];
    mockUpdate.mockImplementation(async () => {
      invalidateState();
      sourcesAtPull = (loadState()?.sources ?? []).map((s) => s.url);
      return "deployed" as const;
    });

    await runSync("--pull");

    expect(sourcesAtPull).toContain(catalogUrl);
  });

  it("installs nothing with --dry-run", async () => {
    writeAgentfile({ sources: [FIXED_URL], skills: ["task-command-center"] });

    await runSync("--pull", "--dry-run");

    expect(mockCatalogInstall).not.toHaveBeenCalled();
  });
});

describe("selected workspace stable ownership", () => {
  it("keeps one owner for real rules and skill declarations after two cold-home applies", async () => {
    const actual = await vi.importActual<typeof import("./commands/cli-install.js")>("./commands/cli-install.js");
    vi.mocked(applyAgentfileAndInstall)
      .mockImplementationOnce(actual.applyAgentfileAndInstall)
      .mockImplementationOnce(actual.applyAgentfileAndInstall);
    const root = join(home, "workspace");
    const repo = join(root, "fixture");
    const policy = join(repo, "Agentfile.yaml");
    const generated = workspaceAgentfilePath();
    const owner = dirname(generated);
    const rulesPath = join(home, ".config", "agentbrew", "shared-rules.md");
    const flags = ["--only", "rules,skills", "--no-recommended", "--workspaces", root];
    mkdirSync(repo, { recursive: true });
    expect(existsSync(owner)).toBe(false);
    writeFileSync(policy, "rules: First synthetic team rule.\nskillDirectories: [./owned-skills]\n");

    await runSync(...flags);
    invalidateState();
    const firstOwners = loadState()?.agentfileRuleOwners;
    writeFileSync(policy, "rules: Second synthetic team rule.\nskillDirectories: [./owned-skills]\n");
    await runSync(...flags);
    invalidateState();

    const state = loadState();
    if (!state) throw new Error("Synthetic state is missing");
    const rules = readFileSync(rulesPath, "utf8");
    expect(firstOwners).toEqual({ generated: owner });
    expect(state.agentfileRuleOwners).toEqual({ generated: owner });
    expect(state.skillSourceDirs?.filter((entry) => entry.path === join(repo, "owned-skills"))).toEqual([
      expect.objectContaining({ agentfile: owner }),
    ]);
    expect(rules).toContain("Second synthetic team rule.");
    expect(rules).not.toContain("First synthetic team rule.");
    expect(existsSync(owner)).toBe(true);
    expect(existsSync(generated)).toBe(false);
    expect(pruneStaleAgentfileArtifacts(state, rules)).toEqual({ content: rules, changed: false });
  });
});

describe("selected Agentfile state fields", () => {
  it.each(["mcp", "hooks", "models", "all"] as const)("persists only the %s preparation fields", (facet) => {
    const config = join(home, ".config", "agentbrew");
    const policy = join(config, "Agentfile.yaml");
    const state = loadState();
    if (!state) throw new Error("Synthetic state is missing");
    state.mcpServers = [{ name: "fixture-old", command: "node", args: [], env: {}, source: "agentfile" }];
    state.hooks = [{ event: "PreToolUse", type: "command", command: "old-fixture", source: "agentfile" }];
    state.defaultModel = "fixture-old-model";
    saveState(state);
    invalidateState();
    writeFileSync(
      policy,
      yaml.dump({
        sources: [STALE_URL],
        mcp: [{ name: "fixture-new", command: "node", args: [] }],
        hooks: [{ event: "PreToolUse", command: "new-fixture" }],
        defaultModel: "fixture-new-model",
      }),
    );

    applyAgentfile(policy, {
      quiet: true,
      authoritative: true,
      ...(facet === "all" ? {} : { syncModules: [facet], scopeAgentfileContent: true }),
    });
    invalidateState();

    const saved = loadState();
    const applied = (name: typeof facet) => facet === "all" || facet === name;
    expect(saved?.mcpServers?.filter(({ name }) => name.startsWith("fixture-")).map(({ name }) => name)).toEqual([
      applied("mcp") ? "fixture-new" : "fixture-old",
    ]);
    expect(saved?.hooks?.map(({ command }) => command)).toEqual([applied("hooks") ? "new-fixture" : "old-fixture"]);
    expect(saved?.defaultModel).toBe(applied("models") ? "fixture-new-model" : "fixture-old-model");
  });
});

describe("selected Agentfile source directories", () => {
  it.each(["commands", "agents", "skills", "all"] as const)("updates only the %s directory ownership", (facet) => {
    const config = join(home, ".config", "agentbrew");
    const policy = join(config, "Agentfile.yaml");
    const state = loadState();
    if (!state) throw new Error("Synthetic state is missing");
    const entry = (path: string, origin = "agentfile") => ({ path: join(config, path), origin, agentfile: config });
    const command = entry("old-commands");
    const agent = entry("old-agents");
    const skill = entry("old-skills", LOCAL_SKILL_DIRECTORY_ORIGIN);
    state.commandSourceDirs = [{ ...command, label: "fixture" }];
    state.agentSourceDirs = [{ ...agent, label: "fixture" }];
    state.skillSourceDirs = [{ ...skill, label: "fixture" }];
    saveState(state);
    invalidateState();
    writeFileSync(
      policy,
      yaml.dump({
        sources: [STALE_URL],
        commands: ["./new-commands"],
        agents: ["./new-agents"],
        skillDirectories: ["./new-skills"],
      }),
    );

    applyAgentfile(policy, {
      quiet: true,
      authoritative: true,
      ...(facet === "all" ? {} : { syncModules: [facet], scopeAgentfileContent: true }),
    });
    invalidateState();

    const saved = loadState();
    const applied = (name: typeof facet) => facet === "all" || facet === name;
    expect(saved?.commandSourceDirs).toMatchObject([applied("commands") ? entry("new-commands") : command]);
    expect(saved?.agentSourceDirs).toMatchObject([applied("agents") ? entry("new-agents") : agent]);
    expect(saved?.skillSourceDirs).toMatchObject([
      applied("skills") ? entry("new-skills", LOCAL_SKILL_DIRECTORY_ORIGIN) : skill,
    ]);
  });
});

describe("selected Agentfile source and memory state", () => {
  it.each(["skills", "mcp", "hooks", "all"] as const)("keeps state within %s preparation", (facet) => {
    const policy = join(home, ".config", "agentbrew", "Agentfile.yaml");
    writeFileSync(policy, yaml.dump({ sources: [FIXED_URL], memory: { enabled: true } }));
    const state = loadState();
    if (!state) throw new Error("Synthetic state is missing");
    state.workSteps = ["synthetic migration marker"];
    saveState(state);
    invalidateState();

    applyAgentfile(policy, {
      quiet: true,
      authoritative: true,
      ...(facet === "all" ? {} : { syncModules: [facet], scopeAgentfileContent: true }),
    });
    invalidateState();

    const saved = loadState();
    const sourcesSelected = facet === "skills" || facet === "all";
    const memorySelected = facet === "mcp" || facet === "all";
    expect(seenFixtureUrls()).toEqual([sourcesSelected ? FIXED_URL : STALE_URL]);
    expect(saved?.memory?.enabled === true).toBe(memorySelected);
    expect(
      saved?.mcpServers?.some(
        ({ name, source }) => name === MEMORY_MANAGED_SERVER_NAME && source === MEMORY_MANAGED_SOURCE,
      ) ?? false,
    ).toBe(memorySelected);
    expect(saved?.workSteps).toEqual(facet === "all" ? undefined : ["synthetic migration marker"]);
  });
});

describe("selected pull keeps established mixed preparation", () => {
  it("applies its mixed Agentfile before an MCP-only pull dispatch", async () => {
    const config = join(home, ".config", "agentbrew");
    writeFileSync(
      join(config, "Agentfile.yaml"),
      yaml.dump({
        sources: [FIXED_URL],
        mcp: [{ name: "fixture-pull", command: "node", args: [] }],
        hooks: [{ event: "PreToolUse", command: "fixture-pull-hook" }],
        defaultModel: "fixture-pull-model",
        memory: { enabled: true },
        commands: ["./fixture-pull-commands"],
      }),
    );
    let prepared: ReturnType<typeof loadState> | undefined;
    mockUpdate.mockImplementationOnce(async () => {
      invalidateState();
      prepared = loadState();
      return "deployed" as const;
    });

    await runSync("--pull", "--only", "mcp");

    expect(mockUpdate).toHaveBeenCalledOnce();
    expect(prepared?.mcpServers?.map(({ name }) => name)).toContain("fixture-pull");
    expect(prepared?.hooks?.map(({ command }) => command) ?? []).toContain("fixture-pull-hook");
    expect(prepared?.defaultModel).toBe("fixture-pull-model");
    expect(prepared?.memory?.enabled).toBe(true);
    expect(prepared?.sources?.map(({ url }) => url)).toContain(FIXED_URL);
    expect(prepared?.commandSourceDirs?.map(({ path }) => path)).toContain(join(config, "fixture-pull-commands"));
  });
});

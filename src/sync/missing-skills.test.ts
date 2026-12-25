import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The install step does nothing, so a listed catalog skill cannot deploy (#2776).
vi.mock("../catalog/install.js", () => ({ install: vi.fn(), installSkills: vi.fn(), flushInstallSummary: vi.fn() }));
vi.mock("../drift.js", () => ({ collectDrift: vi.fn(() => []), formatDriftSummary: vi.fn(() => "") }));
vi.mock("../measure/context-budget.js", () => ({ maybeMeasureContextBudgetAfterSync: vi.fn() }));
// A small catalog, so no test depends on what the shipped one lists.
vi.mock("../catalog/types.js", async (original) => ({
  ...(await original<typeof import("../catalog/types.js")>()),
  loadCatalog: () => ({
    skills: [{ name: "from-catalog", source: "https://example.com/skills.git" }],
    mcp_servers: [],
    rules: [],
  }),
}));

import { applyAgentfileAndInstall } from "../commands/cli-install.js";
import { defaultState, saveState } from "../state.js";
import { runSyncParallel } from "../sync-runner.js";
import { expandHome } from "../utils.js";
import { syncSkillsOrThrow } from "./skills-sync.js";

describe("a skill an Agentfile lists that sync cannot deploy", () => {
  let repo: string;
  const previous = process.env.AGENTBREW_DIR;
  const fromCatalog = "from-catalog";
  const claudeSkills = () => expandHome("~/.claude/skills");

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "missing-skills-"));
    const dir = join(repo, "skill-plugins", "dev", "shipped");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: shipped\ndescription: Demo.\n---\n");
    mkdirSync(expandHome("~/.claude"), { recursive: true });
    mkdirSync(expandHome("~/.config/agentbrew"), { recursive: true });
    process.env.AGENTBREW_DIR = repo;
    vi.spyOn(process, "cwd").mockReturnValue(repo);
    saveState(defaultState());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previous === undefined) delete process.env.AGENTBREW_DIR;
    else process.env.AGENTBREW_DIR = previous;
    rmSync(repo, { recursive: true, force: true });
    rmSync(claudeSkills(), { recursive: true, force: true });
    rmSync(expandHome("~/.agents"), { recursive: true, force: true });
    rmSync(expandHome("~/.config/agentbrew/Agentfile.yaml"), { force: true });
  });

  /** Sync skills and return every warning line that names `name`. */
  async function sync(yaml: string, names: string[], only?: string[]): Promise<string[][]> {
    writeFileSync(expandHome("~/.config/agentbrew/Agentfile.yaml"), yaml);
    writeFileSync(join(repo, "Agentfile.yaml"), yaml);
    return run(names, { ...(only && { syncModules: only }) });
  }

  /** Run the sync and group the warning lines by the name each one holds. */
  async function run(names: string[], options: Parameters<typeof runSyncParallel>[1]): Promise<string[][]> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runSyncParallel([{ name: "skills", fn: () => syncSkillsOrThrow({ quiet: true }) }], options);
    const lines = warn.mock.calls.flat().map(String);
    return names.map((name) => lines.filter((line) => line.includes(name)));
  }

  it("warns once for each missing skill, with the reason", async () => {
    const [ghost, catalog, shipped] = await sync(`skills:\n  - ghost\n  - ${fromCatalog}\n  - shipped\n`, [
      "ghost",
      `'${fromCatalog}'`,
      "shipped",
    ]);

    expect(ghost).toEqual([expect.stringContaining("no catalog skill or built-in skill has this name")]);
    expect(catalog).toEqual([expect.stringContaining("the install from https://")]);
    expect(shipped).toEqual([]);
  });

  it("gives no warning when every listed skill deploys", async () => {
    const [all] = await sync("skills:\n  - shipped\n", ["Skill"]);

    expect(all).toEqual([]);
  });

  it("gives no warning for a skill the person turned off", async () => {
    const [ghost] = await sync("skills:\n  - ghost\nskillsOff:\n  - ghost\n", ["is not installed"]);

    expect(ghost).toEqual([]);
  });

  it("checks the skills of a --agentfile run", async () => {
    const path = join(repo, "explicit-Agentfile.yaml");
    writeFileSync(path, "skills:\n  - ghost\n");
    const requestedSkills = await applyAgentfileAndInstall(path);
    const [ghost] = await run(["ghost"], { skipGlobalAgentfile: true, agentfilePath: path, requestedSkills });

    expect(ghost).toEqual([expect.stringContaining("is not installed")]);
  });

  it("counts a skill listed by its frontmatter name when the folder differs", async () => {
    const dir = join(repo, "skill-plugins", "dev", "folder-name");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: listed-name\ndescription: Demo.\n---\n");

    const [listed] = await sync("skills:\n  - listed-name\n", ["listed-name"]);

    expect(listed).toEqual([]);
  });

  it("counts a skill that only the project's .claude/skills holds", async () => {
    const dir = join(repo, ".claude", "skills", "local-only");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: local-only\n---\n");

    const [local] = await sync("skills:\n  - local-only\n", ["local-only"]);

    expect(local).toEqual([]);
  });

  it("counts a skill that an installed Claude plugin replaces", async () => {
    const plugins = expandHome("~/.claude/plugins");
    mkdirSync(plugins, { recursive: true });
    writeFileSync(
      join(plugins, "installed_plugins.json"),
      JSON.stringify({ plugins: { "insecure-defaults@trailofbits": [{ scope: "user" }] } }),
    );

    const [converted] = await sync("skills:\n  - insecure-defaults\n", ["'insecure-defaults'"]);

    expect(converted).toEqual([]);
    rmSync(plugins, { recursive: true, force: true });
  });

  it("keeps the unknown-skill line when no agent is detected", async () => {
    rmSync(expandHome("~/.claude"), { recursive: true, force: true });
    saveState({ ...defaultState(), agents: [] });

    const [ghost] = await sync("skills:\n  - ghost\n", ["ghost"]);

    expect(ghost).toEqual([expect.stringContaining("Unknown skill in Agentfile: ghost")]);
  });

  it("checks nothing when the run leaves skills out", async () => {
    const [ghost] = await sync("skills:\n  - ghost\n", ["ghost"], ["mcp"]);

    expect(ghost).toEqual([]);
  });
});

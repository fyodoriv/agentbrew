import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The install step does nothing, so a listed catalog skill cannot deploy (#2776).
vi.mock("../catalog/install.js", () => ({ install: vi.fn(), installSkills: vi.fn(), flushInstallSummary: vi.fn() }));
vi.mock("../drift.js", () => ({ collectDrift: vi.fn(() => []), formatDriftSummary: vi.fn(() => "") }));
vi.mock("../measure/context-budget.js", () => ({ maybeMeasureContextBudgetAfterSync: vi.fn() }));

import { loadCatalog } from "../catalog/types.js";
import { defaultState, saveState } from "../state.js";
import { runSyncParallel } from "../sync-runner.js";
import { expandHome } from "../utils.js";
import { syncSkillsOrThrow } from "./skills-sync.js";

describe("a skill an Agentfile lists that sync cannot deploy", () => {
  let repo: string;
  const previous = process.env.AGENTBREW_DIR;
  const fromCatalog = loadCatalog().skills.find((s) => s.source.startsWith("https://"))?.name as string;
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
    rmSync(expandHome("~/.config/agentbrew/Agentfile.yaml"), { force: true });
  });

  /** Sync skills and return every warning line that names `name`. */
  async function sync(yaml: string, names: string[], only?: string[]): Promise<string[][]> {
    writeFileSync(expandHome("~/.config/agentbrew/Agentfile.yaml"), yaml);
    writeFileSync(join(repo, "Agentfile.yaml"), yaml);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await runSyncParallel([{ name: "skills", fn: () => syncSkillsOrThrow({ quiet: true }) }], {
      ...(only && { syncModules: only }),
    });
    const lines = warn.mock.calls.flat().map(String);
    return names.map((name) => lines.filter((line) => line.includes(name)));
  }

  it("warns once for each missing skill, with the reason", async () => {
    const [ghost, catalog, shipped] = await sync(`skills:\n  - ghost\n  - ${fromCatalog}\n  - shipped\n`, [
      "ghost",
      `'${fromCatalog}'`,
      "shipped",
    ]);

    expect(ghost).toEqual([expect.stringContaining("no catalog entry or built-in skill has this name")]);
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

  it("checks nothing when the run leaves skills out", async () => {
    const [ghost] = await sync("skills:\n  - ghost\n", ["ghost"], ["mcp"]);

    expect(ghost).toEqual([]);
  });
});

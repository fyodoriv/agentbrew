import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lint.js", () => ({
  lint: vi.fn().mockReturnValue(true),
  lintCounts: vi.fn().mockReturnValue({ errors: 0, warnings: 0 }),
  silentLintCounts: vi.fn().mockReturnValue({ errors: 0, warnings: 0 }),
  validateConfig: vi.fn().mockReturnValue({ errors: 0, warnings: 0, details: [] }),
}));

vi.mock("../status.js", () => ({
  collectStatusData: vi.fn().mockReturnValue({
    agents: [
      { name: "amp", detected: true },
      { name: "claude-code", detected: true },
    ],
    mcpServers: [{ name: "github", source: "catalog" }],
    skills: [{ source: "dev", names: ["context-budget", "next-task"] }],
    commands: { count: 3, deployedTo: 2, totalTargets: 5 },
  }),
}));

import { registerOpsCommands } from "../commands/cli-ops.js";
import { buildTestProgram } from "../commands/test-program.js";
import {
  buildContextBudgetSnapshot,
  CONTEXT_BUDGET_SCHEMA_VERSION,
  measureContextBudget,
  writeContextBudgetSnapshot,
} from "./context-budget.js";

describe("context-budget snapshot", () => {
  let tempHome: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    tempHome = mkdtempSync(join(tmpdir(), "agentbrew-metrics-"));
    process.env.HOME = tempHome;

    const configDir = join(tempHome, ".config", "agentbrew");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "shared-rules.md"), `## Big section\n\n${"word ".repeat(2000)}`, "utf-8");
    writeFileSync(join(configDir, "AGENTS.md"), "# Instructions\n\nShort body.\n", "utf-8");
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  it("builds a schema-versioned snapshot with static and inventory fields", () => {
    const snapshot = buildContextBudgetSnapshot({ skipCcusage: true, quiet: true });
    expect(snapshot.schemaVersion).toBe(CONTEXT_BUDGET_SCHEMA_VERSION);
    expect(snapshot.measuredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(snapshot.static.projectedDeployedTokens).toBeGreaterThan(0);
    expect(snapshot.static.topSections.length).toBeGreaterThan(0);
    expect(snapshot.inventory.detectedAgentCount).toBe(2);
    expect(snapshot.inventory.skillCount).toBe(2);
    expect(snapshot.runtime.ccusage.available).toBe(false);
    expect(snapshot.alerts).toEqual([]);
    expect(snapshot.sources).toContain("agentbrew lint + rules-hygiene (static projected tokens)");
  });

  describe("Codex instruction bytes", () => {
    const privateText = "é synthetic instruction";
    const fixture = (bytes: number) => privateText.padEnd(bytes - 1, "x");

    const setup = (limit: number, globalBytes: number, rootBytes: number, childBytes: number) => {
      const codexHome = join(tempHome, "codex");
      const project = join(tempHome, "repo");
      const cwd = join(project, "nested");
      mkdirSync(codexHome);
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(project, ".git"), "gitdir: synthetic");
      const configFile = join(codexHome, "config.toml");
      const globalFile = join(codexHome, "AGENTS.md");
      const rootFile = join(project, "AGENTS.override.md");
      const childFile = join(cwd, "GUIDE.md");
      writeFileSync(configFile, `project_doc_max_bytes = ${limit}\nproject_doc_fallback_filenames = ["GUIDE.md"]\n`);
      writeFileSync(join(codexHome, "AGENTS.override.md"), "\n");
      writeFileSync(globalFile, fixture(globalBytes));
      writeFileSync(join(project, "AGENTS.md"), "ignored project file".repeat(20));
      writeFileSync(rootFile, fixture(rootBytes));
      writeFileSync(childFile, fixture(childBytes));
      vi.stubEnv("CODEX_HOME", codexHome);
      vi.spyOn(process, "cwd").mockReturnValue(cwd);
      return { configFile, globalFile, rootFile, childFile };
    };

    const run = async (...flags: string[]) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await buildTestProgram(registerOpsCommands).parseAsync([
        "node",
        "test",
        "measure",
        "context",
        "--dry-run",
        ...flags,
      ]);
      return log.mock.calls.map(([line]) => String(line)).join("\n");
    };

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it.each([
      {
        name: "below the observable limit",
        global: 24,
        root: 25,
        child: 25,
        loaded: 50,
        combined: 99,
        projectOver: false,
        status: "unknown",
      },
      {
        name: "over the combined limit only",
        global: 30,
        root: 25,
        child: 25,
        loaded: 50,
        combined: 105,
        projectOver: false,
        status: "above-limit",
      },
      {
        name: "over the project-file limit",
        global: 24,
        root: 80,
        child: 40,
        loaded: 100,
        combined: 149,
        projectOver: true,
        status: "above-limit",
      },
    ])("reports $name without instruction text", async (testCase) => {
      const refs = setup(100, testCase.global, testCase.root, testCase.child);
      const output = await run("--quick", "--json");
      expect(output).not.toContain(privateText);
      expect(JSON.parse(output).codex).toEqual({
        configFile: refs.configFile,
        projectDocMaxBytes: 100,
        global: { file: refs.globalFile, bytes: testCase.global },
        project: {
          bytes: testCase.root + testCase.child,
          loadedBytes: testCase.loaded,
          overLimit: testCase.projectOver,
          files: [
            { file: refs.rootFile, bytes: testCase.root, loadedBytes: testCase.root },
            { file: refs.childFile, bytes: testCase.child, loadedBytes: testCase.loaded - testCase.root },
          ],
        },
        combined: { bytes: testCase.combined, lowerBound: true, status: testCase.status },
      });
    });

    it("keeps the global bytes when project loading is disabled", async () => {
      setup(0, 24, 25, 25);
      const output = await run("--quick", "--json");
      expect(JSON.parse(output).codex).toMatchObject({
        projectDocMaxBytes: 0,
        project: { bytes: 50, loadedBytes: 0, overLimit: false },
        combined: { bytes: 24, lowerBound: true, status: "disabled" },
      });
    });

    it("uses the default limit when config is absent and omits unparseable config", async () => {
      const { configFile } = setup(100, 24, 25, 25);
      rmSync(configFile);
      const output = await run("--quick", "--json");
      expect(JSON.parse(output).codex.projectDocMaxBytes).toBe(32_768);

      writeFileSync(configFile, `bad config ${privateText}`);
      const result = buildContextBudgetSnapshot({ skipCcusage: true, quiet: true });
      expect(result.codex).toBeUndefined();
    });

    it("prints paths and the lower bound in the terminal report", async () => {
      const refs = setup(100, 30, 25, 25);
      const output = await run("--skip-ccusage");
      expect(output).toContain("50 / 100 bytes");
      expect(output).toContain("105 bytes (lower bound");
      expect(output).toContain("above the project-file limit");
      for (const path of Object.values(refs)) expect(output).toContain(path);
      expect(output).not.toContain(privateText);
    });
  });

  it("writes dated and latest JSON under ~/.config/agentbrew/metrics", () => {
    const snapshot = buildContextBudgetSnapshot({ skipCcusage: true, quiet: true });
    const paths = writeContextBudgetSnapshot(snapshot);
    expect(paths).toHaveLength(2);
    for (const filePath of paths) {
      expect(existsSync(filePath)).toBe(true);
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as { schemaVersion: number };
      expect(parsed.schemaVersion).toBe(CONTEXT_BUDGET_SCHEMA_VERSION);
    }
    expect(paths[1]).toContain("latest.json");
  });

  it("asks the status collector to print its setup hint on stderr", async () => {
    const { collectStatusData } = await import("../status.js");
    vi.mocked(collectStatusData).mockClear();
    buildContextBudgetSnapshot({ skipCcusage: true, quiet: true });
    expect(collectStatusData).toHaveBeenCalledWith({ stderr: true });
  });

  it("dry-run skips writes", () => {
    const result = measureContextBudget({ dryRun: true, skipCcusage: true, quiet: true });
    expect(result.writtenPaths).toEqual([]);
    expect(result.snapshot?.static.lintPassed).toBe(true);
    expect(existsSync(join(tempHome, ".config", "agentbrew", "metrics", "latest.json"))).toBe(false);
  });

  it("ifStaleMs skips capture when latest.json is fresh", () => {
    const snapshot = buildContextBudgetSnapshot({ skipCcusage: true, quiet: true });
    writeContextBudgetSnapshot(snapshot);
    const result = measureContextBudget({
      dryRun: true,
      skipCcusage: true,
      quiet: true,
      ifStaleMs: 6 * 60 * 60 * 1000,
    });
    expect(result.skipped).toBe(true);
    expect(result.snapshot).toBeUndefined();
  });
});

describe("lint-failed alert counts (#461)", () => {
  it("shows the counts agentbrew lint found, not validateConfig's", async () => {
    const lintModule = await import("../lint.js");
    // Only a check validateConfig does not run (oversized commands) fails lint.
    vi.mocked(lintModule.lint).mockReturnValue(false);
    vi.mocked(lintModule.lintCounts).mockReturnValue({ errors: 6, warnings: 24 });
    vi.mocked(lintModule.validateConfig).mockReturnValue({ errors: 0, warnings: 0, details: [] });

    const snapshot = buildContextBudgetSnapshot({ skipCcusage: true });

    expect(snapshot.static.lintPassed).toBe(false);
    expect(snapshot.static.lintErrors).toBe(6);
    expect(snapshot.static.lintWarnings).toBe(24);
  });
});

describe("quiet snapshot lint counts (measure-quiet-lint-counts)", () => {
  it("uses every agentbrew lint check in quiet mode, not validateConfig alone", async () => {
    const lintModule = await import("../lint.js");
    // A command-size error and 12 warnings that validateConfig does not see.
    vi.mocked(lintModule.silentLintCounts).mockReturnValue({ errors: 1, warnings: 12 });
    vi.mocked(lintModule.validateConfig).mockReturnValue({ errors: 0, warnings: 0, details: [] });

    const snapshot = buildContextBudgetSnapshot({ skipCcusage: true, quiet: true });

    expect(snapshot.static.lintPassed).toBe(false);
    expect(snapshot.static.lintErrors).toBe(1);
    expect(snapshot.static.lintWarnings).toBe(12);
  });
});

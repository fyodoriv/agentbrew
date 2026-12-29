import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./cli-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cli-helpers.js")>();
  return {
    ...actual,
    shouldInstallAgentfileItems: vi.fn(actual.shouldInstallAgentfileItems),
  };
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
vi.mock("./sync-runner.js", async (original) => {
  const actual = await original<typeof import("./sync-runner.js")>();
  return {
    autoSync: vi.fn(),
    buildSyncModules: vi.fn(() => actual.buildSyncModules({}).map(({ name }) => ({ name, fn: vi.fn() }))),
    runSyncParallel: vi.fn(),
    runSyncWithErrorCollection: vi.fn(),
  };
});
vi.mock("./update.js", () => ({ update: vi.fn() }));
vi.mock("./agentfile.js", async (original) => ({
  ...(await original<typeof import("./agentfile.js")>()),
  applyAgentfile: vi.fn(),
}));
vi.mock("./catalog/install.js", () => ({ install: vi.fn() }));
vi.mock("./init.js", () => ({ init: vi.fn() }));

import { applyAgentfile } from "./agentfile.js";
import { install } from "./catalog/install.js";
import { buildProgram } from "./cli.js";
import { shouldInstallAgentfileItems } from "./cli-helpers.js";
import { applyAgentfileAndInstall } from "./commands/cli-install.js";
import { workspaceAgentfilePath } from "./core/workspaces.js";
import { init } from "./init.js";
import { runSyncParallel } from "./sync-runner.js";
import { update } from "./update.js";

const mockApplyAgentfileAndInstall = vi.mocked(applyAgentfileAndInstall);
const mockRunSyncParallel = vi.mocked(runSyncParallel);
const mockShouldInstallAgentfileItems = vi.mocked(shouldInstallAgentfileItems);

function buildSilentProgram() {
  const program = buildProgram();
  program.configureOutput({
    writeOut: () => {},
    writeErr: () => {},
  });
  return program;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
});
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("a first sync", () => {
  // `init` writes the global Agentfile, so the recommended install must be its job.
  it.each([
    ["installs the recommended set", [], false],
    ["honours --no-recommended", ["--no-recommended"], true],
  ])("%s during initialization", async (_name, flags, skipInstall) => {
    const scratch = mkdtempSync(join(tmpdir(), "first-sync-"));
    vi.stubEnv("HOME", scratch);
    vi.spyOn(process, "cwd").mockReturnValue(scratch);
    try {
      await buildSilentProgram().parseAsync(["node", "test", "sync", ...flags]);
      expect(init).toHaveBeenCalledWith({ skipInstall, skipSync: true });
    } finally {
      vi.unstubAllEnvs();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("selected workspace isolation", () => {
  it.each(["live", "preview", "failure"] as const)("isolates its rendered workspace file during %s", async (mode) => {
    const scratch = mkdtempSync(join(tmpdir(), "selected-workspace-control-"));
    vi.stubEnv("HOME", scratch);
    vi.stubEnv("TMPDIR", scratch);
    try {
      const base = join(scratch, "Agentfile.yaml");
      const workspace = join(scratch, "workspace");
      const first = join(workspace, "first");
      const second = join(workspace, "second");
      const shared = workspaceAgentfilePath();
      for (const directory of [first, second, dirname(shared)]) mkdirSync(directory, { recursive: true });
      writeFileSync(shared, "Synthetic pinned shared output.\n");
      writeFileSync(base, "defaultModel: fixture-base\n");
      writeFileSync(join(first, "Agentfile.yaml"), "commands: [./first-commands]\n");
      writeFileSync(join(second, "Agentfile.yaml"), "commands: [./second-commands]\n");

      const failure = new Error("Synthetic selected runner failure");
      let observedPath: string | undefined;
      let observedMode: number | undefined;
      let observedContent: unknown;
      mockRunSyncParallel.mockImplementationOnce(async (_modules, options) => {
        observedPath = options?.agentfilePath;
        if (observedPath) {
          observedContent = yaml.load(readFileSync(observedPath, "utf8"));
          observedMode = statSync(dirname(observedPath)).mode & 0o777;
        }
        if (mode === "failure") throw failure;
      });
      const args = ["node", "test", "sync", "--only", "commands", "--no-recommended", "--agentfile", base];
      args.push("--workspaces", workspace);
      if (mode === "preview") args.push("--dry-run");
      const result = buildSilentProgram().parseAsync(args);
      if (mode === "failure") await expect(result).rejects.toThrow(failure);
      else await result;

      expect(observedPath).toBeDefined();
      const output = observedPath as string;
      expect(output).not.toBe(shared);
      expect(observedMode).toBe(0o700);
      expect(observedContent).toMatchObject({
        defaultModel: "fixture-base",
        commands: [join(first, "first-commands"), join(second, "second-commands")],
      });
      expect(mockApplyAgentfileAndInstall).toHaveBeenCalledWith(
        output,
        expect.objectContaining({ syncModules: ["commands"] }),
      );
      expect(readFileSync(shared, "utf8")).toBe("Synthetic pinned shared output.\n");
      expect(existsSync(output)).toBe(false);
      expect(existsSync(dirname(output))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("sync --dry-run --agentfile", () => {
  it("previews the explicit Agentfile and runner without installing or mutating state", async () => {
    const program = buildSilentProgram();

    await program.parseAsync(["node", "test", "sync", "--dry-run", "--agentfile", "./Agentfile.yaml"]);

    expect(mockApplyAgentfileAndInstall).toHaveBeenCalledWith("./Agentfile.yaml", {
      installRequestedItems: true,
      dryRun: true,
      authoritative: true,
    });
    expect(mockRunSyncParallel).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        agentfilePath: "./Agentfile.yaml",
        skipGlobalAgentfile: true,
        installAgentfileItems: true,
        dryRun: true,
      }),
    );
  });

  it("keeps --only install gating during an explicit Agentfile dry-run", async () => {
    mockShouldInstallAgentfileItems.mockReturnValueOnce(false);
    const program = buildSilentProgram();

    await program.parseAsync(["node", "test", "sync", "--dry-run", "--only", "mcp", "--agentfile", "./Agentfile.yaml"]);

    expect(mockApplyAgentfileAndInstall).toHaveBeenCalledWith("./Agentfile.yaml", {
      installRequestedItems: false,
      dryRun: true,
      authoritative: true,
      syncModules: ["mcp"],
    });
    expect(mockRunSyncParallel).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        agentfilePath: "./Agentfile.yaml",
        installAgentfileItems: false,
        dryRun: true,
      }),
    );
  });
});

it.each([false, true])("selected Agentfile gate uses the explicit module list, dry run: %s", async (dryRun) => {
  const argv = ["node", "test", "sync", "--only", " Hooks ", "--agentfile", "./Agentfile.yaml"];
  if (dryRun) argv.push("--dry-run");
  await buildSilentProgram().parseAsync(argv);

  expect(mockApplyAgentfileAndInstall).toHaveBeenCalledWith(
    "./Agentfile.yaml",
    expect.objectContaining({ syncModules: ["hooks"], ...(dryRun && { dryRun: true }) }),
  );
  expect(mockRunSyncParallel).toHaveBeenCalledWith(
    [expect.objectContaining({ name: "hooks" })],
    expect.objectContaining({ syncModules: ["hooks"], skipGlobalAgentfile: true }),
  );
});

describe("sync --no-prune --agentfile", () => {
  it("applies the explicit Agentfile additively and tells the runner not to prune", async () => {
    const program = buildSilentProgram();

    await program.parseAsync(["node", "test", "sync", "--no-prune", "--agentfile", "./Agentfile.yaml"]);

    expect(mockApplyAgentfileAndInstall).toHaveBeenCalledWith(
      "./Agentfile.yaml",
      expect.objectContaining({ authoritative: false }),
    );
    expect(mockRunSyncParallel).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ agentfilePath: "./Agentfile.yaml", prune: false }),
    );
  });
});

describe("sync --pull requested owner policy", () => {
  it.each(["hooks", "skills,hooks"])("keeps pre-pull installation inside selected modules: %s", async (only) => {
    vi.mocked(applyAgentfile).mockReturnValue({
      skillsToInstall: ["fixture"],
      recommendedRequested: true,
    } as NonNullable<ReturnType<typeof applyAgentfile>>);
    await buildSilentProgram().parseAsync([
      "node",
      "test",
      "sync",
      "--pull",
      "--only",
      only,
      "--agentfile",
      "./Agentfile.yaml",
    ]);
    expect(install).not.toHaveBeenCalledWith(undefined, { recommended: true });
    expect(install).toHaveBeenCalledTimes(only.includes("skills") ? 1 : 0);
    if (only.includes("skills")) expect(install).toHaveBeenCalledWith("fixture", { skillOnly: true });
  });

  it("retains named and recommended installation without a module selection", async () => {
    vi.mocked(applyAgentfile).mockReturnValue({
      skillsToInstall: ["fixture"],
      recommendedRequested: true,
    } as NonNullable<ReturnType<typeof applyAgentfile>>);
    await buildSilentProgram().parseAsync(["node", "test", "sync", "--pull", "--agentfile", "./Agentfile.yaml"]);
    expect(install).toHaveBeenCalledWith("fixture", { skillOnly: true });
    expect(install).toHaveBeenCalledWith(undefined, { recommended: true });
  });

  it("rejects an unknown plain selection before explicit Agentfile preparation", async () => {
    await expect(
      buildSilentProgram()
        .exitOverride()
        .parseAsync(["node", "test", "sync", "--only", "fixture-invalid", "--agentfile", "./Agentfile.yaml"]),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(mockApplyAgentfileAndInstall).not.toHaveBeenCalled();
    expect(mockRunSyncParallel).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  it("rejects an invalid pull selection before applying or installing the Agentfile", async () => {
    await expect(
      buildSilentProgram()
        .exitOverride()
        .parseAsync(["node", "test", "sync", "--pull", "--only", "unknown", "--agentfile", "./Agentfile.yaml"]),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(applyAgentfile).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("forwards the selected sync modules on the pull route", async () => {
    vi.mocked(applyAgentfile).mockReturnValue(undefined);
    await buildSilentProgram().parseAsync(["node", "test", "sync", "--pull", "--only", "skills,hooks"]);
    expect(update).toHaveBeenCalledWith({
      snapshotHandled: true,
      pruneGlobalAgentfileSkills: false,
      dryRun: false,
      only: "skills,hooks",
    });
  });

  it("forwards requested skills even when additive application and installation have not recorded a selection", async () => {
    vi.mocked(applyAgentfile).mockReturnValue({
      skillsToInstall: ["skill-creator"],
      recommendedRequested: false,
    } as NonNullable<ReturnType<typeof applyAgentfile>>);
    await buildSilentProgram().parseAsync([
      "node",
      "test",
      "sync",
      "--pull",
      "--no-prune",
      "--agentfile",
      "./Agentfile.yaml",
    ]);
    expect(install).toHaveBeenCalledWith("skill-creator", { skillOnly: true });
    expect(update).toHaveBeenCalledWith({
      snapshotHandled: true,
      pruneGlobalAgentfileSkills: false,
      prune: false,
      dryRun: false,
      requestedSkills: ["skill-creator"],
    });
  });
  it.each(["throw", "empty"])("aborts when present Agentfile application fails with %s", async (failure) => {
    const path = join(mkdtempSync(join(homedir(), "present-policy-")), "Agentfile.yaml");
    writeFileSync(path, "skills: [skill-creator]\n");
    if (failure === "throw") {
      vi.mocked(applyAgentfile).mockImplementationOnce(() => {
        throw new Error("SYNTHETIC_APPLY_PRIVATE_FIXTURE");
      });
    } else vi.mocked(applyAgentfile).mockReturnValueOnce(undefined);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      buildSilentProgram().parseAsync(["node", "test", "sync", "--pull", "--agentfile", path]),
    ).rejects.toThrow(/Agentfile.*aborted/);
    expect(update).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(warning.mock.calls.flat().join("\n")).not.toContain("SYNTHETIC_APPLY_PRIVATE_FIXTURE");
  });
});

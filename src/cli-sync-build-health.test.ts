import { CommanderError } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./cli-build-health.js", () => ({ checkCliBuildDrift: vi.fn() }));
vi.mock("./agentfile.js", async (original) => ({
  ...(await original<typeof import("./agentfile.js")>()),
  getConfigServers: vi.fn(() => []),
}));
vi.mock("./core/errors.js", async (original) => ({
  ...(await original<typeof import("./core/errors.js")>()),
  loadSyncErrors: vi.fn(() => undefined),
}));
vi.mock("./repair-log.js", async (original) => ({
  ...(await original<typeof import("./repair-log.js")>()),
  getRepairSummary: vi.fn(() => "synthetic repairs"),
  clearRepairLog: vi.fn(),
  touchLastSeen: vi.fn(),
}));
vi.mock("./auto-upgrade.js", async (original) => ({
  ...(await original<typeof import("./auto-upgrade.js")>()),
  checkForAutoUpgrade: vi.fn(),
}));
vi.mock("./core/events.js", () => ({ recordEvent: vi.fn(), storyForCommand: vi.fn(), takeFinding: vi.fn() }));
vi.mock("./core/telemetry.js", () => ({ sendDaily: vi.fn() }));
vi.mock("./core/workspaces.js", () => ({ prepareWorkspaceAgentfile: vi.fn() }));
vi.mock("./state.js", async (original) => ({
  ...(await original<typeof import("./state.js")>()),
  loadState: vi.fn(() => null),
}));
const publishPayload = vi.hoisted(() => vi.fn());
vi.mock("./plugins/claude-native.js", () => ({
  emitClaudeNative: vi.fn((options?: { prepare?: () => void }) => {
    options?.prepare?.();
    publishPayload();
  }),
}));
vi.mock("./plugins/leak-audit.js", () => ({ writeRedactPatterns: vi.fn() }));
vi.mock("./sync-runner.js", () => ({
  autoSync: vi.fn(),
  buildSyncModules: vi.fn(() => [{ name: "mcp", fn: vi.fn() }]),
  runSyncParallel: vi.fn(),
  runSyncWithErrorCollection: vi.fn(),
}));
vi.mock("./update-skill-policy.js", () => ({
  readUpdateSkillRequests: vi.fn(() => true),
  resolveUpdatePolicyPath: vi.fn(() => undefined),
}));
vi.mock("./update.js", () => ({ update: vi.fn() }));
vi.mock("./ops.js", () => ({ rollbackAgentConfigs: vi.fn(async () => true), snapshotAgentConfigs: vi.fn() }));

import { checkForAutoUpgrade } from "./auto-upgrade.js";
import { buildProgram } from "./cli.js";
import { checkCliBuildDrift } from "./cli-build-health.js";
import { recordEvent } from "./core/events.js";
import { prepareWorkspaceAgentfile } from "./core/workspaces.js";
import { rollbackAgentConfigs, snapshotAgentConfigs } from "./ops.js";
import { emitClaudeNative } from "./plugins/claude-native.js";
import { writeRedactPatterns } from "./plugins/leak-audit.js";
import { clearRepairLog, touchLastSeen } from "./repair-log.js";
import { loadState } from "./state.js";
import { buildSyncModules, runSyncParallel } from "./sync-runner.js";
import { AGENT_DEFINITIONS } from "./types.js";
import { update } from "./update.js";

const health = vi.mocked(checkCliBuildDrift);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadState).mockReturnValue(undefined);
  process.exitCode = undefined;
});

afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("native selection publication gate", () => {
  const moduleNames = ["mcp", "rules", "commands", "agents", "skills", "hooks", "models", "instructions"];
  const cases = [
    { only: "commands", modules: ["commands"], publish: false },
    { only: "agents", modules: ["agents"], publish: false },
    { only: "skills", modules: ["skills"], publish: false },
    { only: "models", modules: ["models"], publish: false },
    { only: "instructions", modules: ["instructions"], publish: false },
    { only: "hooks", modules: ["hooks"], publish: true },
    { only: "mcp", modules: ["mcp"], publish: true },
    { only: "rules", modules: ["rules"], publish: true },
    { only: " Commands , MCP ", modules: ["mcp", "commands"], publish: true },
    { only: "hooks,commands,rules,hooks", modules: ["rules", "commands", "hooks"], publish: true },
    { only: undefined, modules: moduleNames, publish: true },
    { only: "mcp", modules: ["mcp"], publish: false, dryRun: true },
  ];

  it.each(cases)("publishes only for a relevant live mode: $only, $dryRun", async ({
    only,
    modules,
    publish,
    dryRun,
  }) => {
    health.mockReturnValue([]);
    vi.mocked(loadState).mockReturnValue({
      agents: [{ ...AGENT_DEFINITIONS[0], detected: false }],
      catalogVersion: "synthetic",
    });
    const args = ["node", "test", "sync", "--no-recommended"];
    if (only !== undefined) args.push("--only", only);
    if (dryRun) args.push("--dry-run");
    await vi.mocked(buildSyncModules).withImplementation(
      () => moduleNames.map((name) => ({ name, fn: vi.fn() })),
      async () => {
        await buildProgram().parseAsync(args);
      },
    );

    expect(vi.mocked(runSyncParallel).mock.calls[0]?.[0].map(({ name }) => name)).toEqual(modules);
    expect(writeRedactPatterns).toHaveBeenCalledTimes(dryRun ? 0 : 1);
    expect(snapshotAgentConfigs).toHaveBeenCalledTimes(dryRun ? 0 : 1);
    if (!dryRun) {
      expect(prepareWorkspaceAgentfile).toHaveBeenCalledBefore(vi.mocked(snapshotAgentConfigs));
      expect(snapshotAgentConfigs).toHaveBeenCalledBefore(vi.mocked(writeRedactPatterns));
      expect(vi.mocked(runSyncParallel).mock.calls[0]?.[1]?.snapshotHandled).toBe(true);
    }
    expect(emitClaudeNative).toHaveBeenCalledTimes(publish ? 1 : 0);
    if (publish) {
      if (only) {
        expect(emitClaudeNative).toHaveBeenCalledWith({
          modules: modules.filter((name) => name !== "commands"),
          prepare: writeRedactPatterns,
        });
        expect(writeRedactPatterns).toHaveBeenCalledBefore(publishPayload);
      } else {
        expect(emitClaudeNative).toHaveBeenCalledWith({ certifyFullOutput: true, prepare: writeRedactPatterns });
      }
    }
  });
});

it("stops selected deployment if privacy preparation fails", async () => {
  health.mockReturnValue([]);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(writeRedactPatterns).mockImplementationOnce(() => {
    throw new Error("synthetic failure");
  });
  await buildProgram().parseAsync(["node", "test", "sync", "--only", "mcp"]);
  expect(process.exitCode).toBe(1);
  expect(publishPayload).not.toHaveBeenCalled();
  expect(runSyncParallel).not.toHaveBeenCalled();
});

describe("sync preview and rollback options", () => {
  it("lists known modules only for an invalid rollback selection and restores the snapshot either way", async () => {
    health.mockReturnValue([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await buildProgram().parseAsync(["node", "test", "sync", "--rollback", "--only", "mcp"]);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("Valid modules:"));
    await buildProgram().parseAsync(["node", "test", "sync", "--rollback", "--only", "typo"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Valid modules: mcp"));
    expect(rollbackAgentConfigs).toHaveBeenCalledTimes(2);
    expect(snapshotAgentConfigs).not.toHaveBeenCalled();
  });

  const conflicts = [
    { label: "preview first", flags: ["--dry-run", "--rollback"] },
    { label: "rollback first", flags: ["--rollback", "--dry-run"] },
  ];

  it.each(conflicts)("refuses $label before any work", async ({ flags }) => {
    vi.mocked(loadState).mockReturnValue({ agents: [], mcpServers: [], sources: [], catalogVersion: "synthetic" });
    health.mockReturnValue([]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const messages: string[] = [];
    const program = buildProgram();
    const sync = program.commands.find((command) => command.name() === "sync");
    if (!sync) throw new Error("Sync command is not registered");
    sync.exitOverride().configureOutput({ writeErr: (line) => messages.push(line) });
    let exitStatus: number | undefined;
    try {
      await program.parseAsync(["node", "test", "sync", ...flags]);
    } catch (error) {
      if (!(error instanceof CommanderError)) throw error;
      exitStatus = error.exitCode;
    }

    const message = messages.join("");
    expect({
      exitStatus,
      namesBothFlags: message.includes("--dry-run") && message.includes("--rollback"),
      restore: vi.mocked(rollbackAgentConfigs).mock.calls.length,
      prepare: vi.mocked(prepareWorkspaceAgentfile).mock.calls.length,
      sync: vi.mocked(runSyncParallel).mock.calls.length,
      events: vi.mocked(recordEvent).mock.calls.length,
      build: health.mock.calls.length,
      clearRepairLog: vi.mocked(clearRepairLog).mock.calls.length,
      touchLastSeen: vi.mocked(touchLastSeen).mock.calls.length,
    }).toEqual({
      exitStatus: 1,
      namesBothFlags: true,
      restore: 0,
      prepare: 0,
      sync: 0,
      events: 0,
      build: 0,
      clearRepairLog: 0,
      touchLastSeen: 0,
    });
  });
});

describe("sync build health", () => {
  it.each([
    ["normal", ["--only", "mcp", "--no-recommended"], runSyncParallel],
    ["dry-run", ["--dry-run", "--only", "mcp", "--no-recommended"], runSyncParallel],
    ["pull", ["--pull", "--dry-run"], update],
    ["rollback", ["--rollback"], rollbackAgentConfigs],
    ["rollback with an unknown module", ["--rollback", "--only", "typo"], rollbackAgentConfigs],
  ])("warns before %s sync work and still runs it", async (_name, args, operation) => {
    health.mockReturnValue([{ agent: "agentbrew", type: "cli-build", detail: "stale fixture — run `npm run build`" }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await buildProgram().parseAsync(["node", "test", "sync", ...args]);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("stale fixture — run `npm run build`"));
    expect(vi.mocked(operation)).toHaveBeenCalledOnce();
    expect(warn.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(operation).mock.invocationCallOrder[0]);
    if (args.includes("--rollback") === false) {
      expect(warn.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(prepareWorkspaceAgentfile).mock.invocationCallOrder[0],
      );
    }
  });

  it("does not warn for a current build and still syncs", async () => {
    health.mockReturnValue([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await buildProgram().parseAsync(["node", "test", "sync", "--dry-run", "--only", "mcp", "--no-recommended"]);

    expect(warn).not.toHaveBeenCalled();
    expect(runSyncParallel).toHaveBeenCalledOnce();
  });
});

describe("initialized sync root-hook ordering", () => {
  beforeEach(() => {
    vi.mocked(loadState).mockReturnValue({ agents: [], mcpServers: [], sources: [], catalogVersion: "synthetic" });
  });

  it.each([
    ["normal", ["--only", "mcp", "--no-recommended"], runSyncParallel],
    ["dry-run", ["--dry-run", "--only", "mcp", "--no-recommended"], runSyncParallel],
    ["pull", ["--pull", "--dry-run"], update],
    ["rollback", ["--rollback"], rollbackAgentConfigs],
  ])("initialized %s warns before root-hook output and writes", async (_name, args, operation) => {
    health.mockReturnValue([{ agent: "agentbrew", type: "cli-build", detail: "stale synthetic build" }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await buildProgram().parseAsync(["node", "test", "sync", ...args]);

    expect(warn).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalled();
    expect(clearRepairLog).toHaveBeenCalledOnce();
    expect(touchLastSeen).toHaveBeenCalledOnce();
    expect(vi.mocked(operation)).toHaveBeenCalledOnce();
    for (const sideEffect of [log, vi.mocked(clearRepairLog), vi.mocked(touchLastSeen)]) {
      expect(warn.mock.invocationCallOrder[0], "warning came after hook side effects").toBeLessThan(
        sideEffect.mock.invocationCallOrder[0],
      );
    }
  });

  it("keeps an initialized current build quiet and runs sync", async () => {
    health.mockReturnValue([]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await buildProgram().parseAsync(["node", "test", "sync", "--dry-run", "--only", "mcp", "--no-recommended"]);
    expect(warn).not.toHaveBeenCalled();
    expect(touchLastSeen).toHaveBeenCalledOnce();
    expect(runSyncParallel).toHaveBeenCalledOnce();
  });

  it("does not check build health for another command", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const program = buildProgram();
    const action = vi.fn();
    program.command("synthetic-non-sync").action(action);
    await program.parseAsync(["node", "test", "synthetic-non-sync"]);
    expect(action).toHaveBeenCalledOnce();
    expect(health).not.toHaveBeenCalled();
  });

  it.each([
    ["help", ["--help"]],
    ["invalid option", ["--not-a-valid-sync-option"]],
  ])("sync %s skips build health and status hook", async (_name, args) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const program = buildProgram()
      .exitOverride()
      .configureOutput({ writeOut: () => {}, writeErr: () => {} });
    await expect(program.parseAsync(["node", "test", "sync", ...args])).rejects.toThrow();
    expect(touchLastSeen, "sync help ran status hook").not.toHaveBeenCalled();
    expect(clearRepairLog).not.toHaveBeenCalled();
    expect(health).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("a sync event carries the detected agent count and its estimated seconds saved", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    health.mockReturnValue([]);
    vi.mocked(loadState).mockReturnValue({
      agents: [
        { name: "claude-code", detected: true },
        { name: "codex", detected: true },
        { name: "kiro", detected: false },
      ],
    } as never);
    const syncEvent = () =>
      vi
        .mocked(recordEvent)
        .mock.calls.map(([event]) => event)
        .find((event) => event.event === "sync");
    await buildProgram().parseAsync(["node", "test", "sync", "--only", "mcp", "--no-recommended"]);
    expect(syncEvent()).toMatchObject({ ok: true, agents: 2, secondsSaved: 6 });

    // A failed sync saves 0.
    vi.mocked(recordEvent).mockClear();
    vi.mocked(runSyncParallel).mockImplementationOnce(async () => {
      process.exitCode = 1;
    });
    await buildProgram().parseAsync(["node", "test", "sync", "--only", "mcp", "--no-recommended"]);
    expect(syncEvent()).toMatchObject({ ok: false, agents: 2, secondsSaved: 0 });
    process.exitCode = undefined;

    // A rollback deploys nothing: no agents, nothing saved.
    vi.mocked(recordEvent).mockClear();
    await buildProgram().parseAsync(["node", "test", "sync", "--rollback"]);
    expect(syncEvent()).toMatchObject({ agents: 0, secondsSaved: 0 });
  });

  it("a --only sync counts only the agents its module targets", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    health.mockReturnValue([]);
    // augment has no MCP config, so an mcp-only sync does not touch it.
    vi.mocked(loadState).mockReturnValue({
      agents: [
        { name: "claude-code", detected: true },
        { name: "augment", detected: true },
      ],
    } as never);
    const syncEvent = () =>
      vi
        .mocked(recordEvent)
        .mock.calls.map(([event]) => event)
        .find((event) => event.event === "sync");
    await buildProgram().parseAsync(["node", "test", "sync", "--only", "mcp", "--no-recommended"]);
    expect(syncEvent()).toMatchObject({ ok: true, agents: 1, secondsSaved: 3 });
  });

  describe("sync gain fields on the other paths", () => {
    const twoAgents = {
      agents: [
        { name: "claude-code", detected: true },
        { name: "codex", detected: true },
      ],
    } as never;
    const syncEvent = () =>
      vi
        .mocked(recordEvent)
        .mock.calls.map(([event]) => event)
        .find((event) => event.event === "sync");

    beforeEach(() => {
      vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      health.mockReturnValue([]);
      vi.mocked(loadState).mockReturnValue(twoAgents);
    });

    it.each(["workspace", "deploy"])("a failed %s records no agents and nothing saved", async (step) => {
      if (step === "workspace") {
        vi.mocked(prepareWorkspaceAgentfile).mockImplementationOnce(() => {
          throw new Error("boom");
        });
      } else vi.mocked(runSyncParallel).mockRejectedValueOnce(new Error("boom"));
      await expect(
        buildProgram().parseAsync(["node", "test", "sync", "--only", "mcp", "--no-recommended"]),
      ).rejects.toThrow("boom");
      expect(snapshotAgentConfigs).toHaveBeenCalledTimes(step === "workspace" ? 0 : 1);
      expect(syncEvent()).toMatchObject({ ok: false, agents: 0, secondsSaved: 0 });
    });

    it("a pull that deploys records the detected agents", async () => {
      vi.mocked(update).mockResolvedValueOnce("deployed");
      await buildProgram().parseAsync(["node", "test", "sync", "--pull"]);
      expect(update).toHaveBeenCalledTimes(1);
      expect(syncEvent()).toMatchObject({ ok: true, agents: 2, secondsSaved: 6 });
    });

    it("reports a partial pull and its agents without publishing plugins", async () => {
      const missing = vi.spyOn(await import("./sync/missing-skills.js"), "warnMissingSkills");
      const changed = vi.spyOn(await import("./sync/owned-agentfile-rules.js"), "warnChangedAgentfileRules");
      const copies = vi.spyOn(await import("./old-skill-copies.js"), "handleOldCopies").mockResolvedValue(undefined);
      vi.mocked(update).mockImplementationOnce(async () => {
        process.exitCode = 1;
        return "partial" as const;
      });
      await buildProgram().parseAsync(["node", "test", "sync", "--pull"]);
      expect(missing).toHaveBeenCalledOnce();
      expect(changed).toHaveBeenCalledOnce();
      expect(copies).toHaveBeenCalledOnce();
      expect(syncEvent()).toMatchObject({ ok: false, agents: 2, secondsSaved: 0 });
      expect(emitClaudeNative).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it.each([false, true])("an unknown --only preserves the rollback point, pull %s", async (pull) => {
      const flags = pull ? ["--pull"] : [];
      await expect(
        buildProgram()
          .exitOverride()
          .parseAsync(["node", "test", "sync", ...flags, "--only", "typo"]),
      ).rejects.toMatchObject({ exitCode: 1 });
      expect(snapshotAgentConfigs).not.toHaveBeenCalled();
      expect(health).not.toHaveBeenCalled();
      expect(touchLastSeen).not.toHaveBeenCalled();
      expect(prepareWorkspaceAgentfile).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(recordEvent).not.toHaveBeenCalled();
    });

    it("checks the deployment modules before saving a rollback point", async () => {
      // Allow the selection at preAction but omit it from the actual deployment.
      vi.mocked(buildSyncModules)
        .mockReturnValueOnce([{ name: "mcp", fn: vi.fn() }])
        .mockReturnValueOnce([]);
      await buildProgram().parseAsync(["node", "test", "sync", "--only", "mcp"]);
      expect(snapshotAgentConfigs).not.toHaveBeenCalled();
      expect(prepareWorkspaceAgentfile).not.toHaveBeenCalled();
      expect(runSyncParallel).not.toHaveBeenCalled();
    });
  });

  it("sync command timing excludes status hook", async () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(checkForAutoUpgrade).mockImplementationOnce(() => {
      clock += 1000;
    });
    vi.mocked(runSyncParallel).mockImplementationOnce(async () => {
      clock += 20;
    });
    health.mockReturnValue([]);
    await buildProgram().parseAsync(["node", "test", "sync", "--dry-run", "--only", "mcp", "--no-recommended"]);
    const commandEvents = vi
      .mocked(recordEvent)
      .mock.calls.map(([event]) => event)
      .filter((event) => event.event === "command");
    expect(commandEvents).toHaveLength(1);
    expect(commandEvents[0].ms, "sync command timing included status hook").toBe(20);
    // Every command records its name, also one that serves no user story.
    expect(commandEvents[0]).toMatchObject({ command: "sync", ok: true });
    expect(commandEvents[0].story).toBeUndefined();
  });
});

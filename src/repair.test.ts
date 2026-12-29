import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core/errors.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./core/errors.js")>()),
  loadSyncErrors: vi.fn(),
  saveSyncErrors: vi.fn(),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => false),
  readdirSync: vi.fn(() => []),
  lstatSync: vi.fn(),
  readlinkSync: vi.fn(),
  readFileSync: vi.fn(() => ""),
}));

vi.mock("./work-machine-pickup.js", () => ({
  maybeWorkMachinePickup: vi.fn(),
}));

vi.mock("./state.js", () => {
  const loadState = vi.fn();
  return { loadState, requireState: loadState };
});

vi.mock("./mcp/heal-cycle.js", () => ({ runMcpHealCycle: vi.fn() }));

vi.mock("./sync/mcp-sync.js", () => ({
  syncMcpServers: vi.fn(),
}));

vi.mock("./sync/rules-sync.js", () => ({
  dedupeSharedRulesFile: vi.fn(),
  syncRules: vi.fn(),
}));

vi.mock("./sync/command-sync.js", () => ({
  syncCommands: vi.fn(),
}));

vi.mock("./sync/agents-sync.js", () => ({
  syncAgentDefs: vi.fn(),
}));

vi.mock("./sync/skills-sync.js", () => ({
  syncSkills: vi.fn(),
  getSkillSources: vi.fn(() => []),
  cleanBrokenSymlinksGlobally: vi.fn(() => 0),
}));

vi.mock("./sync/hooks-sync.js", () => ({
  syncHooks: vi.fn(),
}));

vi.mock("./sync/model-sync.js", () => ({
  syncModels: vi.fn(),
}));

vi.mock("./sync/launchagent.js", () => ({
  installLaunchAgent: vi.fn(),
  repairAgentbrewLaunchAgentPaths: vi.fn(async () => ({ repaired: 0, failed: [] })),
}));

vi.mock("./sync/instructions-sync.js", () => ({
  syncInstructions: vi.fn(),
  loadInstructions: vi.fn(() => undefined),
  isInstructionsUpToDate: (deployed: string, instructionsContent: string) =>
    deployed === instructionsContent || deployed.startsWith(instructionsContent.trimEnd()),
}));

vi.mock("./sync/auto-sync.js", () => ({
  getLogDir: vi.fn(() => "/tmp/agentbrew-logs"),
  trimLogIfNeeded: vi.fn(),
}));

vi.mock("./mcp/mcp-setup.js", () => ({
  validateMcpEnvVars: vi.fn(() => []),
}));

vi.mock("./skills/validate.js", () => ({
  validateAllSkills: vi.fn(() => ({ total: 0, valid: 0, withErrors: 0, withWarnings: 0, results: [] })),
}));

vi.mock("./cli-build-health.js", () => ({
  checkCliBuildDrift: vi.fn(() => []),
}));

vi.mock("./drift-checks/launchagent-path.js", () => ({
  checkLaunchAgentPathDrift: vi.fn(() => []),
}));

vi.mock("./drift.js", () => ({
  checkMcpDrift: vi.fn(() => []),
  checkBarePlaceholdersDrift: vi.fn(() => []),
  checkRulesDrift: vi.fn(() => []),
  checkSkillsDrift: vi.fn(() => []),
  checkBrokenSymlinks: vi.fn(() => []),
  checkCommandsDrift: vi.fn(() => []),
  checkInstructionsDrift: vi.fn(() => []),
  checkMcpPermissionDrift: vi.fn(() => []),
  checkHooksDrift: vi.fn(() => []),
  checkAgentDefsDrift: vi.fn(() => []),
  checkModelsDrift: vi.fn(() => []),
  checkSkillsValidity: vi.fn(() => []),
  checkMcpEnvVarsDrift: vi.fn(() => []),
  collectDrift: vi.fn(),
  formatDriftSummary: vi.fn(() => "(summary)"),
}));

vi.mock("./ops.js", () => ({
  snapshotAgentConfigs: vi.fn(),
}));

vi.mock("./repair-log.js", () => ({
  saveRepairLog: vi.fn(),
}));

vi.mock("./core/events.js", () => ({
  recordEvent: vi.fn(),
  storyForModule: vi.fn(() => "US08"),
}));

import { checkCliBuildDrift } from "./cli-build-health.js";
import { saveSyncErrors } from "./core/errors.js";
import { recordEvent } from "./core/events.js";
import {
  checkAgentDefsDrift,
  checkBrokenSymlinks,
  checkCommandsDrift,
  checkHooksDrift,
  checkInstructionsDrift,
  checkMcpDrift,
  checkMcpPermissionDrift,
  checkModelsDrift,
  checkRulesDrift,
  checkSkillsDrift,
  collectDrift,
} from "./drift.js";
import { checkLaunchAgentPathDrift } from "./drift-checks/launchagent-path.js";
import { runMcpHealCycle } from "./mcp/heal-cycle.js";
import { snapshotAgentConfigs } from "./ops.js";
import { fix } from "./repair.js";
import { saveRepairLog } from "./repair-log.js";
import { loadState } from "./state.js";
import { syncAgentDefs } from "./sync/agents-sync.js";
import { getLogDir, trimLogIfNeeded } from "./sync/auto-sync.js";
import { syncCommands } from "./sync/command-sync.js";
import { syncHooks } from "./sync/hooks-sync.js";
import { syncInstructions } from "./sync/instructions-sync.js";
import { installLaunchAgent, repairAgentbrewLaunchAgentPaths } from "./sync/launchagent.js";
import { syncMcpServers } from "./sync/mcp-sync.js";
import { syncModels } from "./sync/model-sync.js";
import { dedupeSharedRulesFile, syncRules } from "./sync/rules-sync.js";
import { syncSkills } from "./sync/skills-sync.js";
import { maybeWorkMachinePickup } from "./work-machine-pickup.js";

const mockLoadState = vi.mocked(loadState);
const mockTrimLogIfNeeded = vi.mocked(trimLogIfNeeded);
const mockGetLogDir = vi.mocked(getLogDir);
const mockSyncMcpServers = vi.mocked(syncMcpServers);
const mockSyncInstructions = vi.mocked(syncInstructions);
const mockSyncRules = vi.mocked(syncRules);
const mockDedupeSharedRulesFile = vi.mocked(dedupeSharedRulesFile);
const mockSyncCommands = vi.mocked(syncCommands);
const mockSyncSkills = vi.mocked(syncSkills);
const mockSyncAgentDefs = vi.mocked(syncAgentDefs);
const mockSyncHooks = vi.mocked(syncHooks);
const mockCheckMcpDrift = vi.mocked(checkMcpDrift);
const mockCheckRulesDrift = vi.mocked(checkRulesDrift);
const mockCheckSkillsDrift = vi.mocked(checkSkillsDrift);
const mockCheckBrokenSymlinks = vi.mocked(checkBrokenSymlinks);
const mockCheckCommandsDrift = vi.mocked(checkCommandsDrift);
const mockCheckInstructionsDrift = vi.mocked(checkInstructionsDrift);
const mockCheckMcpPermissionDrift = vi.mocked(checkMcpPermissionDrift);
const mockCheckHooksDrift = vi.mocked(checkHooksDrift);
const mockCheckAgentDefsDrift = vi.mocked(checkAgentDefsDrift);
const mockCheckModelsDrift = vi.mocked(checkModelsDrift);
const mockSyncModels = vi.mocked(syncModels);
const mockCollectDrift = vi.mocked(collectDrift);
const mockSaveRepairLog = vi.mocked(saveRepairLog);
const mockSnapshotAgentConfigs = vi.mocked(snapshotAgentConfigs);

function makeState(overrides: Record<string, unknown> = {}) {
  return {
    agents: [],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
    ...overrides,
  };
}

const originalExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = originalExitCode;
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mockGetLogDir.mockReturnValue("/tmp/agentbrew-logs");
  mockDedupeSharedRulesFile.mockReturnValue({ content: "# Rules\n", removedCount: 0, removed: [] });
  // The repair reads one list. Compose it from the single checks, so a test can set any one of them.
  mockCollectDrift.mockImplementation((options) => [
    ...checkMcpDrift(),
    ...checkMcpPermissionDrift(),
    ...checkRulesDrift(),
    ...checkSkillsDrift(),
    ...checkBrokenSymlinks(),
    ...checkCommandsDrift(),
    ...checkInstructionsDrift(),
    ...checkHooksDrift(),
    ...checkLaunchAgentPathDrift(options?.unknownJobs),
    ...checkAgentDefsDrift(),
    ...checkModelsDrift(),
  ]);
});

describe("fix", () => {
  it("#3202 reports a persistent source error once after repair", async () => {
    const detail = "Cannot read fixture/review.md. Restore read access and retry.";
    const item = { agent: "agentbrew", type: "commands", detail, sourceRead: true } as const;
    mockLoadState.mockReturnValue(makeState());
    mockCollectDrift.mockReturnValueOnce([item]).mockReturnValueOnce([item]);
    mockSyncCommands.mockRejectedValueOnce(new Error(detail));
    await fix();
    expect(
      vi
        .mocked(console.error)
        .mock.calls.flat()
        .filter((line) => String(line).includes(detail)),
    ).toHaveLength(1);
    expect(process.exitCode).toBe(1);
  });

  it("runs the work-machine pickup with the saved settings (issue 2682)", async () => {
    const state = makeState();
    mockLoadState.mockReturnValue(state as never);
    await fix();
    expect(maybeWorkMachinePickup).toHaveBeenCalledWith(state);
  });

  it("leaves a kept command out of the repair log and reports the merge", async () => {
    const kept = {
      agent: "agentbrew",
      type: "commands-merge",
      detail: "kept commands/example.md needs a merge",
    } as const;
    mockLoadState.mockReturnValue(makeState());
    mockCollectDrift.mockReturnValueOnce([kept]);
    mockCheckCommandsDrift.mockReturnValueOnce([kept]);

    await fix();

    expect(mockSaveRepairLog).toHaveBeenCalledWith([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(kept.detail));
    const output = vi.mocked(console.log).mock.calls.flat().join(" ");
    expect(output).not.toMatch(/Fixed |All drift resolved|sync --only commands/);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    "mcp-stale",
    "claude-plugin",
  ] as const)("does not say all drift is resolved while a %s finding stays (#3112)", async (type) => {
    const left = { agent: "kiro", type, detail: `fixture ${type} finding` };
    mockLoadState.mockReturnValue(makeState() as never);
    mockCollectDrift.mockReturnValueOnce([]).mockReturnValueOnce([left]);

    await fix();

    expect(vi.mocked(console.log).mock.calls.join("\n")).not.toContain("All drift resolved");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(left.detail));
    expect(mockSaveRepairLog).toHaveBeenCalledWith([]);
  });

  it("does not say all drift is resolved while the CLI build is stale (#3112)", async () => {
    const stale = { agent: "agentbrew", type: "cli-build", detail: "fixture build is stale" } as const;
    mockLoadState.mockReturnValue(makeState() as never);
    vi.mocked(checkCliBuildDrift).mockReturnValueOnce([stale]);

    await fix();

    expect(vi.mocked(console.log).mock.calls.join("\n")).not.toContain("All drift resolved");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(stale.detail));
  });

  it("saves the error of a heal pass that throws (#3112)", async () => {
    mockLoadState.mockReturnValue(makeState() as never);
    vi.mocked(runMcpHealCycle).mockRejectedValueOnce(new Error("fixture heal failed"));
    process.exitCode = undefined;

    await fix();

    const [collector] = vi.mocked(saveSyncErrors).mock.calls[0] ?? [];
    expect(collector?.errors.map((error) => (error as { module?: string }).module)).toEqual(["mcp-heal"]);
    expect(process.exitCode).toBe(1);
  });

  it("saves the error of a LaunchAgent repair that throws (#3112)", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      mockLoadState.mockReturnValue(makeState() as never);
      vi.mocked(checkLaunchAgentPathDrift).mockReturnValueOnce([
        { agent: "agentbrew", type: "launchagent", detail: "fixture job uses an old Node" },
      ]);
      // The first call is the check before the repair; the next one decides whether to repair.
      mockCollectDrift.mockReturnValueOnce([]).mockReturnValueOnce([]);
      vi.mocked(repairAgentbrewLaunchAgentPaths).mockRejectedValueOnce(new Error("fixture plist is read-only"));

      await fix();

      const [collector] = vi.mocked(saveSyncErrors).mock.calls[0] ?? [];
      expect(collector?.errors.map((error) => (error as { module?: string }).module)).toEqual(["launchagent"]);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    }
  });

  it("fails the scheduler exit when a repairable native command remains", async () => {
    const previousExit = process.exitCode;
    try {
      process.exitCode = undefined;
      mockLoadState.mockReturnValue(makeState() as never);
      const kept = { agent: "codex", type: "commands", detail: "native command reference missing" } as const;
      // Once for the check before the repair, once for the check after it.
      mockCheckCommandsDrift.mockReturnValueOnce([kept]).mockReturnValueOnce([kept]);
      await fix();
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExit;
    }
  });

  it("reports each blocked skill destination after running later repairs (#2419)", async () => {
    mockLoadState.mockReturnValue(makeState() as never);
    const failedDestinations = ["/fixture/a/skills/debug", "/fixture/b/skills"];
    mockSyncSkills.mockResolvedValueOnce({
      agentCount: 3,
      skillCount: 1,
      failed: failedDestinations.length,
      failedDestinations,
      bySource: {},
      vendorNeutral: false,
      skipped: {},
      replacedCopies: [],
    });
    await fix();
    expect(mockSyncAgentDefs).toHaveBeenCalledOnce();
    expect(mockSyncHooks).toHaveBeenCalledOnce();
    expect(mockSyncModels).toHaveBeenCalledOnce();
    expect(runMcpHealCycle).toHaveBeenCalledOnce();
    for (const dest of failedDestinations) {
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(dest));
    }
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("agentbrew status --fix"));
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("All drift resolved"));
    expect(vi.mocked(saveSyncErrors).mock.calls[0]?.[0].count).toBe(2);
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "repair", ok: false }));
    expect(process.exitCode).toBe(1);
  });

  it("goes on after a rules failure, records it and ends with a failure (#1910)", async () => {
    const previousExit = process.exitCode;
    try {
      process.exitCode = undefined;
      mockLoadState.mockReturnValue(makeState() as never);
      mockSyncRules.mockRejectedValueOnce(new Error("cannot read the rules file /x (EACCES)"));
      await fix();
      expect(vi.mocked(syncSkills)).toHaveBeenCalled();
      expect(vi.mocked(syncHooks)).toHaveBeenCalled();
      expect(vi.mocked(syncModels)).toHaveBeenCalled();
      const [collector, selected] = vi.mocked(saveSyncErrors).mock.calls[0] ?? [];
      expect(collector?.errors.map((error) => error.message)).toEqual([
        "[rules] cannot read the rules file /x (EACCES)",
      ]);
      expect(selected).toEqual(expect.arrayContaining(["rules", "skills"]));
      expect(vi.mocked(recordEvent)).toHaveBeenCalledWith(expect.objectContaining({ event: "repair", ok: false }));
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExit;
    }
  });

  it("runs every other step when one step cannot read its file (#3112)", async () => {
    mockLoadState.mockReturnValue(makeState() as never);
    mockSyncMcpServers.mockRejectedValueOnce(new Error("cannot parse /fixture/mcp.json"));
    mockSyncModels.mockRejectedValueOnce(new Error("cannot parse /fixture/settings.json"));

    await fix();

    for (const later of [mockSyncRules, syncSkills, mockSyncAgentDefs, mockSyncHooks, runMcpHealCycle]) {
      expect(later).toHaveBeenCalledOnce();
    }
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("/fixture/mcp.json"));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("/fixture/settings.json"));
    const [collector, selected] = vi.mocked(saveSyncErrors).mock.calls[0] ?? [];
    expect(collector?.errors.map((error) => (error as { module?: string }).module)).toEqual(["mcp", "models"]);
    expect(selected).toEqual(expect.arrayContaining(["mcp", "rules", "skills", "models"]));
    expect(recordEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "repair", ok: false }));
    expect(process.exitCode).toBe(1);
  });

  it("does not call drift fixed when the pass leaves it (#3112)", async () => {
    const pin = { agent: "kiro", type: "mcp-catalog-pin", detail: "fixture pin is old" } as const;
    mockLoadState.mockReturnValue(makeState() as never);
    mockCollectDrift.mockReturnValueOnce([pin]).mockReturnValueOnce([pin]);

    await fix();

    expect(mockSaveRepairLog).toHaveBeenCalledWith([]);
    expect(process.exitCode).toBe(1);
  });

  it("records one content-free repair event with the drift counts", async () => {
    mockLoadState.mockReturnValue(makeState() as never);
    mockCollectDrift.mockReturnValueOnce([
      { agent: "kiro", type: "mcp", detail: "missing server: a" },
      { agent: "kiro", type: "rules", detail: "no managed section" },
    ]);
    mockCheckMcpDrift.mockReturnValueOnce([{ agent: "kiro", type: "mcp", detail: "missing server: a" }]);
    await fix();
    expect(vi.mocked(recordEvent)).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "repair",
        story: "US06",
        ok: false,
        driftBefore: 2,
        repaired: 1,
        remaining: 1,
        types: ["mcp"],
        // Drift is left, but the one fixed item was real work: 1 x 5 s.
        secondsSaved: 5,
      }),
    );
  });

  it("a repair that clears 2 drift items records 10 estimated seconds saved", async () => {
    mockLoadState.mockReturnValue(makeState() as never);
    mockCollectDrift.mockReturnValueOnce([
      { agent: "kiro", type: "mcp", detail: "missing server: a" },
      { agent: "kiro", type: "rules", detail: "no managed section" },
    ]);
    await fix();
    expect(vi.mocked(recordEvent)).toHaveBeenCalledWith(
      expect.objectContaining({ event: "repair", ok: true, repaired: 2, remaining: 0, secondsSaved: 10 }),
    );
  });

  describe("LaunchAgent drift with autoRepair off", () => {
    const originalPlatform = process.platform;
    afterEach(() => {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    });

    it("repairs the other agentbrew jobs but never installs or loads the check job", async () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockLoadState.mockReturnValue({ ...makeState(), autoRepair: "off" } as never);
      vi.mocked(checkLaunchAgentPathDrift).mockReturnValue([
        { agent: "agentbrew", type: "launchagent", detail: "com.agentbrew.memory-maintain uses an old Node" },
      ]);
      await fix();
      expect(vi.mocked(installLaunchAgent)).not.toHaveBeenCalled();
      expect(vi.mocked(repairAgentbrewLaunchAgentPaths)).toHaveBeenCalled();
      vi.mocked(checkLaunchAgentPathDrift).mockReturnValue([]);
    });

    it("still reinstalls the check job when autoRepair is on", async () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockLoadState.mockReturnValue(makeState() as never);
      vi.mocked(checkLaunchAgentPathDrift).mockReturnValue([
        { agent: "agentbrew", type: "launchagent", detail: "com.agentbrew.check uses an old Node" },
      ]);
      await fix();
      expect(vi.mocked(installLaunchAgent)).toHaveBeenCalled();
      vi.mocked(checkLaunchAgentPathDrift).mockReturnValue([]);
    });
  });

  // The rewritten plist clears the drift check, so only the repair knows the job is unloaded (#3076).
  describe("a LaunchAgent that did not load", () => {
    const originalPlatform = process.platform;
    afterEach(() => {
      Object.defineProperty(process, "platform", { value: originalPlatform });
    });

    it("names the job and its load command, does not count it as fixed, and exits 1", async () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockLoadState.mockReturnValue(makeState() as never);
      const plist = "/home/user/Library/LaunchAgents/com.agentbrew.competitor-watch.plist";
      const item = { agent: "launchagent", type: "launchagent", detail: `${plist}: PATH missing node` } as const;
      mockCollectDrift.mockReturnValueOnce([item]);
      vi.mocked(checkLaunchAgentPathDrift).mockReturnValueOnce([item]);
      const failed = [{ plist, reason: `did not load. Run: launchctl load "${plist}"` }];
      vi.mocked(repairAgentbrewLaunchAgentPaths).mockResolvedValueOnce({ repaired: 0, failed });
      process.exitCode = undefined;

      await fix();

      const errors = vi.mocked(console.error).mock.calls.join("\n");
      expect(errors).toContain(`launchctl load "${plist}"`);
      expect(vi.mocked(console.log).mock.calls.join("\n")).not.toContain("Fixed 1");
      expect(process.exitCode).toBe(1);
    });

    // installLaunchAgent only warns, so the drift check after it must say the job is unloaded (#3081).
    it("does not count the auto-repair job as fixed while it stays unloaded, and exits 1", async () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockLoadState.mockReturnValue(makeState() as never);
      const plist = "/home/user/Library/LaunchAgents/com.agentbrew.check.plist";
      const stale = { agent: "launchagent", type: "launchagent", detail: `${plist}: PATH missing node` } as const;
      const unloadedJob = {
        agent: "launchagent",
        type: "launchagent",
        detail: `${plist}: the job is not loaded — run agentbrew fix`,
      } as const;
      mockCollectDrift.mockReturnValueOnce([stale]);
      vi.mocked(checkLaunchAgentPathDrift).mockReturnValueOnce([stale]).mockReturnValueOnce([unloadedJob]);
      process.exitCode = undefined;

      await fix();

      expect(vi.mocked(console.log).mock.calls.join("\n")).not.toContain("Fixed 1");
      expect(vi.mocked(console.error).mock.calls.join("\n")).toContain("the job is not loaded");
      expect(process.exitCode).toBe(1);
    });

    it("does not claim success when launchd cannot say after the repair (#3081)", async () => {
      Object.defineProperty(process, "platform", { value: "darwin" });
      mockLoadState.mockReturnValue(makeState() as never);
      const plist = "/home/user/Library/LaunchAgents/com.agentbrew.check.plist";
      const unloadedJob = {
        agent: "launchagent",
        type: "launchagent",
        detail: `${plist}: the job is not loaded — run agentbrew fix`,
      } as const;
      mockCollectDrift.mockReturnValueOnce([unloadedJob]);
      vi.mocked(checkLaunchAgentPathDrift)
        .mockReturnValueOnce([unloadedJob])
        .mockImplementationOnce((unknown) => {
          unknown?.push(plist);
          return [];
        });
      process.exitCode = undefined;

      await fix();

      const output = vi.mocked(console.log).mock.calls.join("\n");
      expect(output).not.toMatch(/Fixed 1|All drift resolved/);
      expect(output).toContain(`${plist}: launchd gave no answer`);
      expect(mockSaveRepairLog).toHaveBeenCalledWith([]);
      expect(process.exitCode).toBe(1);
    });
  });

  it("returns early when state is missing", async () => {
    mockLoadState.mockReturnValue(undefined);

    await fix();

    expect(mockSyncMcpServers).not.toHaveBeenCalled();
    expect(mockSyncInstructions).not.toHaveBeenCalled();
    expect(mockSyncRules).not.toHaveBeenCalled();
  });

  it("trims all three log files before syncing", async () => {
    mockLoadState.mockReturnValue(makeState());

    const syncCallTimes: number[] = [];
    mockSyncMcpServers.mockImplementation(async () => {
      syncCallTimes.push(mockTrimLogIfNeeded.mock.calls.length);
    });

    await fix();

    expect(mockTrimLogIfNeeded).toHaveBeenCalledTimes(3);
    expect(mockTrimLogIfNeeded).toHaveBeenCalledWith("/tmp/agentbrew-logs/cron.log");
    expect(mockTrimLogIfNeeded).toHaveBeenCalledWith("/tmp/agentbrew-logs/launchagent.log");
    expect(mockTrimLogIfNeeded).toHaveBeenCalledWith("/tmp/agentbrew-logs/launchagent.err");
    // All three trims happen before any sync call
    expect(syncCallTimes[0]).toBe(3);
  });

  it("calls syncRules before syncInstructions, as sync does (#1426)", async () => {
    mockLoadState.mockReturnValue(makeState());

    const callOrder: string[] = [];
    mockSyncInstructions.mockImplementation(async () => {
      callOrder.push("syncInstructions");
      return { agentsUpdated: 0, contextFilesGenerated: 0 };
    });
    mockSyncRules.mockImplementation(async () => {
      callOrder.push("syncRules");
    });

    await fix();

    const instructionsIndex = callOrder.indexOf("syncInstructions");
    const rulesIndex = callOrder.indexOf("syncRules");
    expect(instructionsIndex).toBeGreaterThanOrEqual(0);
    expect(rulesIndex).toBeGreaterThanOrEqual(0);
    expect(rulesIndex).toBeLessThan(instructionsIndex);
  });

  it("leaves the shared-rules dedupe to syncRules (one pass per fix)", async () => {
    mockLoadState.mockReturnValue(makeState());

    await fix();

    // syncRules dedupes shared-rules.md itself (maybeDedupeSharedRules), so a
    // direct call from fix() would read the file twice.
    expect(mockDedupeSharedRulesFile).not.toHaveBeenCalled();
    expect(mockSyncRules).toHaveBeenCalledTimes(1);
  });

  it("calls every sync function once (mcp, instructions, rules, commands, skills, agents, hooks)", async () => {
    mockLoadState.mockReturnValue(makeState());

    await fix();

    expect(mockSyncMcpServers).toHaveBeenCalledOnce();
    expect(mockSyncInstructions).toHaveBeenCalledOnce();
    expect(mockSyncRules).toHaveBeenCalledOnce();
    expect(mockSyncCommands).toHaveBeenCalledOnce();
    expect(mockSyncSkills).toHaveBeenCalledOnce();
    expect(mockSyncAgentDefs).toHaveBeenCalledOnce();
    // syncHooks must run during fix() — without it, hooks drift items would be
    // present in driftBefore but never cleared, falsely classified as "fixed"
    // by the diff. Same root-cause class as the original mcp-permissions bug.
    expect(mockSyncHooks).toHaveBeenCalledOnce();
    expect(mockSyncModels).toHaveBeenCalledOnce();
  });

  it("logs model drift as repaired when syncModels clears it", async () => {
    mockLoadState.mockReturnValue(makeState());
    const modelDrift = {
      agent: "claude-code",
      type: "models" as const,
      detail: "expected model claude-5-fable-max (model other → claude-5-fable-max)",
    };
    mockCollectDrift.mockReturnValueOnce([modelDrift]);
    mockCheckModelsDrift.mockReturnValueOnce([]);

    await fix();

    expect(mockSaveRepairLog).toHaveBeenCalledWith([
      { type: "models", agent: "claude-code", detail: modelDrift.detail },
    ]);
  });

  it("keeps model drift as remaining when syncModels cannot clear it", async () => {
    mockLoadState.mockReturnValue(makeState());
    const modelDrift = { agent: "codex", type: "models" as const, detail: "expected model gpt-x (model a → gpt-x)" };
    mockCollectDrift.mockReturnValueOnce([modelDrift]);
    mockCheckModelsDrift.mockReturnValueOnce([modelDrift]);

    await fix();

    expect(mockSaveRepairLog).toHaveBeenCalledWith([]);
    const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logOutput).toContain("agentbrew sync --only models");
  });

  it("reports all drift resolved when re-check finds zero issues", async () => {
    mockLoadState.mockReturnValue(makeState());

    await fix();

    const logOutput = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(logOutput).toContain("All drift resolved");
  });

  it("reports remaining issue count when re-check still finds drift", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockCheckMcpDrift.mockReturnValue([{ agent: "amp", type: "mcp", detail: "missing server: foo" }]);
    mockCheckRulesDrift.mockReturnValue([{ agent: "claude-code", type: "rules", detail: "missing managed section" }]);

    await fix();

    const logOutput = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(logOutput).toContain("2 issue(s) remain after fix");
  });

  it("lists each remaining drift item in output", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockCheckSkillsDrift.mockReturnValue([{ agent: "amp", type: "skills", detail: "missing skill: my-skill" }]);

    await fix();

    const logOutput = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(logOutput).toContain("amp");
    expect(logOutput).toContain("skills");
    expect(logOutput).toContain("missing skill: my-skill");
  });

  it("aggregates drift from all registered drift check functions for the remaining count", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockCheckMcpDrift.mockReturnValue([{ agent: "a", type: "mcp", detail: "x" }]);
    mockCheckRulesDrift.mockReturnValue([{ agent: "b", type: "rules", detail: "x" }]);
    mockCheckSkillsDrift.mockReturnValue([{ agent: "c", type: "skills", detail: "x" }]);
    mockCheckBrokenSymlinks.mockReturnValue([{ agent: "d", type: "skills", detail: "x" }]);
    mockCheckCommandsDrift.mockReturnValue([{ agent: "e", type: "commands", detail: "x" }]);
    mockCheckInstructionsDrift.mockReturnValue([{ agent: "f", type: "instructions", detail: "x" }]);

    await fix();

    const logOutput = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(logOutput).toContain("6 issue(s) remain after fix");
  });

  it("logs repaired drift when some issues are fixed", async () => {
    mockLoadState.mockReturnValue(makeState());
    // Before: 2 issues. After: 1 remains. So 1 was repaired.
    mockCollectDrift.mockReturnValueOnce([
      { agent: "amp", type: "mcp", detail: "missing server: foo" },
      { agent: "claude-code", type: "rules", detail: "stale section" },
    ]);
    mockCheckRulesDrift.mockReturnValue([{ agent: "claude-code", type: "rules", detail: "stale section" }]);

    await fix();

    expect(mockSaveRepairLog).toHaveBeenCalledWith([{ type: "mcp", agent: "amp", detail: "missing server: foo" }]);
    const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logOutput).toContain("Fixed 1 issue(s)");
  });

  it("does NOT claim to have fixed user-added skills, commands, or MCP servers", async () => {
    // Regression guard for user-additions-not-drift: fix() must never credit
    // itself for removing user-created items. These live in their own section
    // and survive every repair loop. See the User additions display path in
    // health.ts and AUTO_FIXABLE_TYPES in repair.ts.
    mockLoadState.mockReturnValue(makeState());
    mockCollectDrift.mockReturnValueOnce([
      { agent: "claude-code", type: "skills-user-added", detail: "user-created skill: my-custom" },
      { agent: "amp", type: "commands-user-added", detail: "user-created command: my-cmd.md" },
      { agent: "warp", type: "mcp-user-added", detail: "user-added server: my-proxy" },
      { agent: "amp", type: "skill-validity", detail: "bad frontmatter" },
      { agent: "organization-overlay", type: "organization-overlay", detail: "signals mismatch" },
    ]);
    // No auto-fixable drift — nothing for fix() to legitimately address.

    await fix();

    // The repair log should be empty because no auto-fixable drift existed.
    expect(mockSaveRepairLog).toHaveBeenCalledWith([]);

    const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    // No "Fixed N issue(s)" claim because nothing was actually fixed
    expect(logOutput).not.toContain("Fixed 5 issue(s)");
    expect(logOutput).not.toContain("skills-user-added");
    expect(logOutput).not.toContain("commands-user-added");
    expect(logOutput).not.toContain("mcp-user-added");
    expect(logOutput).not.toContain("skill-validity");
    expect(logOutput).not.toContain("organization-overlay");
  });

  it("only auto-fixable drift types count toward the Fixed N issue(s) line", async () => {
    mockLoadState.mockReturnValue(makeState());
    // Before: 1 real drift + 2 user-added items = 3 total collected
    mockCollectDrift.mockReturnValueOnce([
      { agent: "amp", type: "mcp", detail: "missing server: foo" },
      { agent: "claude-code", type: "skills-user-added", detail: "user-created skill: my-skill" },
      { agent: "amp", type: "commands-user-added", detail: "user-created command: my.md" },
    ]);
    // After: nothing remains. But the only thing fix() actually fixed was the mcp drift.

    await fix();

    // Only the mcp drift should show up in the repair log — not the user-added items.
    expect(mockSaveRepairLog).toHaveBeenCalledWith([{ type: "mcp", agent: "amp", detail: "missing server: foo" }]);
    const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logOutput).toContain("Fixed 1 issue(s)");
    expect(logOutput).not.toContain("Fixed 3 issue(s)");
  });

  it("stops repair before any step if the snapshot fails", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockSnapshotAgentConfigs.mockImplementationOnce(() => {
      throw new Error("disk full");
    });

    await expect(fix()).rejects.toThrow(/Repair stopped.*disk full.*retry/);

    expect(mockSnapshotAgentConfigs).toHaveBeenCalledOnce();
    expect(mockSyncMcpServers).not.toHaveBeenCalled();
  });

  // Regression suite for sync-idempotent-and-complete issue 4: every drift type
  // in `AUTO_FIXABLE_TYPES` must round-trip through the post-fix re-check.
  // If a check function isn't called in `repair.ts` after sync, persistent
  // items leak from `driftBefore` into `repairedDrift` (instead of
  // `remainingItems`) and `agentbrew status --fix` reports "Fixed N issue(s)"
  // forever. This is the root-cause class — pin every type here so a future
  // type addition that forgets to wire the re-check trips the test.
  const persistentDriftCases = [
    {
      name: "mcp-permissions",
      detail: 'missing permission for "organization-developer-portal" — Run: agentbrew sync',
      mockFn: () => mockCheckMcpPermissionDrift,
    },
    {
      name: "hooks",
      detail: "hooks file missing: ~/.claude/settings.json — Run: agentbrew sync",
      mockFn: () => mockCheckHooksDrift,
    },
    {
      name: "agents",
      detail: "missing agent def: helper.md — Run: agentbrew sync",
      mockFn: () => mockCheckAgentDefsDrift,
    },
  ] as const;

  for (const testCase of persistentDriftCases) {
    it(`does NOT claim to fix ${testCase.name} drift that persists after sync`, async () => {
      mockLoadState.mockReturnValue(makeState());
      // Other tests in this file leave `mockReturnValue` queued on the per-check
      // mocks; reset them to empty so this test only sees the targeted item.
      mockCheckMcpDrift.mockReturnValue([]);
      mockCheckRulesDrift.mockReturnValue([]);
      mockCheckSkillsDrift.mockReturnValue([]);
      mockCheckBrokenSymlinks.mockReturnValue([]);
      mockCheckCommandsDrift.mockReturnValue([]);
      mockCheckInstructionsDrift.mockReturnValue([]);
      mockCheckMcpPermissionDrift.mockReturnValue([]);
      mockCheckHooksDrift.mockReturnValue([]);
      mockCheckAgentDefsDrift.mockReturnValue([]);
      const persistentItem = {
        agent: "kiro",
        type: testCase.name as never,
        detail: testCase.detail,
      };
      mockCollectDrift.mockReturnValueOnce([persistentItem]);
      testCase.mockFn().mockReturnValue([persistentItem]);

      await fix();

      // The repair log should be empty because the drift persisted.
      expect(mockSaveRepairLog).toHaveBeenCalledWith([]);
      const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
      expect(logOutput).not.toContain("Fixed 1 issue(s)");
      expect(logOutput).toContain("1 issue(s) remain after fix");
    });
  }

  it("reports next-step suggestions for each remaining drift type", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockCheckMcpDrift.mockReturnValue([{ agent: "a", type: "mcp", detail: "x" }]);
    mockCheckCommandsDrift.mockReturnValue([{ agent: "b", type: "commands", detail: "x" }]);
    mockCheckInstructionsDrift.mockReturnValue([{ agent: "c", type: "instructions", detail: "x" }]);

    await fix();

    const logOutput = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join(" ");
    expect(logOutput).toContain("agentbrew setup");
    expect(logOutput).toContain("commands");
    expect(logOutput).toContain("instructions");
  });
  it("reports drift that one pass did not change as not fixable, with its fix hint (#279)", async () => {
    mockLoadState.mockReturnValue(makeState());
    const stuck = { agent: "claude-code", type: "mcp" as const, detail: "missing server: chrome-devtools" };
    mockCollectDrift.mockReturnValueOnce([stuck]);
    mockCheckMcpDrift.mockReturnValueOnce([stuck]);

    await fix();

    expect(mockSyncMcpServers).toHaveBeenCalledTimes(1);
    const out = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join("\n");
    expect(out).toContain("cannot fix automatically");
    expect(out).toContain("chrome-devtools — fix: agentbrew sync --only mcp");
  });

  it("prints how long each sync step took (#279)", async () => {
    mockLoadState.mockReturnValue(makeState());

    await fix();

    const out = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    for (const step of [
      "mcp",
      "instructions",
      "rules",
      "commands",
      "skills",
      "agents",
      "hooks",
      "models",
      "mcp-heal",
    ]) {
      expect(out).toMatch(new RegExp(`${step}\\s+\\d+ ms`));
    }
  });
});

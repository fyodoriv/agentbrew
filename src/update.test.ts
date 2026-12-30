import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
}));

vi.mock("./state.js", () => {
  const loadState = vi.fn();
  return { loadState, requireState: loadState, saveState: vi.fn() };
});

vi.mock("./sync/mcp-sync.js", () => ({
  syncMcpServers: vi.fn(),
}));

const publishRuntime = vi.hoisted(() => vi.fn());
vi.mock("./mcp/mcp-git.js", () => ({ GIT_CACHE_DIR: "/fixture", updateMcpFromGit: publishRuntime }));
vi.mock("./mcp/git-candidate.js", () => ({
  registeredRuntime: () => "/fixture/server",
  inspectRuntime: () => ({ branch: "main" }),
}));

vi.mock("./sync/rules-sync.js", () => ({
  syncRules: vi.fn(),
}));

vi.mock("./sync/skills-sync.js", () => ({
  syncSkillsOrThrow: vi.fn(),
}));

vi.mock("./sync/command-sync.js", () => ({
  syncCommands: vi.fn(),
}));

vi.mock("./sync/agents-sync.js", () => ({
  syncAgentDefs: vi.fn(),
}));

vi.mock("./sync/hooks-sync.js", () => ({
  syncHooks: vi.fn(),
}));

vi.mock("./sync/model-sync.js", () => ({
  syncModels: vi.fn(),
}));

vi.mock("./sync/instructions-sync.js", () => ({
  syncInstructions: vi.fn(),
}));

vi.mock("./catalog/index-source.js", () => ({
  indexAllSources: vi.fn(async (sources: Array<{ url: string }>) =>
    sources.map((source) => ({
      source: source.url,
      status: "refreshed",
      reason: "fixture checkout",
      path: source.url === "trailofbits/skills" ? "/cache/no-skills" : undefined,
      sha: "fresh-sha",
    })),
  ),
  getSourceCacheDir: vi.fn(() => "/tmp"),
  getSourceCachePath: vi.fn(),
  findSkillDirInCache: vi.fn((cachePath: string, name: string) =>
    cachePath.includes("no-skills") ? undefined : `${cachePath}/${name}`,
  ),
}));

vi.mock("./catalog/install-skill.js", () => ({
  copySkillFromCache: vi.fn(),
  isInstalledSkillCurrent: vi.fn(() => false),
}));

vi.mock("./catalog/install-other.js", () => ({
  refreshRecommendedCatalogRules: vi.fn(() => ({ refreshed: [], unchanged: 0 })),
}));

vi.mock("./catalog/types.js", () => ({
  loadCatalog: vi.fn(() => ({ skills: [], rules: [] })),
}));

vi.mock("./lock.js", () => ({
  readLock: vi.fn(),
  updateLock: vi.fn(),
}));

vi.mock("./manifest.js", () => ({
  loadManifest: vi.fn(() => ({ hashes: {} })),
  saveManifest: vi.fn(),
}));

vi.mock("./ops.js", () => ({
  snapshotAgentConfigs: vi.fn(),
}));

vi.mock("./core/errors.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./core/errors.js")>()),
  saveSyncErrors: vi.fn(),
  clearSyncErrors: vi.fn(),
}));

import { execFileSync } from "node:child_process";
import { getSourceCachePath, indexAllSources } from "./catalog/index-source.js";
import { refreshRecommendedCatalogRules } from "./catalog/install-other.js";
import { copySkillFromCache, isInstalledSkillCurrent } from "./catalog/install-skill.js";
import { loadCatalog } from "./catalog/types.js";
import { clearSyncErrors, saveSyncErrors } from "./core/errors.js";
import { readLock, updateLock } from "./lock.js";
import { loadManifest, saveManifest } from "./manifest.js";
import { snapshotAgentConfigs } from "./ops.js";
import { loadState, saveState } from "./state.js";
import { syncAgentDefs } from "./sync/agents-sync.js";
import { syncCommands } from "./sync/command-sync.js";
import { syncHooks } from "./sync/hooks-sync.js";
import { syncInstructions } from "./sync/instructions-sync.js";
import { syncMcpServers } from "./sync/mcp-sync.js";
import { syncModels } from "./sync/model-sync.js";
import { syncRules } from "./sync/rules-sync.js";
import { syncSkillsOrThrow } from "./sync/skills-sync.js";
import { clearMcpmBridgeAttemptedMissing, refreshInstalledSkills, update } from "./update.js";

const mockExecFileSync = vi.mocked(execFileSync);
const mockIndexAllSources = vi.mocked(indexAllSources);
const mockLoadState = vi.mocked(loadState);
const mockReadLock = vi.mocked(readLock);
const mockSaveState = vi.mocked(saveState);
const mockUpdateLock = vi.mocked(updateLock);
const mockSyncMcpServers = vi.mocked(syncMcpServers);
const mockSyncRules = vi.mocked(syncRules);
const mockSyncSkills = vi.mocked(syncSkillsOrThrow);
const mockSyncCommands = vi.mocked(syncCommands);
const mockSyncAgentDefs = vi.mocked(syncAgentDefs);
const mockSyncInstructions = vi.mocked(syncInstructions);
const mockGetSourceCachePath = vi.mocked(getSourceCachePath);
const mockCopySkillFromCache = vi.mocked(copySkillFromCache);
const mockLoadManifest = vi.mocked(loadManifest);
const mockSaveManifest = vi.mocked(saveManifest);
const mockRefreshRecommendedCatalogRules = vi.mocked(refreshRecommendedCatalogRules);
const mockLoadCatalog = vi.mocked(loadCatalog);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mockReadLock.mockReturnValue({ locked: [] });
  mockUpdateLock.mockReturnValue([]);
});

function makeState() {
  return {
    agents: [{ name: "claude-code", detected: true, skillsDir: "x" }],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
  };
}

function makeSource(overrides?: Partial<{ url: string; type: string; skillsInstalled: string[] }>) {
  return {
    url: overrides?.url ?? "user/repo",
    type: (overrides?.type ?? "github") as "github" | "local" | "url",
    skillsInstalled: overrides?.skillsInstalled ?? ["debug", "plan"],
    availableItems: [],
    addedAt: "2026-01-01",
    commitSha: "abc123",
  };
}

describe("update", () => {
  it.each([
    false,
    true,
  ])("retains excluded deployed skills and later prunes them (source absent: %s)", async (sourceAbsent) => {
    const name = "api-selected-prune-fixture";
    const config = join(homedir(), ".config", "agentbrew");
    const policy = join(config, "Agentfile.yaml");
    const staging = join(config, "installed-skills", name);
    const deployed = join(homedir(), ".claude", "skills", name);
    expect(existsSync(policy)).toBe(false);
    mkdirSync(staging, { recursive: true });
    mkdirSync(join(homedir(), ".claude", "skills"), { recursive: true });
    writeFileSync(policy, "skills: []\n");
    writeFileSync(join(staging, "SKILL.md"), "OWNED_API_SKILL_FIXTURE\n");
    symlinkSync(staging, deployed, "dir");
    const state = {
      ...makeState(),
      agentfileSkills: [name],
      sources: sourceAbsent ? [] : [makeSource({ skillsInstalled: [name] })],
    };
    mockLoadState.mockReturnValue(state);
    mockExecFileSync.mockReturnValue("up to date" as never);
    try {
      await update({ only: "hooks" });
      expect(existsSync(join(staging, "SKILL.md"))).toBe(true);
      expect(readFileSync(join(deployed, "SKILL.md"), "utf8")).toBe("OWNED_API_SKILL_FIXTURE\n");
      expect(state.agentfileSkills).toEqual([name]);
      await update({ only: "skills" });
      expect(existsSync(staging)).toBe(false);
      expect(state.agentfileSkills).toEqual([]);
    } finally {
      rmSync(policy, { force: true });
      rmSync(deployed, { force: true });
      rmSync(staging, { recursive: true, force: true });
    }
  });

  it("returns early when not initialized", async () => {
    mockLoadState.mockReturnValue(undefined);
    await expect(update()).resolves.toBe("stopped");
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it("runs skill check and sync", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    await expect(update()).resolves.toBe("deployed");
    expect(console.log).toHaveBeenCalled();
    expect(mockRefreshRecommendedCatalogRules).toHaveBeenCalled();
    expect(mockLoadCatalog).toHaveBeenCalled();
  });

  it("calls all sync engines", async () => {
    const delivery = await import("./measure/delivery-sync.js");
    const recorder = vi.spyOn(delivery, "trackDeployment");
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    await update();
    expect(mockSyncMcpServers).toHaveBeenCalledOnce();
    expect(mockSyncRules).toHaveBeenCalledOnce();
    expect(mockSyncSkills).toHaveBeenCalledOnce();
    expect(mockSyncCommands).toHaveBeenCalledOnce();
    expect(mockSyncAgentDefs).toHaveBeenCalledOnce();
    expect(mockSyncInstructions).toHaveBeenCalledOnce();
    // `sync --pull` must redeploy changed hook scripts and models too.
    expect(vi.mocked(syncHooks)).toHaveBeenCalledOnce();
    expect(vi.mocked(syncModels)).toHaveBeenCalledOnce();
    expect(recorder.mock.calls.map(([kind]) => kind)).toEqual(["rules", "skills", "hooks"]);
    recorder.mockRestore();
  });

  it("snapshots agent configs before deploying, so --rollback has a matching point", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    await update();
    expect(vi.mocked(snapshotAgentConfigs)).toHaveBeenCalledOnce();
    const snapshotOrder = vi.mocked(snapshotAgentConfigs).mock.invocationCallOrder[0];
    expect(snapshotOrder).toBeLessThan(mockSyncMcpServers.mock.invocationCallOrder[0]);
    expect(snapshotOrder).toBeLessThan(mockSyncRules.mock.invocationCallOrder[0]);
  });

  it.each([{ dryRun: true }, { snapshotHandled: true }])("skips a new snapshot for %j", async (options) => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    await update(options);
    expect(vi.mocked(snapshotAgentConfigs)).not.toHaveBeenCalled();
  });

  it("stops before deployment when the snapshot throws", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    vi.mocked(snapshotAgentConfigs).mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(update()).rejects.toThrow(/Cannot save the pre-sync snapshot.*disk full/);
    expect(mockSyncMcpServers).not.toHaveBeenCalled();
  });

  it("records a clean sync so status shows the new last-sync time", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    await update();
    expect(vi.mocked(clearSyncErrors)).toHaveBeenCalledOnce();
    expect(vi.mocked(saveSyncErrors)).not.toHaveBeenCalled();
  });

  it.each(["skills,hooks", " Skills , HOOKS , skills "])("deploys only selected pull modules: %s", async (only) => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    await update({ only });
    expect(mockSyncSkills).toHaveBeenCalledOnce();
    expect(vi.mocked(syncHooks)).toHaveBeenCalledOnce();
    for (const excluded of [syncMcpServers, syncRules, syncCommands, syncAgentDefs, syncModels, syncInstructions]) {
      expect(excluded).not.toHaveBeenCalled();
    }
  });

  it.each(["skills,unknown", ""])("rejects invalid pull selection before effects: %j", async (only) => {
    mockLoadState.mockReturnValue(makeState());
    const previousExitCode = process.exitCode;
    try {
      await update({ only });
      expect(process.exitCode).toBe(1);
      expect(mockLoadState).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalled();
      expect(mockIndexAllSources).not.toHaveBeenCalled();
      expect(mockRefreshRecommendedCatalogRules).not.toHaveBeenCalled();
      expect(mockCopySkillFromCache).not.toHaveBeenCalled();
      expect(mockUpdateLock).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
      for (const engine of [
        syncMcpServers,
        syncRules,
        syncSkillsOrThrow,
        syncCommands,
        syncAgentDefs,
        syncHooks,
        syncModels,
        syncInstructions,
      ]) {
        expect(engine).not.toHaveBeenCalled();
      }
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("does not run the external skills updater when skills are excluded", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("outdated" as never);
    await update({ only: "hooks" });
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(vi.mocked(syncHooks)).toHaveBeenCalledOnce();
    expect(mockSyncSkills).not.toHaveBeenCalled();
  });

  it("keeps syncing after an engine fails and records the error", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockSyncRules.mockRejectedValueOnce(new Error("rules exploded"));
    const previousExitCode = process.exitCode;
    try {
      await expect(update()).resolves.toBe("partial");
      expect(mockSyncInstructions).toHaveBeenCalledOnce();
      expect(vi.mocked(clearSyncErrors)).not.toHaveBeenCalled();
      const collector = vi.mocked(saveSyncErrors).mock.calls[0]?.[0];
      expect(collector?.errors.map((e) => e.message)).toEqual(["[rules] rules exploded"]);
      expect(process.exitCode).toBe(1);
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Update complete"));
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("handles npx skills not available (ENOENT)", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockImplementation(() => {
      throw new Error("not found");
    });
    await update();
    expect(console.log).toHaveBeenCalled();
  });

  it.each([
    ["ETIMEDOUT", 0, "timed out"],
    ["EACCES", 1, "failed"],
  ] as const)("keeps MCP publication independent of a skills check error (%s)", async (code, exit, reason) => {
    mockLoadState.mockReturnValue({
      ...makeState(),
      mcpServers: [
        {
          name: "server",
          command: "node",
          args: [],
          env: {},
          source: "user",
          gitUrl: "https://example.com/server.git",
        },
      ],
    });
    mockExecFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("check stopped"), { code });
    });
    publishRuntime.mockImplementationOnce(async () => (process.exitCode ? "partial-or-unknown" : "verified"));
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await update();
      expect(publishRuntime).toHaveBeenCalledWith("server");
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("verified candidate update"));
      expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining(`external skill check ${reason}`));
      expect(process.exitCode ?? 0).toBe(exit);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("handles genuine skills check failure (non-ENOENT error)", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockImplementation(() => {
      throw new Error("spawn failed: permission denied");
    });
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await update();
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/skills check failed.*npx skills check/));
      expect(process.exitCode).toBe(1);
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Update complete"));
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("prints verbatim output for unrecognized skills check response", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("some unexpected output format" as never);
    await update();
    const logCalls = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join(" ");
    expect(logCalls).toMatch(/unrecognized format/);
  });

  it("reports a failed external update while finishing managed skill sync", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValueOnce("outdated" as never).mockImplementationOnce(() => {
      throw Object.assign(new Error("update exited"), { status: 1 });
    });
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await update({ only: "skills" });
      expect(mockSyncSkills).toHaveBeenCalledOnce();
      expect(process.exitCode).toBe(1);
      expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining("external skill update failed"));
      expect(console.error).toHaveBeenCalledWith(
        expect.stringMatching(/external skill update failed.*npx skills update/i),
      );
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Update complete"));
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("updates skills when outdated", async () => {
    mockLoadState.mockReturnValue(makeState());
    let callCount = 0;
    mockExecFileSync.mockImplementation(() => {
      callCount++;
      if (callCount === 1) return "outdated skill" as never;
      return "" as never;
    });
    await update();
    expect(mockExecFileSync).toHaveBeenCalledTimes(2);
  });

  it("re-indexes sources during update", async () => {
    mockLoadState.mockReturnValue({
      ...makeState(),
      sources: [
        { url: "user/repo", type: "github" as const, skillsInstalled: [], availableItems: [], addedAt: "2026-01-01" },
      ],
    });
    mockExecFileSync.mockReturnValue("up to date" as never);
    await update();
    expect(mockIndexAllSources).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ url: "user/repo" })]),
      { explicitPull: true },
    );
    expect(mockSaveState).toHaveBeenCalled();
  });

  it("skips source indexing when no sources", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    await update();
    expect(mockIndexAllSources).not.toHaveBeenCalled();
  });

  it("reports lock file updated status", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockReadLock.mockReturnValue({
      locked: [{ source: "user/repo", type: "github", sha: "abc123", skills: [], lockedAt: "2026-01-01" }],
    });
    mockUpdateLock.mockReturnValue([{ source: "user/repo", status: "updated", sha: "newsha1", oldSha: "oldsha1" }]);
    await update();
    const logCalls = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join(" ");
    expect(logCalls).toMatch(/user\/repo/);
  });

  it("reports lock file up-to-date status", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockReadLock.mockReturnValue({
      locked: [{ source: "user/repo", type: "github", sha: "abc123", skills: [], lockedAt: "2026-01-01" }],
    });
    mockUpdateLock.mockReturnValue([{ source: "user/repo", status: "up-to-date", sha: "abc123", oldSha: "abc123" }]);
    await update();
    const logCalls = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join(" ");
    expect(logCalls).toMatch(/up to date/);
  });

  it("passes the SHAs it recorded to the lock update, so each source is looked up once", async () => {
    mockLoadState.mockReturnValue({
      ...makeState(),
      sources: [
        { url: "user/repo", type: "github" as const, skillsInstalled: [], availableItems: [], addedAt: "2026-01-01" },
      ],
    });
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockReadLock.mockReturnValue({
      locked: [{ source: "user/repo", type: "github", sha: "abc123", skills: [], lockedAt: "2026-01-01" }],
    });
    mockUpdateLock.mockReturnValue([]);
    await update();
    expect(mockUpdateLock).toHaveBeenCalledWith(expect.any(Array), undefined, new Map([["user/repo", "fresh-sha"]]));
  });

  it("reports lock file error status", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockReadLock.mockReturnValue({
      locked: [{ source: "user/repo", type: "github", sha: "abc123", skills: [], lockedAt: "2026-01-01" }],
    });
    mockUpdateLock.mockReturnValue([{ source: "user/repo", status: "error", sha: undefined, oldSha: undefined }]);
    await update();
    const logCalls = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join(" ");
    expect(logCalls).toMatch(/could not resolve SHA/);
  });

  it("does not copy a skill from a remote checkout with local edits (#2580)", async () => {
    mockLoadState.mockReturnValue({ ...makeState(), sources: [makeSource()] });
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    // A dirty checkout has a path but no verified revision.
    mockIndexAllSources.mockResolvedValueOnce([
      { source: "user/repo", status: "skipped", reason: "Checkout has local changes.", path: "/cache/user-repo" },
    ] as never);
    await update();
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
    const logCalls = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logCalls).toMatch(/debug.*not copied.*user\/repo.*unverified/);
  });

  it("fails and names an installed skill that is gone upstream (#2580)", async () => {
    mockLoadState.mockReturnValue({ ...makeState(), sources: [makeSource({ skillsInstalled: ["debug"] })] });
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockGetSourceCachePath.mockReturnValue("/cache/no-skills");
    mockCopySkillFromCache.mockReturnValueOnce(undefined);
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await update();
      expect(process.exitCode).toBe(1);
      const calls = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls];
      const logCalls = calls.flat().join("\n");
      expect(logCalls).toMatch(/debug.*not found in user\/repo/);
      expect(logCalls).not.toMatch(/All installed skills up to date|Update complete/);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("names the lease that kept a drifted source unlocked, and still deploys (#2576)", async () => {
    const held = { ...makeSource(), url: "user/held", commitSha: "moved-sha" };
    mockLoadState.mockReturnValue({ ...makeState(), sources: [held] });
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockIndexAllSources.mockResolvedValueOnce([
      { source: "user/held", status: "skipped", reason: "Source checkout lease is held.", checkoutId: "abc123def" },
    ] as never);
    mockReadLock.mockReturnValue({
      locked: [{ source: "user/held", type: "github", sha: "old-sha", skills: [], lockedAt: "2026-01-01" }],
    });
    mockUpdateLock.mockReturnValue([{ source: "user/held", status: "error" }]);
    await update();
    const logCalls = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logCalls).toContain("user/held — lock not updated: Source checkout lease is held.");
    expect(logCalls).toMatch(/stays stopped\. Release checkout abc123def/);
    expect(mockSyncSkills).toHaveBeenCalled();
  });

  it("refreshes installed skills from source caches", async () => {
    const source = makeSource();
    mockLoadState.mockReturnValue({ ...makeState(), sources: [source] });
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    mockCopySkillFromCache.mockReturnValue("/installed/debug");
    await update();
    expect(mockCopySkillFromCache).toHaveBeenCalledWith("/cache/user-repo", "debug");
    expect(mockCopySkillFromCache).toHaveBeenCalledWith("/cache/user-repo", "plan");
  });

  it("reports a recorded plugin conversion repeatedly without replacing existing copies", async () => {
    const name = "insecure-defaults";
    const source = makeSource({ url: "trailofbits/skills", skillsInstalled: [name] });
    const fallback = makeSource({ url: "other/skills", skillsInstalled: [name] });
    mockLoadState.mockReturnValue({ ...makeState(), sources: [fallback, source] });
    mockGetSourceCachePath.mockImplementation((entry) =>
      entry.url === source.url ? "/cache/no-skills" : "/cache/other-skills",
    );
    mockCopySkillFromCache.mockReturnValue(undefined);
    mockExecFileSync.mockReturnValue("update available" as never);
    const staging = join(homedir(), ".config", "agentbrew", "installed-skills", name);
    const unmanaged = join(homedir(), ".claude", "skills", name);
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(unmanaged)).toBe(false);
    mkdirSync(staging, { recursive: true });
    mkdirSync(unmanaged, { recursive: true });
    writeFileSync(join(staging, "SKILL.md"), "edited installed copy\n");
    writeFileSync(join(unmanaged, "SKILL.md"), "independent owner copy\n");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        vi.mocked(console.log).mockClear();
        vi.mocked(console.error).mockClear();
        await update({ only: "skills" });
        const output = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join(" ");
        expect(output).toContain("moved to the insecure-defaults@trailofbits plugin");
        expect(output).not.toContain("not found in trailofbits/skills");
      }
      expect(mockCopySkillFromCache).not.toHaveBeenCalled();
      expect(mockExecFileSync).not.toHaveBeenCalledWith("npx", ["skills", "update"], expect.anything());
      expect(readFileSync(join(staging, "SKILL.md"), "utf8")).toBe("edited installed copy\n");
      expect(readFileSync(join(unmanaged, "SKILL.md"), "utf8")).toBe("independent owner copy\n");
    } finally {
      rmSync(staging, { recursive: true, force: true });
      rmSync(unmanaged, { recursive: true, force: true });
    }
  });

  it("skips npx skills check and sync engines in dry-run mode", async () => {
    const source = makeSource();
    mockLoadState.mockReturnValue({ ...makeState(), sources: [source] });
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    await update({ dryRun: true });
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockIndexAllSources).not.toHaveBeenCalled();
    expect(mockSyncMcpServers).not.toHaveBeenCalled();
    expect(mockSyncSkills).not.toHaveBeenCalled();
    const logCalls = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join(" ");
    expect(logCalls).toMatch(/dry-run/);
    expect(logCalls).toContain("Command removals are not shown");
    expect(logCalls).toContain(`Would pull ${source.url}`);
  });

  it("filters to single skill when skillName is provided", async () => {
    const source = makeSource({ skillsInstalled: ["debug", "plan", "review"] });
    mockLoadState.mockReturnValue({ ...makeState(), sources: [source] });
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    mockCopySkillFromCache.mockReturnValue("/installed/debug");
    await update({ skillName: "debug" });
    expect(mockCopySkillFromCache).toHaveBeenCalledTimes(1);
    expect(mockCopySkillFromCache).toHaveBeenCalledWith("/cache/user-repo", "debug");
  });

  it("skips npx skills check when updating a single skill", async () => {
    const source = makeSource();
    mockLoadState.mockReturnValue({ ...makeState(), sources: [source] });
    mockExecFileSync.mockReturnValue("up to date" as never);
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    mockCopySkillFromCache.mockReturnValue("/installed/debug");
    await update({ skillName: "debug" });
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });
});

// sync-idempotent-and-complete (TASKS.md) criterion (b): --pull is the
// user's explicit "external sources may have moved" signal, so the
// mcpm-bridge attempted-missing cache must be cleared. Without this,
// a server mcpm couldn't resolve at sync time would stay perma-cached
// and the user couldn't retry without manually editing the manifest.
describe("clearMcpmBridgeAttemptedMissing", () => {
  it("clears mcpmBridgeAttemptedMissing and saves the manifest when entries exist", () => {
    mockLoadManifest.mockReturnValue({
      hashes: {},
      mcpmBridgeAttemptedMissing: ["tasks-mcp", "jenkins"],
    });

    clearMcpmBridgeAttemptedMissing();

    expect(mockSaveManifest).toHaveBeenCalledOnce();
    const savedManifest = mockSaveManifest.mock.calls[0][0];
    expect(savedManifest.mcpmBridgeAttemptedMissing).toEqual([]);
  });

  it("is a no-op when the cache is already empty", () => {
    mockLoadManifest.mockReturnValue({ hashes: {} });

    clearMcpmBridgeAttemptedMissing();

    expect(mockSaveManifest).not.toHaveBeenCalled();
  });

  it("is a no-op when the cache is an explicit empty array", () => {
    mockLoadManifest.mockReturnValue({ hashes: {}, mcpmBridgeAttemptedMissing: [] });

    clearMcpmBridgeAttemptedMissing();

    expect(mockSaveManifest).not.toHaveBeenCalled();
  });

  it("update() invokes the cache clear before re-indexing sources", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockLoadManifest.mockReturnValue({
      hashes: {},
      mcpmBridgeAttemptedMissing: ["tasks-mcp"],
    });
    mockExecFileSync.mockReturnValue("up to date" as never);

    await update();

    // Cache cleared during update() (saveManifest hits because the
    // pre-clear cache was non-empty).
    const savedManifests = mockSaveManifest.mock.calls.map((c) => c[0]);
    expect(savedManifests.some((m) => m.mcpmBridgeAttemptedMissing?.length === 0)).toBe(true);
  });

  it("update({ dryRun: true }) does NOT clear the cache (no side effects)", async () => {
    mockLoadState.mockReturnValue(makeState());
    mockLoadManifest.mockReturnValue({
      hashes: {},
      mcpmBridgeAttemptedMissing: ["tasks-mcp"],
    });
    mockExecFileSync.mockReturnValue("up to date" as never);

    await update({ dryRun: true });

    expect(mockSaveManifest).not.toHaveBeenCalled();
  });
});

describe("refreshInstalledSkills", () => {
  it.each([
    ["https://github.com/other/skills", "/cache/no-skills", "failed"],
    ["https://github.com/trailofbits/skills.git", "/cache/old", "refreshed"],
    ["https://example.invalid/github.com/trailofbits/skills", "/cache/no-skills", "failed"],
  ])("preserves ordinary refresh behavior for %s with %s", (url, cachePath, status) => {
    const source = makeSource({ url, skillsInstalled: ["insecure-defaults"] });
    mockGetSourceCachePath.mockReturnValue(cachePath);
    mockCopySkillFromCache.mockReturnValue(cachePath.endsWith("/old") ? "/installed/skill" : undefined);
    expect(refreshInstalledSkills([source])[0]).toEqual({ source: url, skill: "insecure-defaults", status });
  });

  it.each(["skipped", "failed"] as const)("does not report a conversion from a %s checkout", (status) => {
    const source = makeSource({
      url: "https://github.com:443/trailofbits/skills.git",
      skillsInstalled: ["insecure-defaults"],
    });
    mockGetSourceCachePath.mockReturnValue("/cache/no-skills");
    const result = refreshInstalledSkills([source], undefined, [
      {
        source: source.url,
        status,
        reason: "unverified fixture",
        path: "/cache/no-skills",
        sha: "retained",
      },
    ]);
    expect(result[0]?.status).toBe("skipped");
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
  });

  it.each(["catalog", "global"])("keeps scout from the later user source during a %s refresh", (origin) => {
    const root = mkdtempSync(join(homedir(), "refresh-"));
    const managed = { ...makeSource({ url: "demo/managed", skillsInstalled: ["scout"] }), origin };
    const user = { ...makeSource({ url: "demo/tools", skillsInstalled: ["scout"] }), origin: "user" };
    const installed = join(root, "installed", "scout", "SKILL.md");
    try {
      for (const source of [managed, user]) {
        const dir = join(root, source.url, "scout");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), source.origin);
      }
      mkdirSync(join(root, "installed", "scout"), { recursive: true });
      writeFileSync(installed, user.origin);
      mockGetSourceCachePath.mockImplementation((source) => join(root, source.url));
      mockCopySkillFromCache.mockImplementation((cache, name) => {
        writeFileSync(installed, readFileSync(join(cache, name, "SKILL.md")));
        return join(root, "installed", name);
      });
      const results = refreshInstalledSkills([managed], { only: "skills" }, [], [managed, user]);
      expect(readFileSync(installed, "utf8")).toBe("user");
      expect(mockGetSourceCachePath.mock.calls).toEqual([[managed]]);
      expect(mockCopySkillFromCache).not.toHaveBeenCalled();
      expect(results).toEqual([{ source: managed.url, skill: "scout", status: "skipped" }]);
      expect(console.log).toHaveBeenCalledWith("scout kept from the later source.");
    } finally {
      mockCopySkillFromCache.mockReset();
      mockGetSourceCachePath.mockReset();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a user conversion owner when plain sync refreshes only managed sources", () => {
    const name = "insecure-defaults";
    const managed = makeSource({ url: "other/skills", skillsInstalled: [name] });
    const converted = makeSource({ url: "trailofbits/skills", skillsInstalled: [name] });
    mockGetSourceCachePath.mockReturnValue("/cache/other-skills");
    mockCopySkillFromCache.mockReturnValue("/installed/skill");
    const results = refreshInstalledSkills([managed], undefined, [], [managed, converted]);
    expect(results).toEqual([{ source: managed.url, skill: name, status: "skipped" }]);
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
  });

  // #1494: a skill installed with `install <name> --from <local dir>` is a copy, so it must follow edits.
  it("re-copies a skill installed from a local source folder", () => {
    const source = makeSource({ url: "/src/skills/demo", type: "local", skillsInstalled: ["demo"] });
    mockGetSourceCachePath.mockReturnValue("/src/skills/demo");
    mockCopySkillFromCache.mockReturnValue("/installed/demo");
    const results = refreshInstalledSkills([source]);
    expect(results).toEqual([{ source: "/src/skills/demo", skill: "demo", status: "refreshed" }]);
    expect(mockCopySkillFromCache).toHaveBeenCalledWith("/src/skills/demo", "demo");
  });

  it("reads a local source folder itself on a dry run, not a cache directory", () => {
    const source = makeSource({ url: "/src/skills/demo", type: "local", skillsInstalled: ["demo"] });
    mockGetSourceCachePath.mockReturnValue("/src/skills/demo");
    const results = refreshInstalledSkills([source], { dryRun: true });
    expect(results).toEqual([{ source: "/src/skills/demo", skill: "demo", status: "refreshed" }]);
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
  });

  it("leaves a local copy alone when a remote source owns the same name", () => {
    const local = makeSource({ url: "/src/skills/debug", type: "local", skillsInstalled: ["debug"] });
    const remote = makeSource({ url: "user/repo", skillsInstalled: ["debug"] });
    mockGetSourceCachePath.mockReturnValue("/cache/any");
    const results = refreshInstalledSkills([local], undefined, [], [local, remote]);
    expect(results).toEqual([{ source: "/src/skills/debug", skill: "debug", status: "skipped" }]);
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
  });

  it("skips sources with no installed skills", () => {
    const source = makeSource({ skillsInstalled: [] });
    const results = refreshInstalledSkills([source]);
    expect(results).toHaveLength(0);
  });

  it("copies all installed skills from cache", () => {
    const source = makeSource({ skillsInstalled: ["debug", "plan"] });
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    mockCopySkillFromCache.mockReturnValue("/installed/skill");
    const results = refreshInstalledSkills([source]);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ source: "user/repo", skill: "debug", status: "refreshed" });
    expect(results[1]).toEqual({ source: "user/repo", skill: "plan", status: "refreshed" });
  });

  it("leaves an installed skill alone when it already matches the cache", () => {
    const source = makeSource({ skillsInstalled: ["debug"] });
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    vi.mocked(isInstalledSkillCurrent).mockReturnValueOnce(true);
    const results = refreshInstalledSkills([source]);
    expect(results[0]).toEqual({ source: "user/repo", skill: "debug", status: "unchanged" });
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
  });

  it("copies a skill two sources ship only from the source listed later", () => {
    const first = makeSource({ url: "obra/superpowers", skillsInstalled: ["plan"] });
    const later = makeSource({ url: "fyodoriv/agentbrew", skillsInstalled: ["plan"] });
    mockGetSourceCachePath.mockImplementation((s) => `/cache/${s.url}`);
    mockCopySkillFromCache.mockReturnValue("/installed/plan");
    const results = refreshInstalledSkills([first, later]);
    expect(results).toEqual([
      { source: "obra/superpowers", skill: "plan", status: "skipped" },
      { source: "fyodoriv/agentbrew", skill: "plan", status: "refreshed" },
    ]);
    expect(mockCopySkillFromCache).toHaveBeenCalledTimes(1);
    expect(mockCopySkillFromCache).toHaveBeenCalledWith("/cache/fyodoriv/agentbrew", "plan");
  });

  it("falls back to the earlier source when the later one no longer ships the skill", () => {
    const first = makeSource({ url: "obra/superpowers", skillsInstalled: ["plan"] });
    const later = makeSource({ url: "org/no-skills", skillsInstalled: ["plan"] });
    mockGetSourceCachePath.mockImplementation((s) => `/cache/${s.url}`);
    mockCopySkillFromCache.mockReturnValue("/installed/plan");
    const results = refreshInstalledSkills([first, later]);
    expect(results[0]).toEqual({ source: "obra/superpowers", skill: "plan", status: "refreshed" });
    expect(mockCopySkillFromCache).toHaveBeenCalledWith("/cache/obra/superpowers", "plan");
  });

  it("reports failed status when copy returns undefined", () => {
    const source = makeSource({ skillsInstalled: ["missing-skill"] });
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    mockCopySkillFromCache.mockReturnValue(undefined);
    const results = refreshInstalledSkills([source]);
    expect(results[0]).toEqual({ source: "user/repo", skill: "missing-skill", status: "failed" });
  });

  it("filters to single skill in skillName mode", () => {
    const source = makeSource({ skillsInstalled: ["debug", "plan", "review"] });
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    mockCopySkillFromCache.mockReturnValue("/installed/plan");
    const results = refreshInstalledSkills([source], { skillName: "plan" });
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({ source: "user/repo", skill: "plan", status: "refreshed" });
    expect(mockCopySkillFromCache).toHaveBeenCalledTimes(1);
  });

  it("reports an unchanged skill as unchanged in dry-run mode too", () => {
    const source = makeSource({ skillsInstalled: ["debug"] });
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    vi.mocked(isInstalledSkillCurrent).mockReturnValueOnce(true);
    const results = refreshInstalledSkills([source], { dryRun: true });
    expect(results[0]).toEqual({ source: "user/repo", skill: "debug", status: "unchanged" });
  });

  it("does not copy in dry-run mode", () => {
    const source = makeSource({ skillsInstalled: ["debug"] });
    mockGetSourceCachePath.mockReturnValue("/cache/user-repo");
    const results = refreshInstalledSkills([source], { dryRun: true });
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({ source: "user/repo", skill: "debug", status: "refreshed" });
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
  });

  it("skips source when cache path is unavailable", () => {
    const source = makeSource({ skillsInstalled: ["debug"] });
    mockGetSourceCachePath.mockReturnValue(undefined);
    const results = refreshInstalledSkills([source]);
    expect(results).toHaveLength(0);
    expect(mockCopySkillFromCache).not.toHaveBeenCalled();
  });
});

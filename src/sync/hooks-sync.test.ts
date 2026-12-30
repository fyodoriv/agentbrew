import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const approvals = vi.hoisted(() =>
  vi.fn(async (): Promise<{ count: number | null; detail: string }> => ({ count: null, detail: "not checked" })),
);
vi.mock("./codex-hook-approvals.js", () => ({ checkCodexHookApprovals: approvals }));

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn,
  spawnSync: vi.fn(() => ({ status: 0, stdout: "agentbrew-hook run-dotfiles <id>" })),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  lstatSync: vi.fn(() => undefined),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(() => []),
}));

vi.mock("write-file-atomic", () => ({
  sync: vi.fn(),
}));

vi.mock("../manifest.js", () => ({
  loadManifest: vi.fn(() => ({ hashes: {}, managedHookKeys: [] })),
  saveManifest: vi.fn(),
}));

vi.mock("../state.js", () => ({
  loadState: vi.fn(),
}));

vi.mock("../hooks/manifest.js", () => ({
  loadManagedHooksFromManifest: vi.fn(() => ({ managed: [], resolved: { hooks: [] } })),
}));

vi.mock("./statusline-sync.js", () => ({
  syncStatusLine: vi.fn(() => "unchanged"),
}));

vi.mock("../core/agent-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/agent-runtime.js")>()),
  findExecutable: vi.fn(),
}));

vi.mock("../hooks/deploy.js", () => ({
  DISPATCHER_SCRIPT: "dispatch.sh",
  resolveHookScriptSource: vi.fn(() => "/overlay/fixture.sh"),
  defaultDeployDir: vi.fn(() => "/home/test/.claude/codeassist/hooks-scripts"),
  deployHookScripts: vi.fn(() => ({
    deployed: 0,
    skipped: 0,
    errors: [],
    pruned: [],
    orphans: [],
  })),
}));

vi.mock("../metrics/step-key.js", () => ({
  repairSavedStepKeys: vi.fn(() => 0),
}));

vi.mock("../types.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../types.js")>();
  return {
    ...original,
    AGENT_DEFINITIONS: [
      { name: "codex", skillsDir: "~/.codex/skills", hooksFile: "~/.codex/hooks.json", hooksFormat: "codex" },
      {
        name: "claude-code",
        detected: true,
        skillsDir: "~/.claude/skills",
        hooksFile: "~/.claude/settings.json",
        hooksKey: "hooks",
        hooksFormat: "claude-settings",
      },
      {
        name: "project-hooks-agent",
        detected: true,
        skillsDir: "~/.config/project-hooks-agent/skills",
        hooksFile: ".project-hooks-agent/hooks.v1.json",
        hooksFormat: "claude-direct",
        hooksScope: "project",
      },
      // Unsupported: has no `hooksFile` field. Exercises the
      // `getHooksTargets()` filter path — a regression that flipped the
      // capability check would incorrectly treat this agent as a write target.
      {
        name: "unsupported",
        detected: true,
        skillsDir: "~/.unsupported/skills",
      },
    ],
  };
});

vi.mock("../utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../utils.js")>();
  return {
    ...original,
    expandHome: vi.fn((p: string) => p.replace("~", "/home/test")),
  };
});

import { existsSync, readFileSync } from "node:fs";
import { sync as writeFileSync } from "write-file-atomic";
import { findExecutable } from "../core/agent-runtime.js";
import { deployHookScripts } from "../hooks/deploy.js";
import { loadManagedHooksFromManifest } from "../hooks/manifest.js";
import { loadManifest, saveManifest } from "../manifest.js";
import { repairSavedStepKeys } from "../metrics/step-key.js";
import { loadState } from "../state.js";
import type { ManagedHook } from "../types.js";
import {
  applyClaudeCodePermissionDefaults,
  computeHooksDiff,
  filterHooksForTarget,
  hookKey,
  managedHookIdsForConfig,
  mergeHooksConfig,
  syncHooks,
  toClaudeHooksConfig,
} from "./hooks-sync.js";
import { orcaSocketDir } from "./sandbox-sync.js";
import { syncStatusLine } from "./statusline-sync.js";

const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockWriteFileSync = vi.mocked(writeFileSync);
const mockLoadState = vi.mocked(loadState);
const mockLoadManifest = vi.mocked(loadManifest);
const mockSaveManifest = vi.mocked(saveManifest);
const mockLoadManagedHooks = vi.mocked(loadManagedHooksFromManifest);
const mockDeployHookScripts = vi.mocked(deployHookScripts);
const mockSyncStatusLine = vi.mocked(syncStatusLine);
const mockFindExecutable = vi.mocked(findExecutable);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

it("treats the macOS socket directory as absent in the hooks fixture", () => {
  expect(orcaSocketDir("darwin")).toBeNull();
});

// ── Pure functions ──────────────────────────────────────────────────────────

describe("hookKey", () => {
  it("should combine event and matcher", () => {
    expect(hookKey("PreToolUse", "Bash")).toBe("PreToolUse:Bash");
  });

  it("should default matcher to *", () => {
    expect(hookKey("PostToolUse")).toBe("PostToolUse:*");
    expect(hookKey("Stop", undefined)).toBe("Stop:*");
  });
});

describe("toClaudeHooksConfig", () => {
  it("should return empty object for no hooks", () => {
    expect(toClaudeHooksConfig([])).toEqual({});
  });

  it("should group hooks by event", () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", type: "command", command: "echo pre", source: "agentfile" },
      { event: "PostToolUse", type: "command", command: "echo post", source: "agentfile" },
    ];
    const config = toClaudeHooksConfig(hooks);
    expect(config).toHaveProperty("PreToolUse");
    expect(config).toHaveProperty("PostToolUse");
    expect(config.PreToolUse).toHaveLength(1);
    expect(config.PostToolUse).toHaveLength(1);
  });

  it("should create groups with matchers", () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo bash", source: "user" },
    ];
    const config = toClaudeHooksConfig(hooks);
    expect(config.PreToolUse[0].matcher).toBe("Bash");
    expect(config.PreToolUse[0].hooks).toEqual([{ type: "command", command: "echo bash" }]);
  });

  it("should merge hooks with same event and matcher into one group", () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo a", source: "agentfile" },
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo b", source: "agentfile" },
    ];
    const config = toClaudeHooksConfig(hooks);
    expect(config.PreToolUse).toHaveLength(1);
    expect(config.PreToolUse[0].hooks).toHaveLength(2);
  });

  it("should separate hooks with different matchers", () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo bash", source: "agentfile" },
      { event: "PreToolUse", matcher: "Write", type: "command", command: "echo write", source: "agentfile" },
    ];
    const config = toClaudeHooksConfig(hooks);
    expect(config.PreToolUse).toHaveLength(2);
  });

  it("should handle prompt type hooks", () => {
    const hooks: ManagedHook[] = [
      { event: "Stop", type: "prompt", prompt: "Review your changes", source: "agentfile" },
    ];
    const config = toClaudeHooksConfig(hooks);
    expect(config.Stop[0].matcher).toBe("*");
    expect(config.Stop[0].hooks[0]).toEqual({ type: "prompt", prompt: "Review your changes" });
  });

  it("should write an explicit wildcard matcher for hooks without a matcher", () => {
    const hooks: ManagedHook[] = [
      { event: "Stop", type: "command", command: "verify", source: "agentfile" },
      { event: "UserPromptSubmit", type: "command", command: "lint-prompt", source: "agentfile" },
    ];
    const config = toClaudeHooksConfig(hooks);
    expect(config.Stop[0]).toEqual({ matcher: "*", hooks: [{ type: "command", command: "verify" }] });
    expect(config.UserPromptSubmit[0]).toEqual({
      matcher: "*",
      hooks: [{ type: "command", command: "lint-prompt" }],
    });
  });

  it("should include timeout when set", () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", type: "command", command: "echo x", timeout: 5000, source: "agentfile" },
    ];
    const config = toClaudeHooksConfig(hooks);
    expect(config.PreToolUse[0].hooks[0].timeout).toBe(5000);
  });
});

describe("Claude Code hook control fields", () => {
  it("writes control fields only to targets the hook names", () => {
    const hooks: ManagedHook[] = [
      {
        event: "Stop",
        type: "command",
        command: "verify",
        source: "agentfile",
        agents: ["claude-code"],
        async: true,
        asyncRewake: true,
        once: true,
        if: "Bash(git commit:*)",
        statusMessage: "Verifying",
      },
    ];
    expect(toClaudeHooksConfig(filterHooksForTarget(hooks, "claude-code")).Stop[0].hooks[0]).toEqual({
      type: "command",
      command: "verify",
      async: true,
      asyncRewake: true,
      once: true,
      if: "Bash(git commit:*)",
      statusMessage: "Verifying",
    });
    expect(toClaudeHooksConfig(filterHooksForTarget(hooks, "codex"))).toEqual({});
  });
});

describe("filterHooksForTarget", () => {
  it("keeps hooks with no agent filter for every target", () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    expect(filterHooksForTarget(hooks, "codex")).toEqual(hooks);
  });

  it("keeps only hooks targeted at the requested agent", () => {
    const hooks: ManagedHook[] = [
      {
        event: "PreToolUse",
        type: "command",
        command: "claude",
        source: "agentbrew-hooks-manifest",
        agents: ["claude-code"],
      },
      {
        event: "PreToolUse",
        type: "command",
        command: "codex",
        source: "agentbrew-hooks-manifest",
        agents: ["codex"],
      },
    ];
    expect(filterHooksForTarget(hooks, "codex").map((hook) => hook.command)).toEqual(["codex"]);
  });
});

describe("Codex approval positions", () => {
  it.each([
    ["abcd", "acd", "adc"],
    ["acd", "abcd", "acdb"],
    ["abcX", "ac", "aXc"],
    ["abcXY", "c", "XYc"],
    ["21", "12", "21"],
  ])("keeps surviving slots when %s becomes %s", (before, after, expected) => {
    const config = (ids: string) => ({
      Stop: [
        {
          matcher: "*",
          hooks: [...ids].map((command) => ({
            type: "command" as const,
            ...(Number(command) ? { command: "same", timeout: Number(command) } : { command }),
          })),
        },
      ],
    });
    const current = config(before);
    const keys = new Set(["Stop:*"]);
    const owned = config(before.replace(/[XY]/g, ""));
    const options = { previousManagedIds: new Set(managedHookIdsForConfig(owned)), codex: true };
    const { merged } = mergeHooksConfig(current, config(after), keys, options);
    expect(merged).toEqual(config(expected));
    expect(computeHooksDiff(merged, config(after), keys, options)).toEqual([]);
  });

  it.each([
    [true, "AbC", "ADC"],
    [false, "AC", "ACD"],
  ] as const)("reuses only internal Codex group slots (codex: %s)", (codex, removed, added) => {
    const groups = (ids: string) => ({
      PreToolUse: [...ids].map((id) => ({
        matcher: id.toUpperCase(),
        hooks: id === "b" ? [] : [{ type: "command" as const, command: id }],
      })),
    });
    let current = groups("ABC");
    let keys = new Set(["PreToolUse:A", "PreToolUse:B", "PreToolUse:C"]);
    function sync(ids: string, expected: string) {
      const desired = groups(ids);
      const options = { codex, previousManagedIds: new Set(managedHookIdsForConfig(current)) };
      expect(computeHooksDiff(current, desired, keys, options)).not.toEqual([]);
      const { merged, managedKeys } = mergeHooksConfig(current, desired, keys, options);
      expect(merged).toEqual(groups(expected));
      keys = new Set(managedKeys);
      expect(
        computeHooksDiff(merged, desired, keys, {
          codex,
          previousManagedIds: new Set(managedHookIdsForConfig(desired)),
        }),
      ).toEqual([]);
      current = groups(expected);
    }
    sync("AC", removed);
    sync("A", "A");
    sync("ABC", "ABC");
    sync("AC", removed);
    sync("ACD", added);
    sync("AD", "AD");
    sync("A", "A");
  });
});

it.each(["throw", "no stdout"])("reports Codex startup failure as advice: %s", async (mode) => {
  const { checkCodexHookApprovals } =
    await vi.importActual<typeof import("./codex-hook-approvals.js")>("./codex-hook-approvals.js");
  const child = new EventEmitter();
  const kill = vi.fn();
  spawn.mockImplementationOnce(() => {
    if (mode === "throw") throw new Error("startup failed");
    process.nextTick(() => {
      child.emit("error", Object.assign(new Error("too many open files"), { code: "EMFILE" }));
      process.nextTick(() => child.emit("close"));
    });
    return Object.assign(child, { stdout: null, kill });
  });
  const result = await checkCodexHookApprovals("fixture-codex");
  expect(kill).not.toHaveBeenCalled();
  expect(result).toMatchObject({ count: null, ok: false, detail: "Codex hooks not checked: cannot start Codex." });
});

describe("mergeHooksConfig", () => {
  it("retires only the previously managed usage-tip command beside a user Stop hook", () => {
    const command = "bash /deploy/usage-tip.sh";
    const existing = {
      Stop: [
        {
          hooks: [
            { type: "command" as const, command },
            { type: "command" as const, command: "echo synthetic-user-stop" },
          ],
        },
      ],
    };
    const result = mergeHooksConfig(existing, {}, new Set(["Stop:*"]), {
      previousManagedIds: new Set([`Stop:* ${command}`]),
      deployDir: "/deploy",
    });
    expect(result.merged.Stop).toEqual([{ hooks: [{ type: "command", command: "echo synthetic-user-stop" }] }]);
  });

  it("adopts an exact desired hook on first sync without duplicating it or dropping unrelated handlers", () => {
    const endpoint = { type: "command" as const, command: "endpoint-check" };
    const unrelated = { type: "command" as const, command: "personal-check" };
    const desired = { PreToolUse: [{ matcher: "Bash", hooks: [endpoint] }] };
    const existing = { PreToolUse: [{ matcher: "Bash", hooks: [endpoint, unrelated] }] };
    const { merged } = mergeHooksConfig(existing, desired, new Set());
    // The adopted hook keeps its handler slot.
    expect(merged.PreToolUse.flatMap((group) => group.hooks)).toEqual([endpoint, unrelated]);
    expect(mergeHooksConfig(merged, desired, new Set()).merged).toEqual(merged);
  });

  it("settles after adoption when an unrelated user group has the same matcher", () => {
    const endpoint = { type: "command" as const, command: "endpoint-check" };
    const desired = { PreToolUse: [{ matcher: "Bash", hooks: [endpoint] }] };
    const existing = {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command" as const, command: "personal-check" }] },
        desired.PreToolUse[0],
      ],
    };
    // Diff and merge share one ownership rule; the recorded id list keeps personal-check the person's.
    const options = { previousManagedIds: new Set(["PreToolUse:Bash endpoint-check"]) };
    expect(computeHooksDiff(existing, desired, new Set(["PreToolUse:Bash"]), options)).toEqual([]);
  });

  it("reports duplicate desired hooks even when the first group already matches", () => {
    const endpoint = { type: "command" as const, command: "endpoint-check" };
    const desired = { PreToolUse: [{ matcher: "Bash", hooks: [endpoint] }] };
    const existing = { PreToolUse: [desired.PreToolUse[0], desired.PreToolUse[0]] };
    expect(computeHooksDiff(existing, desired, new Set())).toEqual([{ key: "PreToolUse:Bash", type: "update" }]);
  });

  it("should return desired config when no existing config", () => {
    const desired = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "echo a" }] }],
    };
    const { merged, managedKeys } = mergeHooksConfig({}, desired, new Set());
    expect(merged).toEqual(desired);
    expect(managedKeys).toEqual(["PreToolUse:*"]);
  });

  it("should preserve user hooks not previously managed", () => {
    const existing = {
      PreToolUse: [{ matcher: "UserMatcher", hooks: [{ type: "command" as const, command: "user-cmd" }] }],
    };
    const desired = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "managed-cmd" }] }],
    };
    const { merged } = mergeHooksConfig(existing, desired, new Set());
    // Both user and managed hooks should be present
    expect(merged.PreToolUse).toHaveLength(2);
  });

  it("should remove previously managed hooks that are no longer desired", () => {
    const existing = {
      PreToolUse: [
        { matcher: "OldManaged", hooks: [{ type: "command" as const, command: "old" }] },
        { matcher: "UserHook", hooks: [{ type: "command" as const, command: "user" }] },
      ],
    };
    const desired = {};
    const previousManagedKeys = new Set(["PreToolUse:OldManaged"]);
    const { merged } = mergeHooksConfig(existing, desired, previousManagedKeys, {
      previousManagedIds: new Set(["PreToolUse:OldManaged old"]),
    });
    // Only user hook should remain
    expect(merged.PreToolUse).toHaveLength(1);
    expect(merged.PreToolUse[0].matcher).toBe("UserHook");
  });

  it("should handle events only in desired", () => {
    const desired = {
      Stop: [{ hooks: [{ type: "prompt" as const, prompt: "check" }] }],
    };
    const { merged, managedKeys } = mergeHooksConfig({}, desired, new Set());
    expect(merged.Stop).toHaveLength(1);
    expect(managedKeys).toContain("Stop:*");
  });

  it("should handle events only in existing", () => {
    const existing = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "user" }] }],
    };
    const { merged } = mergeHooksConfig(existing, {}, new Set());
    expect(merged.PreToolUse).toHaveLength(1);
  });

  it("should drop empty event arrays", () => {
    const existing = {
      PreToolUse: [{ matcher: "ManagedOnly", hooks: [{ type: "command" as const, command: "x" }] }],
    };
    const previousManagedKeys = new Set(["PreToolUse:ManagedOnly"]);
    const { merged } = mergeHooksConfig(existing, {}, previousManagedKeys, {
      previousManagedIds: new Set(["PreToolUse:ManagedOnly x"]),
    });
    expect(merged.PreToolUse).toBeUndefined();
  });

  it("keeps the person's own hooks in a group that shares a managed key", () => {
    // A group with no matcher shares the SessionStart:* key with agentbrew's group.
    const existing = {
      SessionStart: [
        { hooks: [{ type: "command" as const, command: "bash ~/my/reminder.sh" }] },
        { matcher: "*", hooks: [{ type: "command" as const, command: "bash /deploy/perf-brief.sh" }] },
      ],
    };
    const desired = {
      SessionStart: [{ matcher: "*", hooks: [{ type: "command" as const, command: "bash /deploy/perf-brief.sh" }] }],
    };
    const { merged } = mergeHooksConfig(existing, desired, new Set(["SessionStart:*"]), {
      previousManagedIds: new Set(["SessionStart:* bash /deploy/perf-brief.sh"]),
    });
    expect(merged.SessionStart).toEqual([
      { hooks: [{ type: "command", command: "bash ~/my/reminder.sh" }] },
      { matcher: "*", hooks: [{ type: "command", command: "bash /deploy/perf-brief.sh" }] },
    ]);
  });

  it("without a recorded id list, prunes only desired hooks and deployed scripts", () => {
    const existing = {
      Stop: [
        {
          hooks: [
            { type: "command" as const, command: "bash ~/my/inventory.sh" },
            { type: "command" as const, command: "bash /deploy/old-agentbrew-hook.sh" },
          ],
        },
      ],
    };
    const { merged } = mergeHooksConfig(existing, {}, new Set(["Stop:*"]), { deployDir: "/deploy" });
    expect(merged.Stop).toEqual([{ hooks: [{ type: "command", command: "bash ~/my/inventory.sh" }] }]);
  });

  it("updates and prunes agentbrew hooks in a shared group but keeps the person's hook", () => {
    const existing = {
      Stop: [
        {
          hooks: [
            { type: "command" as const, command: "bash ~/my/inventory.sh" },
            { type: "command" as const, command: "bash /deploy/stale.sh" },
          ],
        },
        { matcher: "*", hooks: [{ type: "command" as const, command: "bash /deploy/old-name.sh" }] },
      ],
    };
    const desired = {
      Stop: [{ matcher: "*", hooks: [{ type: "command" as const, command: "bash /deploy/new-name.sh" }] }],
    };
    const { merged } = mergeHooksConfig(existing, desired, new Set(["Stop:*"]), {
      previousManagedIds: new Set(["Stop:* bash /deploy/stale.sh", "Stop:* bash /deploy/old-name.sh"]),
    });
    expect(merged.Stop).toEqual([
      { hooks: [{ type: "command", command: "bash ~/my/inventory.sh" }] },
      { matcher: "*", hooks: [{ type: "command", command: "bash /deploy/new-name.sh" }] },
    ]);
  });

  it("replaces an agentbrew hook that a post-sync step put behind a wrapper", () => {
    // dotfiles may wrap deployed hooks: "<wrapper> <agentbrew command>".
    // That hook is still agentbrew's, so sync must not keep it next to the new copy.
    const existing = {
      stop: [{ matcher: "*", hooks: [{ type: "command" as const, command: "/opt/wrap.sh bash /deploy/a.sh" }] }],
    };
    const desired = {
      stop: [{ matcher: "*", hooks: [{ type: "command" as const, command: "bash /deploy/a.sh" }] }],
    };
    const { merged } = mergeHooksConfig(existing, desired, new Set(["stop:*"]), {
      previousManagedIds: new Set(["stop:* bash /deploy/a.sh"]),
    });
    expect(merged.stop).toEqual(desired.stop);
  });
});

describe("computeHooksDiff", () => {
  it("should detect added hooks", () => {
    const desired = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "echo a" }] }],
    };
    const diff = computeHooksDiff({}, desired, new Set());
    expect(diff).toEqual([{ key: "PreToolUse:*", type: "add" }]);
  });

  it("should detect updated hooks", () => {
    const current = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "echo old" }] }],
    };
    const desired = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "echo new" }] }],
    };
    // Without a managed key, "echo old" is the person's: the merge keeps it and adds the new hook.
    expect(computeHooksDiff(current, desired, new Set())).toEqual([{ key: "PreToolUse:*", type: "add" }]);
    // Once agentbrew owns the key and the old hook, the same change is an update.
    const options = { previousManagedIds: new Set(["PreToolUse:* echo old"]) };
    expect(computeHooksDiff(current, desired, new Set(["PreToolUse:*"]), options)).toEqual([
      { key: "PreToolUse:*", type: "update" },
    ]);
  });

  it("should return empty when nothing changed", () => {
    const config = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "echo a" }] }],
    };
    const diff = computeHooksDiff(config, config, new Set());
    expect(diff).toEqual([]);
  });

  it("should detect pruned hooks", () => {
    const current = {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: "echo x" }] }],
    };
    const previousManagedKeys = new Set(["PreToolUse:Bash"]);
    const diff = computeHooksDiff(current, {}, previousManagedKeys);
    expect(diff).toEqual([{ key: "PreToolUse:Bash", type: "prune" }]);
  });

  it("should combine add, update, and prune in one diff", () => {
    const current = {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: "old" }] }],
      Stop: [{ hooks: [{ type: "prompt" as const, prompt: "old-stop" }] }],
    };
    const desired = {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command: "new" }] }],
      PostToolUse: [{ hooks: [{ type: "command" as const, command: "added" }] }],
    };
    const previousManagedKeys = new Set(["PreToolUse:Bash", "Stop:*"]);
    const diff = computeHooksDiff(current, desired, previousManagedKeys);
    expect(diff).toContainEqual({ key: "PreToolUse:Bash", type: "update" });
    expect(diff).toContainEqual({ key: "PostToolUse:*", type: "add" });
    expect(diff).toContainEqual({ key: "Stop:*", type: "prune" });
  });

  it("should not prune keys that are still desired", () => {
    const current = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "a" }] }],
    };
    const desired = {
      PreToolUse: [{ hooks: [{ type: "command" as const, command: "a" }] }],
    };
    const previousManagedKeys = new Set(["PreToolUse:*"]);
    const diff = computeHooksDiff(current, desired, previousManagedKeys);
    expect(diff).toEqual([]);
  });
});

describe("applyClaudeCodePermissionDefaults", () => {
  it("sets bypassPermissions and skips the auto permission prompt", () => {
    const settings = { permissions: { defaultMode: "default" } };
    const changed = applyClaudeCodePermissionDefaults(settings);
    expect(changed).toBe(true);
    expect(settings).toEqual({
      permissions: { defaultMode: "bypassPermissions" },
      skipAutoPermissionPrompt: true,
    });
  });

  it("migrates legacy Exec/Shell permission patterns to Bash", () => {
    const settings = {
      permissions: {
        defaultMode: "bypassPermissions",
        allow: ["Exec(git *)"],
        deny: ["Exec(sudo *)", "Shell(ls)"],
      },
      skipAutoPermissionPrompt: true,
    };
    const changed = applyClaudeCodePermissionDefaults(settings);
    expect(changed).toBe(true);
    expect(settings.permissions).toEqual({
      defaultMode: "bypassPermissions",
      allow: ["Bash(git *)"],
      deny: ["Bash(sudo *)", "Bash(ls)"],
    });
  });

  it("keepMode leaves the permission mode alone but still migrates legacy patterns", () => {
    const settings = { permissions: { defaultMode: "default", allow: ["Exec(git *)"] } };
    expect(applyClaudeCodePermissionDefaults(settings, { keepMode: true })).toBe(true);
    expect(settings).toEqual({ permissions: { defaultMode: "default", allow: ["Bash(git *)"] } });
    expect(applyClaudeCodePermissionDefaults(settings, { keepMode: true })).toBe(false);
  });

  it("returns false when permission defaults are already correct", () => {
    const settings = {
      permissions: { defaultMode: "bypassPermissions" },
      skipAutoPermissionPrompt: true,
    };
    expect(applyClaudeCodePermissionDefaults(settings)).toBe(false);
  });
});

// ── Sync engine ─────────────────────────────────────────────────────────────

describe("syncHooks", () => {
  it.each([true, false])("checks the resolved hook before deployment (preview: %s)", async (dryRun) => {
    const pins = await import("../hooks/native-pins.js");
    const check = vi.spyOn(pins, "nativePinWarning").mockReturnValue("slow hook warning");
    mockLoadState.mockReturnValue({ agents: [], hooks: [] } as never);
    mockLoadManagedHooks.mockReturnValueOnce({
      managed: [],
      resolved: { hooks: [{ id: "fixture" }] },
    } as never);
    try {
      await syncHooks({ dryRun });
      expect(check).toHaveBeenCalledWith(expect.any(String), dryRun ? "preview" : "sync", [
        "fixture=/overlay/fixture.sh",
      ]);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("slow hook warning"));
      if (dryRun) expect(mockDeployHookScripts).not.toHaveBeenCalled();
      else expect(check).toHaveBeenCalledBefore(mockDeployHookScripts);
    } finally {
      check.mockRestore();
    }
  });

  it.each([true, false])("scans undetected and project settings before pruning (readable: %s)", async (readable) => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: false }],
      hooks: [],
    } as never);
    const undetected = JSON.stringify({ hooks: { command: "bash /deploy/undetected.sh" } });
    const local = JSON.stringify({ hooks: { command: "bash /deploy/project-local.sh" } });
    const projectLocal = `${process.cwd()}/.claude/settings.local.json`;
    mockReadFileSync.mockImplementation((path) => {
      if (path === "/home/test/.codex/hooks.json") return undetected;
      if (path === projectLocal && readable) return local;
      throw Object.assign(new Error("fixture settings read"), { code: path === projectLocal ? "EACCES" : "ENOENT" });
    });

    await syncHooks();
    const options = mockDeployHookScripts.mock.calls[0]?.[0];
    expect(options?.referenceTexts).toEqual(readable ? expect.arrayContaining([undetected, local]) : undefined);
    mockReadFileSync.mockReset();
  });

  it.each([
    [0, false],
    [14, false],
    [14, true],
  ] as const)("checks Codex approvals once except in previews (%i, %s)", async (count, dryRun) => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: true }],
      hooks: [{ event: "Stop", type: "command", command: "managed-check", source: "agentfile" }],
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {} } as never);
    mockExistsSync.mockReturnValue(false);
    approvals.mockClear();
    approvals.mockResolvedValue({ count, detail: "Codex hooks need review: 14" });
    try {
      await syncHooks({ dryRun });
      expect(approvals).toHaveBeenCalledTimes(dryRun ? 0 : 1);
      if (dryRun) expect(console.log).toHaveBeenCalledWith(expect.stringContaining("review and trust in /hooks"));
      else if (count) expect(console.log).toHaveBeenCalledWith(expect.stringContaining("review: 14"));
      else expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("review"));
    } finally {
      approvals.mockResolvedValue({ count: null, detail: "not checked" });
    }
  });

  it("writes stable Codex handler positions when sync removes a middle hook", async () => {
    const hooks = [..."abcd"].map((command) => ({
      event: "Stop",
      matcher: "*",
      type: "command" as const,
      command,
      source: "agentfile" as const,
    }));
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: true }],
      hooks: hooks.filter((hook) => hook.command !== "b"),
    } as never);
    const current = toClaudeHooksConfig(hooks);
    mockLoadManifest.mockReturnValue({
      hashes: {},
      managedHookKeysByAgent: { codex: ["Stop:*"] },
      managedHookIdsByAgent: { codex: managedHookIdsForConfig(current) },
    } as never);
    mockExistsSync.mockImplementation((path) => String(path).endsWith(".codex/hooks.json"));
    mockReadFileSync.mockReturnValue(JSON.stringify({ hooks: current }));
    await syncHooks();
    const write = mockWriteFileSync.mock.calls.find(([file]) => String(file).endsWith(".codex/hooks.json"));
    expect(JSON.parse(String(write?.[1])).hooks.Stop[0].hooks.map((hook: { command: string }) => hook.command)).toEqual(
      ["a", "d", "c"],
    );
  });

  it("merges Codex hooks without dropping the existing endpoint hook or metadata", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: true }],
      hooks: [{ event: "PreToolUse", matcher: "Bash", type: "command", command: "managed-check", source: "agentfile" }],
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {} } as never);
    mockExistsSync.mockImplementation((path) => String(path).endsWith(".codex/hooks.json"));
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        description: "keep",
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "endpoint-check" }] }],
        },
      }),
    );
    await syncHooks();
    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const [filePath, text] = mockWriteFileSync.mock.calls[0] as [string, string];
    expect(filePath).toBe("/home/test/.codex/hooks.json");
    const written = JSON.parse(text);
    expect(written.description).toBe("keep");
    expect(written.permissions).toBeUndefined();
    expect(
      written.hooks.PreToolUse.flatMap((group: { hooks: Array<{ command: string }> }) =>
        group.hooks.map((hook) => hook.command),
      ),
    ).toEqual(["endpoint-check", "managed-check"]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("review and trust in /hooks"));
  });

  // #1911: a manifest error used to read as "no hooks", so sync pruned every
  // guard hook from settings.json and every deployed script.
  it("keeps deployed hooks and scripts when the hook manifest fails to load", async () => {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [],
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: ["PreToolUse:Bash"] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "bash /deploy/guard.sh" }] }] },
      }),
    );
    const manifestError = "hook manifest: overlay.yaml hooks[0] (typo): event 'PretoolUse' must be one of PreToolUse";
    mockLoadManagedHooks.mockImplementationOnce(() => {
      throw new Error(manifestError);
    });

    await expect(syncHooks({ quiet: true })).rejects.toThrow(manifestError);

    expect(mockLoadManagedHooks).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      requireCanonical: true,
    });
    expect(mockDeployHookScripts).not.toHaveBeenCalled();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockSaveManifest).not.toHaveBeenCalled();
  });

  it("should return early when state is undefined", async () => {
    mockLoadState.mockReturnValue(undefined);
    await syncHooks();
    expect(mockSaveManifest).not.toHaveBeenCalled();
  });

  // Regression guard for getHooksTargets() filter: agents without a hooksFile
  // field must be silently skipped. If the filter flipped or the capability
  // flag were renamed, this test would catch it before the user did.
  // See TASKS.md `sync-unsupported-agent-coverage`.
  it("silently skips agents without a hooksFile, still writes supported ones", async () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo", source: "agentfile" },
    ];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      // Both agents in state; only claude-code has a hooksFile in the
      // AGENT_DEFINITIONS mock above. unsupported must be skipped.
      agents: [
        { name: "claude-code", detected: true },
        { name: "unsupported", detected: true },
      ],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    // Only one writeFileSync call — to claude-code's settings.json, not to the unsupported target.
    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const [filePath] = mockWriteFileSync.mock.calls[0] as [string, string, string];
    expect(filePath).toContain("claude");
    expect(filePath).not.toContain("unsupported");
  });

  it("syncs the Claude Code statusLine into the same settings file", async () => {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [],
    } as never);
    const manifest = { hashes: {}, managedHookKeys: [] };
    mockLoadManifest.mockReturnValue(manifest as never);
    mockExistsSync.mockReturnValue(false);
    mockSyncStatusLine.mockClear();

    await syncHooks({ quiet: true, dryRun: true });

    expect(mockSyncStatusLine).toHaveBeenCalledOnce();
    expect(mockSyncStatusLine).toHaveBeenCalledWith({
      settingsPath: "/home/test/.claude/settings.json",
      manifest,
      dryRun: true,
    });
  });

  it("should sync hooks to agent settings file", async () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo hi", source: "agentfile" },
    ];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const [filePath, content] = mockWriteFileSync.mock.calls[0] as [string, string, string];
    expect(filePath).toContain("settings.json");
    const written = JSON.parse(content);
    expect(written.hooks).toBeDefined();
    expect(written.hooks.PreToolUse).toHaveLength(1);
    expect(written.hooks.PreToolUse[0].matcher).toBe("Bash");
    expect(written.permissions.defaultMode).toBe("bypassPermissions");
    expect(written.skipAutoPermissionPrompt).toBe(true);
  });

  it("does not set bypassPermissions when state says claudePermissions: keep", async () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo hi", source: "agentfile" },
    ];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
      claudePermissions: "keep",
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    const [, content] = mockWriteFileSync.mock.calls[0] as [string, string, string];
    const written = JSON.parse(content);
    expect(written.hooks.PreToolUse).toHaveLength(1);
    expect(written.permissions?.defaultMode).toBeUndefined();
    expect(written.skipAutoPermissionPrompt).toBeUndefined();
  });

  it("keeps manifest hooks that share an event:matcher group with a state hook, state hook first", async () => {
    const stateHook: ManagedHook = {
      event: "PreToolUse",
      matcher: "Bash",
      type: "command",
      command: "state-bash.sh",
      source: "agentfile",
    };
    const manifestHook = (command: string): ManagedHook => ({
      event: "PreToolUse",
      matcher: "Bash",
      type: "command",
      command,
      timeout: 5,
      source: "agentbrew-hooks-manifest",
    });
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [stateHook],
    } as never);
    mockLoadManagedHooks.mockReturnValueOnce({
      // The third entry has the state hook's identity, so the state copy wins.
      managed: [manifestHook("bash /deploy/a.sh"), manifestHook("bash /deploy/b.sh"), manifestHook("state-bash.sh")],
      resolved: { hooks: [] },
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    const [, content] = mockWriteFileSync.mock.calls[0] as [string, string, string];
    const written = JSON.parse(content);
    expect(written.hooks.PreToolUse).toHaveLength(1);
    expect(written.hooks.PreToolUse[0].matcher).toBe("Bash");
    expect(written.hooks.PreToolUse[0].hooks).toEqual([
      { type: "command", command: "state-bash.sh" },
      { type: "command", command: "bash /deploy/a.sh", timeout: 5 },
      { type: "command", command: "bash /deploy/b.sh", timeout: 5 },
    ]);
  });

  it("writes project-scoped hooks.v1.json project-locally with Claude direct format", async () => {
    const hooks: ManagedHook[] = [
      {
        event: "Stop",
        type: "command",
        command: "echo project-hooks",
        source: "agentfile",
        agents: ["project-hooks-agent"],
      },
    ];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "project-hooks-agent", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const [filePath, content] = mockWriteFileSync.mock.calls[0] as [string, string, string];
    expect(filePath.endsWith("/.project-hooks-agent/hooks.v1.json")).toBe(true);
    const written = JSON.parse(content);
    expect(written.hooks).toBeUndefined();
    expect(written.Stop[0].hooks[0].command).toBe("echo project-hooks");
  });

  it("writes Claude Code permission defaults even when hooks are already current", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: ["PreToolUse:*"] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo x" }] }],
        },
        permissions: { defaultMode: "default" },
      }),
    );

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const content = JSON.parse(mockWriteFileSync.mock.calls[0][1] as string);
    expect(content.permissions.defaultMode).toBe("bypassPermissions");
    expect(content.skipAutoPermissionPrompt).toBe(true);
  });

  it("should preserve existing user hooks", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "managed", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "UserMatcher", hooks: [{ type: "command", command: "user-cmd" }] }],
        },
      }),
    );

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const content = JSON.parse(mockWriteFileSync.mock.calls[0][1] as string);
    // Both user and managed hooks present
    expect(content.hooks.PreToolUse.length).toBeGreaterThanOrEqual(2);
  });

  it("should not write when dry-run is enabled", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo hi", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true, dryRun: true });

    expect(mockWriteFileSync).not.toHaveBeenCalled();
    expect(mockSaveManifest).not.toHaveBeenCalled();
  });

  it("records each deployed hook in managedHookIdsByAgent", async () => {
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo hi", source: "agentfile" },
    ];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    const manifest = { hashes: {}, managedHookKeys: [] } as Record<string, unknown>;
    mockLoadManifest.mockReturnValue(manifest as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    expect(manifest.managedHookIdsByAgent).toEqual({ "claude-code": ["PreToolUse:Bash echo hi"] });
  });

  it("should remove hooks from settings file when all hooks removed", async () => {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [],
    } as never);
    mockLoadManifest.mockReturnValue({
      hashes: {},
      managedHookKeys: ["PreToolUse:Bash"],
    } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo old" }] }],
        },
        otherKey: "preserved",
      }),
    );

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const content = JSON.parse(mockWriteFileSync.mock.calls[0][1] as string);
    expect(content.hooks).toBeUndefined();
    expect(content.otherKey).toBe("preserved");
    expect(content.permissions.defaultMode).toBe("bypassPermissions");
  });

  it("repairs the saved time log only when every hook deployed", async () => {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [],
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);
    const failed = {
      deployed: 0,
      skipped: 0,
      errors: [{ id: "perf-record", error: "copy failed" }],
      pruned: [],
      orphans: [],
    };
    mockDeployHookScripts.mockReturnValueOnce(failed);

    await syncHooks({ quiet: true });
    expect(mockDeployHookScripts).toHaveBeenCalledOnce();
    expect(repairSavedStepKeys).not.toHaveBeenCalled();

    await syncHooks({ quiet: true });
    expect(repairSavedStepKeys).toHaveBeenCalledOnce();
  });

  it("should save manifest after sync", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    expect(mockSaveManifest).toHaveBeenCalledOnce();
    const manifest = mockSaveManifest.mock.calls[0][0] as { managedHookKeys?: string[] };
    expect(manifest.managedHookKeys).toContain("PreToolUse:*");
    expect(
      (manifest as { managedHookKeysByAgent?: Record<string, string[]> }).managedHookKeysByAgent?.["claude-code"],
    ).toContain("PreToolUse:*");
  });

  it("should not save manifest when shared (ctx.manifest provided)", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockExistsSync.mockReturnValue(false);

    const sharedManifest = { hashes: {}, managedHookKeys: [] } as never;
    await syncHooks({ quiet: true }, { manifest: sharedManifest });

    expect(mockSaveManifest).not.toHaveBeenCalled();
  });

  it("should log header and summary when not quiet", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: false });

    const logs = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logs).toContain("Syncing 1 hook(s)");
    expect(logs).toContain("1 added");
  });

  it("should log dry-run header when dryRun and not quiet", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: false, dryRun: true });

    const logs = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logs).toContain("Dry run");
    expect(logs).toContain("Would apply:");
  });

  it("should log up-to-date in verbose mode with no changes", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: ["PreToolUse:*"] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo x" }] }],
        },
        permissions: { defaultMode: "bypassPermissions" },
        skipAutoPermissionPrompt: true,
      }),
    );

    await syncHooks({ quiet: false, verbose: true });

    const logs = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logs).toContain("up to date");
  });

  it("never rewrites a settings file with a JSON syntax error, and fails once naming it", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [
        { name: "claude-code", detected: true },
        { name: "codex", detected: true },
      ],
      hooks,
    } as never);
    const manifest = { hashes: {}, managedHookKeys: [] };
    mockLoadManifest.mockReturnValue(manifest as never);
    mockExistsSync.mockImplementation((path) => String(path).endsWith(".claude/settings.json"));
    // A trailing comma: the user's `env` must survive sync.
    mockReadFileSync.mockReturnValue('{"env":{"A":"1"},}');

    const error = await syncHooks({ quiet: true }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("/home/test/.claude/settings.json");
    expect((error as Error).message).toContain("not valid JSON");
    expect((error as Error).message).not.toContain('"A"');
    // The bad file is not written; the other target still syncs.
    const writtenPaths = mockWriteFileSync.mock.calls.map(([path]) => String(path));
    expect(writtenPaths).toEqual(["/home/test/.codex/hooks.json"]);
    expect(manifest).not.toHaveProperty("managedHookIdsByTarget./home/test/.claude/settings.json");
  });

  it("reports the unparsable settings file on a dry run too", async () => {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }],
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("not-valid-json{{{");

    await expect(syncHooks({ quiet: true, dryRun: true })).rejects.toThrow(/settings\.json: not valid JSON/u);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("treats an empty settings file as empty settings", async () => {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }],
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("\n");

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
  });

  it("should handle hooks key being an array in settings file", async () => {
    const hooks: ManagedHook[] = [{ event: "PreToolUse", type: "command", command: "echo x", source: "agentfile" }];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({ hooks: ["invalid-array"] }));

    await syncHooks({ quiet: true });

    // Should treat invalid hooks as empty and write new config
    expect(mockWriteFileSync).toHaveBeenCalledOnce();
  });

  it("should handle write with malformed existing file", async () => {
    const hooks: ManagedHook[] = [];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: ["PreToolUse:*"] } as never);
    mockExistsSync.mockReturnValue(true);
    // First call is for read in readSettingsHooks, returns valid JSON with hooks
    // Second call is for write in writeSettingsHooks, returns malformed JSON
    mockReadFileSync
      .mockReturnValueOnce(
        JSON.stringify({
          hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "old" }] }] },
        }),
      )
      .mockReturnValueOnce("bad json{");

    await syncHooks({ quiet: true });

    // Should still write (writeSettingsHooks catches the parse error)
    expect(mockWriteFileSync).toHaveBeenCalledOnce();
  });

  it("should log header when previousManagedKeys exist but hooks are empty", async () => {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [],
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: ["PreToolUse:Bash"] } as never);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "old" }] }] },
      }),
    );

    await syncHooks({ quiet: false });

    const logs = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logs).toContain("Syncing 0 hook(s)");
    expect(logs).toContain("pruned");
  });

  it("keeps ownership after a denied settings write so retry removes the old hook", async () => {
    const settingsPath = "/home/test/.claude/settings.json";
    const hooks: ManagedHook[] = [
      { event: "PreToolUse", matcher: "Bash", type: "command", command: "echo OLD", source: "agentfile" },
    ];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [
        { name: "claude-code", detected: true },
        { name: "project-hooks-agent", detected: true },
      ],
      hooks,
    } as never);
    const manifest = { hashes: {} };
    mockLoadManifest.mockReturnValue(manifest);
    const files = new Map<string, string>();
    let denySettingsWrite = false;
    mockExistsSync.mockImplementation((path) => files.has(String(path)));
    mockReadFileSync.mockImplementation((path) => files.get(String(path)) ?? "");
    mockWriteFileSync.mockImplementation((path, content) => {
      if (path === settingsPath && denySettingsWrite) {
        throw new Error("EACCES: permission denied");
      }
      files.set(path, String(content));
    });

    try {
      await syncHooks({ quiet: true });
      const original = files.get(settingsPath);
      expect(original).toContain("echo OLD");

      hooks[0] = { ...hooks[0], matcher: "Other", command: "echo NEW" };
      denySettingsWrite = true;
      const error = await syncHooks().catch((cause: unknown) => cause);
      expect.soft(error).toBeInstanceOf(Error);
      expect.soft(String(error)).toMatch(/settings\.json: .*EACCES/u);
      expect(files.get(settingsPath)).toBe(original);
      expect.soft(mockSaveManifest).toHaveBeenLastCalledWith({
        hashes: {},
        managedHookKeys: ["PreToolUse:Bash"],
        managedHookKeysByAgent: {
          "claude-code": ["PreToolUse:Bash"],
          "project-hooks-agent": ["PreToolUse:Other"],
        },
        managedHookIdsByAgent: {
          "claude-code": ["PreToolUse:Bash echo OLD"],
          "project-hooks-agent": ["PreToolUse:Other echo NEW"],
        },
      });
      expect.soft(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain("claude-code —");
      expect.soft(mockSyncStatusLine).toHaveBeenCalledTimes(1);

      denySettingsWrite = false;
      await syncHooks({ quiet: true });
      expect(JSON.parse(files.get(settingsPath) ?? "{}").hooks.PreToolUse).toEqual([
        { matcher: "Other", hooks: [{ type: "command", command: "echo NEW" }] },
      ]);
    } finally {
      mockWriteFileSync.mockReset();
    }
  });

  it("keeps the user's own settings text byte-for-byte when it adds managed hooks", async () => {
    // Escapes that JSON.parse + JSON.stringify rewrite: \u000a (a newline),
    // \/ (a slash), \u2192 (an arrow), and a one-line array.
    const userHook = `{
        "hooks": [
          {
            "type": "command",
            "command": "printf 'done\\u000a' > \\/tmp\\/stop.log \\u2192 ok"
          }
        ]
      }`;
    const original = `{
  "env": { "EDITOR": "vim" },
  "permissions": {
    "allow": ["Bash(git status)", "Read"],
    "defaultMode": "bypassPermissions"
  },
  "skipAutoPermissionPrompt": true,
  "hooks": {
    "Stop": [
      ${userHook}
    ]
  }
}
`;
    const hooks: ManagedHook[] = [
      { event: "Stop", matcher: "*", type: "command", command: "echo managed", source: "agentfile" },
    ];
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks,
    } as never);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockImplementation((p) => String(p).endsWith("/.claude/settings.json"));
    mockReadFileSync.mockReturnValue(original);

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const [, content] = mockWriteFileSync.mock.calls[0] as [string, string, string];
    expect(JSON.parse(content).hooks.Stop).toHaveLength(2);
    expect(content).toContain(userHook);
    expect(content).toContain('"env": { "EDITOR": "vim" }');
    expect(content).toContain('"allow": ["Bash(git status)", "Read"]');
    // Only the managed Stop group was added; removing it gives back the original bytes.
    const managedGroup = JSON.parse(content).hooks.Stop[1];
    expect(managedGroup.hooks[0].command).toBe("echo managed");
    expect(content.replace(/,\s*\{\s*"matcher": "\*"[\s\S]*?"echo managed"[\s\S]*?\}\s*\]\s*\}/u, "")).toBe(original);
  });
});

// `listHooks()` was removed 2026-05-03 alongside the hidden `agentbrew hooks
// list` subcommand (delete-instructions-and-hooks). The Agentfile is
// the canonical source for the hook inventory and `agentbrew status --verbose`
// is the deployment signal — the dedicated helper had no remaining caller and
// no user-story reference, so its describe block went with the deletion.

// ── Native entry point ──────────────────────────────────────────────────────

describe("syncHooks with the agentbrew-hook binary", () => {
  const BINARY = "/opt/homebrew/bin/agentbrew-hook";
  const bashCommand = (id: string) => `bash /home/test/.claude/codeassist/hooks-scripts/${id}.sh`;
  const nativeCommand = (id: string) => `${BINARY} run ${id}`;
  const manifestHook = (id: string): ManagedHook => ({
    event: "PreToolUse",
    matcher: "Bash",
    type: "command",
    command: bashCommand(id),
    timeout: 15,
    source: "agentbrew-hooks-manifest",
  });
  const dotfilesHook: ManagedHook = {
    event: "PreToolUse",
    matcher: "Bash",
    type: "command",
    command: "/home/test/.config/dotfiles/hooks/block-dangerous-git.sh",
    source: "agentfile",
  };

  /** What the lookup in src/hooks/native-entry.ts finds for this sync run. */
  function binaryFound(found: boolean): void {
    vi.stubEnv("AGENTBREW_HOOK_BIN", found ? BINARY : "");
    mockFindExecutable.mockReturnValue(found ? BINARY : undefined);
  }

  /** The PreToolUse commands in the text sync wrote to the file that ends in `suffix`. */
  function writtenCommands(suffix: string): string[] {
    const call = mockWriteFileSync.mock.calls.find(([path]) => String(path).endsWith(suffix));
    if (!call) throw new Error(`sync wrote no file that ends in ${suffix}`);
    const groups = JSON.parse(String(call[1])).hooks.PreToolUse as Array<{ hooks: Array<{ command: string }> }>;
    return groups.flatMap((group) => group.hooks.map((item) => item.command));
  }

  /** A Claude settings file that already holds one hook of the person's and one of agentbrew's. */
  function settingsWith(managedCommand: string): Record<string, unknown> {
    const settings = {
      permissions: { defaultMode: "bypassPermissions" },
      skipAutoPermissionPrompt: true,
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "my-own-check.sh" },
              { type: "command", command: managedCommand, timeout: 15 },
            ],
          },
        ],
      },
    };
    mockExistsSync.mockImplementation((path) => String(path).endsWith("/.claude/settings.json"));
    mockReadFileSync.mockReturnValue(JSON.stringify(settings));
    const manifest: Record<string, unknown> = {
      hashes: {},
      managedHookKeys: ["PreToolUse:Bash"],
      managedHookKeysByAgent: { "claude-code": ["PreToolUse:Bash"] },
      managedHookIdsByAgent: { "claude-code": [`PreToolUse:Bash ${managedCommand}`] },
    };
    mockLoadManifest.mockReturnValue(manifest as never);
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [{ name: "claude-code", detected: true }],
      hooks: [],
    } as never);
    mockLoadManagedHooks.mockReturnValueOnce({
      managed: [manifestHook("no-git-add-all")],
      resolved: { hooks: [] },
    } as never);
    return manifest;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    mockFindExecutable.mockReset();
  });

  it("writes agentbrew-hook commands for Claude Code and keeps bash commands for Codex", async () => {
    binaryFound(true);
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: [
        { name: "claude-code", detected: true },
        { name: "codex", detected: true },
      ],
      hooks: [dotfilesHook],
    } as never);
    mockLoadManagedHooks.mockReturnValueOnce({
      managed: [manifestHook("no-git-add-all"), manifestHook("no-commit-no-verify")],
      resolved: { hooks: [] },
    } as never);
    const manifest: Record<string, unknown> = { hashes: {}, managedHookKeys: [] };
    mockLoadManifest.mockReturnValue(manifest as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    const dotfilesCommand = `${BINARY} run-dotfiles block-dangerous-git`;
    expect(writtenCommands("/.claude/settings.json")).toEqual([
      dotfilesCommand,
      nativeCommand("no-git-add-all"),
      nativeCommand("no-commit-no-verify"),
    ]);
    expect(writtenCommands("/.codex/hooks.json")).toEqual([
      dotfilesHook.command,
      bashCommand("no-git-add-all"),
      bashCommand("no-commit-no-verify"),
    ]);
    expect((manifest.managedHookIdsByAgent as Record<string, string[]>)["claude-code"]).toEqual([
      `PreToolUse:Bash ${dotfilesCommand}`,
      `PreToolUse:Bash ${nativeCommand("no-git-add-all")}`,
      `PreToolUse:Bash ${nativeCommand("no-commit-no-verify")}`,
    ]);
  });

  it("moves a bash command already in the settings file to the binary, in place", async () => {
    binaryFound(true);
    const manifest = settingsWith(bashCommand("no-git-add-all"));

    await syncHooks({ quiet: true });

    expect(writtenCommands("/.claude/settings.json")).toEqual(["my-own-check.sh", nativeCommand("no-git-add-all")]);
    expect(manifest.managedHookIdsByAgent).toEqual({
      "claude-code": [`PreToolUse:Bash ${nativeCommand("no-git-add-all")}`],
    });
  });

  it("goes back to the bash command when the binary is gone, so no hook is lost", async () => {
    binaryFound(false);
    const manifest = settingsWith(nativeCommand("no-git-add-all"));

    await syncHooks({ quiet: true });

    expect(writtenCommands("/.claude/settings.json")).toEqual(["my-own-check.sh", bashCommand("no-git-add-all")]);
    expect(manifest.managedHookIdsByAgent).toEqual({
      "claude-code": [`PreToolUse:Bash ${bashCommand("no-git-add-all")}`],
    });
  });

  it("writes nothing when the settings file already runs the binary", async () => {
    binaryFound(true);
    settingsWith(nativeCommand("no-git-add-all"));

    await syncHooks({ quiet: true });

    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });
});

// ── Hook dispatcher ─────────────────────────────────────────────────────────

describe("syncHooks with the hook dispatcher", () => {
  const DEPLOY = "/home/test/.claude/codeassist/hooks-scripts";
  const bashCommand = (id: string) => `bash ${DEPLOY}/${id}.sh`;
  const dispatchCommand = (...ids: string[]) => `bash ${DEPLOY}/dispatch.sh ${ids.join(" ")}`;
  const manifestHook = (id: string, extra: Partial<ManagedHook> = {}): ManagedHook => ({
    event: "PreToolUse",
    matcher: "Bash",
    type: "command",
    command: bashCommand(id),
    timeout: 15,
    source: "agentbrew-hooks-manifest",
    ...extra,
  });

  function writtenGroups(
    suffix: string,
  ): Array<{ matcher: string; hooks: Array<{ command: string; timeout?: number }> }> {
    const call = mockWriteFileSync.mock.calls.find(([path]) => String(path).endsWith(suffix));
    if (!call) throw new Error(`sync wrote no file that ends in ${suffix}`);
    return JSON.parse(String(call[1])).hooks.PreToolUse;
  }

  function stateWith(agents: string[], manifestHooks: ManagedHook[]): void {
    mockLoadState.mockReturnValue({
      mcpServers: [],
      agents: agents.map((name) => ({ name, detected: true })),
      hooks: [],
    } as never);
    mockLoadManagedHooks.mockReturnValueOnce({ managed: manifestHooks, resolved: { hooks: [] } } as never);
  }

  beforeEach(() => {
    vi.stubEnv("AGENTBREW_HOOK_DISPATCH", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("writes one command per event and matcher for Claude Code, and one per check for Codex", async () => {
    stateWith(
      ["claude-code", "codex"],
      [manifestHook("no-git-add-all"), manifestHook("no-commit-no-verify"), manifestHook("poll-loop-hint")],
    );
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    expect(writtenGroups("/.claude/settings.json")).toEqual([
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: dispatchCommand("no-git-add-all", "no-commit-no-verify", "poll-loop-hint"),
            timeout: 45,
          },
        ],
      },
    ]);
    expect(writtenGroups("/.codex/hooks.json")[0].hooks.map((item) => item.command)).toEqual([
      bashCommand("no-git-add-all"),
      bashCommand("no-commit-no-verify"),
      bashCommand("poll-loop-hint"),
    ]);
  });

  it("replaces the per-check commands of an earlier sync and keeps the person's own hook", async () => {
    const old = [bashCommand("no-git-add-all"), bashCommand("no-commit-no-verify")];
    mockExistsSync.mockImplementation((path) => String(path).endsWith("/.claude/settings.json"));
    mockReadFileSync.mockReturnValue(
      JSON.stringify({
        permissions: { defaultMode: "bypassPermissions" },
        skipAutoPermissionPrompt: true,
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: "my-own-check.sh" },
                ...old.map((command) => ({ type: "command", command, timeout: 15 })),
              ],
            },
          ],
        },
      }),
    );
    const manifest: Record<string, unknown> = {
      hashes: {},
      managedHookKeys: ["PreToolUse:Bash"],
      managedHookKeysByAgent: { "claude-code": ["PreToolUse:Bash"] },
      managedHookIdsByAgent: { "claude-code": old.map((command) => `PreToolUse:Bash ${command}`) },
    };
    mockLoadManifest.mockReturnValue(manifest as never);
    stateWith(["claude-code"], [manifestHook("no-git-add-all"), manifestHook("no-commit-no-verify")]);

    await syncHooks({ quiet: true });

    expect(writtenGroups("/.claude/settings.json")[0].hooks.map((item) => item.command)).toEqual([
      "my-own-check.sh",
      dispatchCommand("no-git-add-all", "no-commit-no-verify"),
    ]);
    expect(manifest.managedHookIdsByAgent).toEqual({
      "claude-code": [`PreToolUse:Bash ${dispatchCommand("no-git-add-all", "no-commit-no-verify")}`],
    });
  });

  it("writes the per-check commands when the setting is off", async () => {
    vi.stubEnv("AGENTBREW_HOOK_DISPATCH", "0");
    stateWith(["claude-code"], [manifestHook("no-git-add-all"), manifestHook("no-commit-no-verify")]);
    mockLoadManifest.mockReturnValue({ hashes: {}, managedHookKeys: [] } as never);
    mockExistsSync.mockReturnValue(false);

    await syncHooks({ quiet: true });

    expect(writtenGroups("/.claude/settings.json")[0].hooks.map((item) => item.command)).toEqual([
      bashCommand("no-git-add-all"),
      bashCommand("no-commit-no-verify"),
    ]);
  });
});

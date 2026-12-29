import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { filterHooksForTarget, toClaudeHooksConfig } from "../sync/hooks-sync.js";
import { withDispatcher } from "./dispatch.js";

import {
  loadManagedHooksFromManifest,
  loadManifestFile,
  manifestEntryToManagedHook,
  olderCliHint,
  resolveManifest,
} from "./manifest.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentbrew-hook-manifest-"));
  tempDirs.push(dir);
  return dir;
}

function writeManifest(path: string, body: string): void {
  const lines = body.replace(/^\n/u, "").replace(/\s+$/u, "\n").split("\n");
  const indents = lines.filter((line) => line.trim()).map((line) => line.match(/^\s*/u)?.[0].length ?? 0);
  const minIndent = Math.min(...indents);
  writeFileSync(path, lines.map((line) => line.slice(minIndent)).join("\n"), "utf-8");
}

function writeCanonical(root: string, body: string): void {
  const hooksDir = join(root, "hooks");
  mkdirSync(hooksDir, { recursive: true });
  writeManifest(join(hooksDir, "manifest.yaml"), body);
}

// What a script must contain to emit each manifest verdict. A Stop hook blocks
// with `{"decision":"block"}` on stdout; a UserPromptSubmit or SessionStart
// warn hook may add context instead of a stderr line (docs/hook-protocol.md).
const VERDICT_EMITTERS: Record<string, RegExp> = {
  block: /\bverdict_(?:stop_)?block\b|"decision"\s*:\s*"block"|decision:\s*"block"/u,
  warn: /\bverdict_warn\b|additionalContext|systemMessage/u,
  mutate: /\bverdict_mutate\b/u,
};

/** Hooks whose script cannot emit the declared verdict, as "id: reason". */
function mismatchedVerdicts(
  hooks: { id: string; verdict: string; script: string }[],
  scriptOf: (script: string) => string,
): string[] {
  return hooks.flatMap((hook) => {
    const text = scriptOf(hook.script);
    if (hook.verdict === "allow") {
      const loud = /\bverdict_(block|warn|mutate)\b/u.exec(text);
      return loud ? [`${hook.id}: declares allow but calls ${loud[0]}`] : [];
    }
    const emitter = VERDICT_EMITTERS[hook.verdict];
    return emitter?.test(text) ? [] : [`${hook.id}: declares ${hook.verdict} but never emits it`];
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Hooks that encode one maintainer's workflow. They ship off; a machine opts
// in through the overlay `enabled:` list (the owner's dotfiles do this).
const OWNER_WORKFLOW_HOOK_IDS = [
  "banned-items",
  "start-refused-caught",
  "code-no-timestamps",
  "selectors-pure",
  "tests-adapt-to-production",
  "skill-names-user-facing-verbs",
  "async-human-comms-blocks",
  "jira-no-grandchildren",
  "gdoc-comment-preservation",
  "gdoc-surgical-edit-only",
  "perf-task-review",
  "always-on-watch-stop",
  "closeout-before-stop",
  "retry-failed-before-stop",
  "no-home-crawl",
  "owner-text-warnings",
  "owner-text-warnings-stop",
  "git-script-guard",
  "review-ask-reminder",
  "reset-watch",
  "judge-plain-language-stop",
  "judge-ask-full-context",
  "judge-draft-as-user-mcp",
];

describe("usage-tip retirement", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  function enabledRetirementFixture() {
    const root = tempRoot();
    const overlayPath = join(root, "overlay.yaml");
    writeManifest(overlayPath, "version: 1\nenabled: [usage-tip, gh-pr-body-attribution]\nhooks: []\n");
    return { root, ...loadManagedHooksFromManifest(repoRoot, join(root, "deployed"), { overlayPath }) };
  }

  it("does not register the retired Claude Stop hook even when previously enabled", () => {
    const { managed } = enabledRetirementFixture();
    const config = toClaudeHooksConfig(filterHooksForTarget(managed, "claude-code"));
    const retired =
      config.Stop?.flatMap((group) => group.hooks).filter((hook) => hook.command?.endsWith("/usage-tip.sh")) ?? [];
    expect(retired).toHaveLength(0);
    expect(managed.some((hook) => hook.command?.endsWith("/usage-tip.sh"))).toBe(false);
    expect(managed.some((hook) => hook.command?.endsWith("/gh-pr-body-attribution.sh"))).toBe(true);
  });

  it("keeps Codex free of the retired registration", () => {
    const { managed } = enabledRetirementFixture();
    expect(
      filterHooksForTarget(managed, "codex").filter((hook) => hook.command?.endsWith("/usage-tip.sh")),
    ).toHaveLength(0);
  });

  it("does not offer the retired built-in hook", () => {
    const manifest = loadManifestFile(join(repoRoot, "hooks", "manifest.yaml"));
    expect(manifest?.hooks.filter((hook) => hook.id === "usage-tip")).toEqual([]);
  });

  it("emits no long-session notice from resolved hooks on synthetic transcript data", () => {
    const { root, resolved } = enabledRetirementFixture();
    const transcript = join(root, "synthetic-transcript.jsonl");
    const catalog = join(root, "synthetic-catalog.tsv");
    const sentinel = "SYNTHETIC_RETIRED_USAGE_NOTICE";
    writeFileSync(
      transcript,
      `${Array.from({ length: 401 }, (_, i) => JSON.stringify({ type: "user", message: { content: `Synthetic fixture activity without any private data ${i}` } })).join("\n")}\n`,
    );
    writeFileSync(catalog, `fixture-retired-long\tlong\t-\t${sentinel}\n`);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      USAGE_TIPS_DIR: join(root, "tip-log"),
      USAGE_TIPS_FILE: catalog,
      HOOK_DECISIONS_LOG: join(root, "decisions.jsonl"),
    };
    delete env.BASH_ENV;
    delete env.ENV;
    const emitted: string[] = [];
    let dispatches = 0;
    for (const hook of resolved.hooks.filter((entry) => entry.id === "usage-tip")) {
      dispatches++;
      const output = spawnSync("/bin/bash", [join(repoRoot, "hooks", hook.script)], {
        env,
        input: JSON.stringify({ session_id: "fixture-retired-session", transcript_path: transcript }),
        encoding: "utf8",
      });
      expect(output.error).toBeUndefined();
      expect(output.status).toBe(0);
      if (output.stdout.trim()) emitted.push(JSON.parse(output.stdout).systemMessage);
    }
    expect(emitted.filter((message) => message.includes(sentinel))).toHaveLength(0);
    expect(dispatches).toBe(0);
  });
});

describe("loadManifestFile", () => {
  it("parses a valid v1 manifest with target agents", () => {
    const root = tempRoot();
    const path = join(root, "manifest.yaml");
    writeManifest(
      path,
      `
      version: 1
      hooks:
        - id: no-timestamps
          description: No timestamp comments in code
          event: PreToolUse
          matcher: Write|Edit
          script: checks/no-timestamps.sh
          tier: deterministic
          verdict: block
          agents: ["claude-code"]
      `,
    );

    const manifest = loadManifestFile(path);

    expect(manifest?.hooks[0].id).toBe("no-timestamps");
    expect(manifest?.hooks[0].agents).toEqual(["claude-code"]);
  });

  it("rejects unsupported events", () => {
    const root = tempRoot();
    const path = join(root, "manifest.yaml");
    writeManifest(
      path,
      `
      version: 1
      hooks:
        - id: bad-event
          description: Bad event
          event: BeforeToolUse
          script: checks/bad.sh
          tier: deterministic
          verdict: block
      `,
    );

    expect(() => loadManifestFile(path)).toThrow(/event 'BeforeToolUse'/u);
  });

  it("rejects invalid agents and disabled lists", () => {
    const root = tempRoot();
    const path = join(root, "manifest.yaml");
    writeManifest(
      path,
      `
      version: 1
      disabled: [valid, 123]
      hooks: []
      `,
    );
    expect(() => loadManifestFile(path)).toThrow(/disabled field/u);

    writeManifest(
      path,
      `
      version: 1
      hooks:
        - id: bad-agents
          description: Bad agents
          event: PreToolUse
          script: checks/bad.sh
          tier: deterministic
          verdict: block
          agents: claude-code
      `,
    );
    expect(() => loadManifestFile(path)).toThrow(/agents must be an array/u);
  });

  it("accepts the local-judge tier and rejects the retired verifier tier", () => {
    const root = tempRoot();
    const path = join(root, "manifest.yaml");
    writeManifest(
      path,
      `
      version: 1
      hooks:
        - id: local-check
          description: Local model check
          event: Stop
          script: checks/local-check.sh
          tier: local-judge
          verdict: warn
      `,
    );
    expect(loadManifestFile(path)?.hooks[0].tier).toBe("local-judge");

    writeFileSync(path, readFileSync(path, "utf-8").replace("tier: local-judge", "tier: verifier"));
    expect(() => loadManifestFile(path)).toThrow(/tier 'verifier' must be deterministic or local-judge/u);
  });

  it("gives the update step when a manifest value is newer than the CLI (#2648)", () => {
    const root = tempRoot();
    const path = join(root, "manifest.yaml");
    writeManifest(
      path,
      `
      version: 1
      hooks:
        - id: newer-check
          description: A tier from a later release
          event: Stop
          script: checks/newer-check.sh
          tier: future-tier
          verdict: warn
      `,
    );
    expect(() => loadManifestFile(path)).toThrow(
      /tier 'future-tier' must be .*older than this manifest.*update your Agentbrew source checkout/su,
    );

    writeManifest(path, "version: 2\nhooks: []");
    expect(() => loadManifestFile(path)).toThrow(/unsupported version 2.*older than this manifest/su);
  });

  it("names the update step for each kind of CLI install", () => {
    const checkout = tempRoot();
    mkdirSync(join(checkout, ".git"));
    const standalone = tempRoot();

    expect(olderCliHint(join(checkout, "hooks", "manifest.yaml"), checkout)).toContain(
      `run \`(cd ${checkout} && npm run build)\``,
    );
    expect(olderCliHint(join(standalone, "manifest.yaml"), checkout)).toContain(
      `run \`(cd ${checkout} && git pull --ff-only && npm run build)\``,
    );
    expect(olderCliHint(join(checkout, "manifest.yaml"), standalone)).toContain(`CLI at ${standalone}`);
    expect(olderCliHint(join(checkout, "manifest.yaml"), standalone)).toContain("reinstall Agentbrew");
    expect(olderCliHint(join(checkout, "manifest.yaml"), null)).toContain("update your Agentbrew source checkout");
  });

  it("rejects an invalid enabled list and a non-boolean defaultEnabled", () => {
    const root = tempRoot();
    const path = join(root, "manifest.yaml");
    writeManifest(
      path,
      `
      version: 1
      enabled: [valid, ""]
      hooks: []
      `,
    );
    expect(() => loadManifestFile(path)).toThrow(/enabled field/u);

    writeManifest(
      path,
      `
      version: 1
      hooks:
        - id: bad-default
          description: Bad default
          event: PreToolUse
          script: checks/bad.sh
          tier: deterministic
          verdict: block
          defaultEnabled: "no"
      `,
    );
    expect(() => loadManifestFile(path)).toThrow(/defaultEnabled must be a boolean/u);
  });

  it("rejects a non-boolean async and accepts PostToolUseFailure", () => {
    const root = tempRoot();
    const path = join(root, "manifest.yaml");
    writeManifest(
      path,
      `
      version: 1
      hooks:
        - id: failure-hook
          description: Failure hook
          event: PostToolUseFailure
          script: checks/failure.sh
          tier: deterministic
          verdict: warn
          async: "yes"
      `,
    );

    expect(() => loadManifestFile(path)).toThrow(/async must be a boolean/u);
    writeFileSync(path, readFileSync(path, "utf-8").replace('async: "yes"', "async: true"));
    expect(loadManifestFile(path)?.hooks[0]).toMatchObject({ event: "PostToolUseFailure", async: true });
  });
});

describe("resolveManifest", () => {
  it("applies overlay disables, replacements, and additions", () => {
    const root = tempRoot();
    const overlay = join(root, "overlay.yaml");
    writeCanonical(
      root,
      `
      version: 1
      hooks:
        - id: first
          description: First canonical
          event: PreToolUse
          script: checks/first.sh
          tier: deterministic
          verdict: block
        - id: second
          description: Second canonical
          event: Stop
          script: checks/second.sh
          tier: deterministic
          verdict: warn
      `,
    );
    writeManifest(
      overlay,
      `
      version: 1
      disabled: [second]
      hooks:
        - id: first
          description: First override
          event: PostToolUse
          script: checks/first-overlay.sh
          tier: deterministic
          verdict: warn
        - id: third
          description: Third overlay
          event: UserPromptSubmit
          script: checks/third.sh
          tier: deterministic
          verdict: warn
      `,
    );

    const resolvedManifest = resolveManifest(root, { overlayPath: overlay });

    expect(resolvedManifest.hooks.map((hook) => hook.id)).toEqual(["first", "third"]);
    expect(resolvedManifest.hooks[0].description).toBe("First override");
    expect(resolvedManifest.overrides).toEqual(["first"]);
    expect(resolvedManifest.disabledByOverlay).toEqual(["second"]);
  });

  it("keeps defaultEnabled: false hooks unwired until the overlay enables them", () => {
    const root = tempRoot();
    const overlay = join(root, "overlay.yaml");
    writeCanonical(
      root,
      `
      version: 1
      hooks:
        - id: always-on
          description: Default hook
          event: PreToolUse
          matcher: Bash
          script: checks/always-on.sh
          tier: deterministic
          verdict: block
        - id: opt-in
          description: Opt-in hook
          event: PreToolUse
          matcher: Bash
          script: checks/opt-in.sh
          tier: deterministic
          verdict: block
          defaultEnabled: false
        - id: opt-in-disabled
          description: Opt-in hook the overlay also disables
          event: PreToolUse
          matcher: Bash
          script: checks/opt-in-disabled.sh
          tier: deterministic
          verdict: block
          defaultEnabled: false
      `,
    );
    const commands = (managed: { command?: string }[]) => managed.map((hook) => hook.command);

    const noOverlay = loadManagedHooksFromManifest(root, "/deploy", { overlayPath: join(root, "missing.yaml") });
    // Every script still deploys, so an overlay `enabled:` entry only has to wire it.
    expect(noOverlay.resolved.hooks.map((hook) => hook.id)).toEqual(["always-on", "opt-in", "opt-in-disabled"]);
    expect(noOverlay.resolved.offByDefault).toEqual(["opt-in", "opt-in-disabled"]);
    expect(noOverlay.resolved.enabledByOverlay).toEqual([]);
    expect(commands(noOverlay.managed)).toEqual(["bash /deploy/always-on.sh"]);

    writeManifest(
      overlay,
      `
      version: 1
      enabled: [opt-in, opt-in-disabled]
      disabled: [opt-in-disabled]
      hooks: []
      `,
    );
    const withOverlay = loadManagedHooksFromManifest(root, "/deploy", { overlayPath: overlay });
    expect(withOverlay.resolved.enabledByOverlay).toEqual(["opt-in", "opt-in-disabled"]);
    expect(withOverlay.resolved.offByDefault).toEqual([]);
    // `disabled:` wins over `enabled:`.
    expect(commands(withOverlay.managed)).toEqual(["bash /deploy/always-on.sh", "bash /deploy/opt-in.sh"]);
  });
});

describe("loadManagedHooksFromManifest failures (#1911)", () => {
  it("throws when requireCanonical is set and the canonical manifest is missing", () => {
    const root = tempRoot();
    const overlay = join(root, "no-overlay.yaml");
    expect(() =>
      loadManagedHooksFromManifest(root, "/deploy", { overlayPath: overlay, requireCanonical: true }),
    ).toThrow(/hook manifest: .*manifest\.yaml not found/u);
    // Without the option a missing canonical manifest still reads as empty.
    expect(loadManagedHooksFromManifest(root, "/deploy", { overlayPath: overlay }).managed).toEqual([]);
  });

  it("throws on an overlay entry with an invalid event", () => {
    const root = tempRoot();
    const overlay = join(root, "overlay.yaml");
    writeCanonical(
      root,
      `
      version: 1
      hooks:
        - id: guard
          description: Guard
          event: PreToolUse
          script: checks/guard.sh
          tier: deterministic
          verdict: block
      `,
    );
    writeManifest(
      overlay,
      `
      version: 1
      hooks:
        - id: typo
          description: Typo in event
          event: PretoolUse
          script: checks/typo.sh
          tier: deterministic
          verdict: warn
      `,
    );
    expect(() =>
      loadManagedHooksFromManifest(root, "/deploy", { overlayPath: overlay, requireCanonical: true }),
    ).toThrow(/event 'PretoolUse'/u);
  });
});

describe("manifestEntryToManagedHook", () => {
  it("maps script metadata to a command hook while preserving target agents", () => {
    const managed = manifestEntryToManagedHook(
      {
        id: "verify-before-completion",
        description: "Verify before completion",
        event: "Stop",
        script: "checks/verify-before-completion.sh",
        tier: "deterministic",
        verdict: "warn",
        agents: ["claude-code"],
      },
      "/tmp/deployed-hooks",
    );

    expect(managed).toEqual({
      event: "Stop",
      matcher: undefined,
      type: "command",
      command: "bash /tmp/deployed-hooks/verify-before-completion.sh",
      timeout: 15,
      agents: ["claude-code"],
      source: "agentbrew-hooks-manifest",
    });
  });
});

describe("canonical hook manifest", () => {
  it("parses the repo manifest and exposes the golden-path hook", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { managed, resolved: resolvedManifest } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
    });
    const golden = resolvedManifest.hooks.find((hook) => hook.id === "code-no-timestamps");
    const verifyBeforeCompletion = resolvedManifest.hooks.find((hook) => hook.id === "verify-before-completion");
    const managedGolden = managed.find((hook) => hook.command?.includes("code-no-timestamps.sh"));
    const managedVerifyBeforeCompletion = managed.find((hook) => hook.command?.includes("verify-before-completion.sh"));
    const memorySessionEnd = resolvedManifest.hooks.find((hook) => hook.id === "memory-sync-projects-session-end");
    const managedMemorySessionEnd = managed.find((hook) =>
      hook.command?.includes("memory-sync-projects-session-end.sh"),
    );

    expect(golden?.event).toBe("PreToolUse");
    expect(golden?.matcher).toBe("Write|Edit");
    expect(golden?.agents).toEqual(["claude-code"]);
    expect(verifyBeforeCompletion?.agents).toEqual(["claude-code"]);
    // code-no-timestamps is an owner-workflow hook: parsed, but off by default.
    expect(resolvedManifest.offByDefault).toContain("code-no-timestamps");
    expect(managedGolden).toBeUndefined();
    expect(managedVerifyBeforeCompletion?.agents).toEqual(["claude-code"]);
    expect(resolvedManifest.hooks.find((hook) => hook.id === "context-budget-measure")).toMatchObject({
      event: "SessionStart",
      script: "checks/context-budget-measure.sh",
      tier: "deterministic",
      verdict: "warn",
      agents: ["claude-code"],
    });
    // Opt-in (defaultEnabled: false): the script deploys, but sync does not wire it.
    expect(managed.find((hook) => hook.command?.includes("context-budget-measure.sh"))).toBeUndefined();
    expect(memorySessionEnd).toMatchObject({
      event: "SessionEnd",
      script: "checks/memory-sync-projects-session-end.sh",
      tier: "deterministic",
      verdict: "allow",
      bypassEnvVar: "HOOK_BYPASS_MEMORY_SYNC_PROJECTS",
      agents: ["claude-code"],
    });
    expect(managedMemorySessionEnd?.event).toBe("SessionEnd");
    expect(managedMemorySessionEnd?.agents).toEqual(["claude-code"]);
  });

  it("ships the PreToolUse:Bash hooks, context-budget-measure, and owner-workflow hooks as opt-in", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { managed, resolved: resolvedManifest } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
    });
    const bashHookIds = resolvedManifest.hooks
      .filter((hook) => hook.event === "PreToolUse" && hook.matcher === "Bash")
      .map((hook) => hook.id);

    expect(bashHookIds).toHaveLength(29);
    expect(bashHookIds).not.toContain("git-commit-conventional");
    expect(bashHookIds).toContain("no-destructive-commands");
    expect(bashHookIds).toContain("no-shell-xtrace");
    expect(bashHookIds).toContain("gh-pr-body-file-shared-tmp");
    expect(bashHookIds).toContain("judge-draft-as-user");
    // Its own process, so its 10 s deadline ends before the hook timeout.
    expect(resolvedManifest.hooks.find((hook) => hook.id === "pr-merge-review-record")).toMatchObject({
      isolate: true,
    });
    expect([...resolvedManifest.offByDefault].sort()).toEqual(
      [
        ...bashHookIds,
        "context-budget-measure",
        "issue-work-machine-label",
        "skill-scoped-limits",
        ...OWNER_WORKFLOW_HOOK_IDS,
      ].sort(),
    );
    expect(resolvedManifest.hooks.find((hook) => hook.id === "skill-scoped-limits")).toMatchObject({
      event: "PreToolUse",
      matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|AskUserQuestion",
      verdict: "block",
      agents: ["claude-code"],
    });
    expect(managed.find((hook) => hook.command?.includes("skill-scoped-limits.sh"))).toBeUndefined();
    expect(managed.filter((hook) => hook.matcher === "Bash")).toEqual([]);
    expect(resolvedManifest.hooks.find((hook) => hook.id === "tasks-md-lint-on-edit")).toMatchObject({
      event: "PostToolUse",
      matcher: "Write|Edit",
      verdict: "block",
      agents: ["claude-code"],
    });
  });

  it.each(["claude-code", "codex"])("wires startup project context for %s unless disabled", (agent) => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const overlayPath = join(tempRoot(), "overlay.yaml");
    const deployDir = "/tmp/deployed-hooks";
    const startupContextHooks = () => {
      const { managed } = loadManagedHooksFromManifest(repoRoot, deployDir, { overlayPath });
      const dispatched = withDispatcher(agent, filterHooksForTarget(managed, agent), {
        deployDir,
        binary: null,
        enabled: true,
      });
      const config = toClaudeHooksConfig(dispatched);
      return (config.SessionStart ?? []).flatMap((group) =>
        group.hooks.filter((hook) => hook.command?.includes("session-entry-context")),
      );
    };

    expect(startupContextHooks()).toEqual([
      expect.objectContaining({ command: `bash ${deployDir}/session-entry-context.sh` }),
    ]);

    writeManifest(overlayPath, "version: 1\ndisabled: [session-entry-context]\nhooks: []\n");
    expect(startupContextHooks()).toEqual([]);
  });

  it("wires the task backend guard by default for Claude Code and Codex", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { managed } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
    });
    const usesGuard = (hook: { command?: string }) => hook.command?.endsWith("/tasks-md-backend-guard.sh");
    for (const target of ["claude-code", "codex"]) {
      expect(filterHooksForTarget(managed, target).find(usesGuard)).toMatchObject({
        event: "PreToolUse",
        matcher: "Bash|Write|Edit",
      });
    }
  });

  it("wires the task edit check by default, into Claude Code only", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { managed } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
    });
    const claude = toClaudeHooksConfig(filterHooksForTarget(managed, "claude-code"));
    const groups = claude.PostToolUse?.filter((group) =>
      group.hooks.some((hook) => hook.command?.endsWith("/tasks-md-lint-on-edit.sh")),
    );
    expect(groups).toHaveLength(1);
    expect(groups?.[0]?.matcher).toBe("Write|Edit");
    expect(
      filterHooksForTarget(managed, "codex").some((hook) => hook.command?.endsWith("/tasks-md-lint-on-edit.sh")),
    ).toBe(false);
  });

  it("lets the machine overlay turn the task edit check off", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const overlayPath = join(tempRoot(), "overlay.yaml");
    writeManifest(overlayPath, "version: 1\ndisabled: [tasks-md-lint-on-edit]\nhooks: []\n");
    const { managed } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", { overlayPath });
    expect(managed.some((hook) => hook.command?.endsWith("/tasks-md-lint-on-edit.sh"))).toBe(false);
  });

  it("wires the enabled Git script guard into Claude Code session startup only", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const overlayPath = join(tempRoot(), "overlay.yaml");
    writeManifest(overlayPath, "version: 1\nenabled: [git-script-guard]\nhooks: []\n");
    const { managed } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", { overlayPath });
    const usesGuard = (hook: { command?: string }) => hook.command?.endsWith("/git-script-guard.sh");
    expect(filterHooksForTarget(managed, "claude-code").find(usesGuard)).toMatchObject({ event: "SessionStart" });
    expect(filterHooksForTarget(managed, "codex").find(usesGuard)).toBeUndefined();
  });

  it("wires the opt-in PR readiness check before Claude runs a Bash merge", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const overlayPath = join(tempRoot(), "overlay.yaml");
    const usesGuard = (hook: { command?: string }) => hook.command?.endsWith("/pr-merge-preflight.sh");
    const byDefault = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", { overlayPath });
    expect(byDefault.managed.find(usesGuard)).toBeUndefined();

    writeManifest(overlayPath, "version: 1\nenabled: [pr-merge-preflight]\nhooks: []\n");
    const { managed } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", { overlayPath });
    expect(filterHooksForTarget(managed, "claude-code").filter(usesGuard)).toMatchObject([
      { event: "PreToolUse", matcher: "Bash" },
    ]);
    expect(filterHooksForTarget(managed, "codex").find(usesGuard)).toBeUndefined();
  });

  it("wires the opt-in denylist before Claude runs commands or edits config", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const overlayPath = join(tempRoot(), "overlay.yaml");
    const usesGuard = (hook: { command?: string }) => hook.command?.endsWith("/banned-items.sh");
    const byDefault = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", { overlayPath });
    expect(byDefault.managed.find(usesGuard)).toBeUndefined();

    writeManifest(overlayPath, "version: 1\nenabled: [banned-items]\nhooks: []\n");
    const { managed } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", { overlayPath });
    expect(filterHooksForTarget(managed, "claude-code").filter(usesGuard)).toMatchObject([
      { event: "PreToolUse", matcher: "Bash|Write|Edit" },
    ]);
    expect(filterHooksForTarget(managed, "codex").find(usesGuard)).toBeUndefined();
  });

  it("ships the perf-record hooks on by default, async, for Claude Code only", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { managed, resolved: resolvedManifest } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
    });
    const perf = resolvedManifest.hooks.filter((hook) => hook.script === "checks/perf-record.sh");

    expect(perf.map((hook) => [hook.id, hook.event])).toEqual([
      ["perf-record", "PostToolUse"],
      ["perf-record-failure", "PostToolUseFailure"],
      ["perf-record-turn", "UserPromptSubmit"],
      ["perf-record-attempt", "PreToolUse"],
      ["perf-record-denied", "PermissionDenied"],
    ]);
    for (const hook of perf) {
      expect(hook).toMatchObject({ async: true, agents: ["claude-code"], verdict: "allow" });
      expect(hook.defaultEnabled).toBeUndefined();
      expect(managed.find((m) => m.command === `bash /tmp/deployed-hooks/${hook.id}.sh`)).toMatchObject({
        event: hook.event,
        async: true,
        agents: ["claude-code"],
      });
    }
  });

  it("turns the work-machine label hook on by itself on a corporate machine only (issue 2682)", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const config = tempRoot();
    mkdirSync(join(config, "chezmoi"), { recursive: true });
    vi.stubEnv("XDG_CONFIG_HOME", config);
    for (const corporate of [false, true]) {
      writeFileSync(join(config, "chezmoi", "chezmoi.yaml"), `data:\n  is_enterprise: ${corporate}\n`);
      const { resolved: manifest } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
        overlayPath: join(config, "missing-overlay.yaml"),
      });
      expect(manifest.offByDefault.includes("issue-work-machine-label")).toBe(!corporate);
    }
    vi.unstubAllEnvs();
  });

  it("ships perf-brief on and perf-task-review opt-in, for Claude Code only", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { managed, resolved: resolvedManifest } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
    });

    for (const [id, event, verdict] of [
      ["perf-brief", "SessionStart", "warn"],
      ["perf-task-review", "Stop", "block"],
    ]) {
      expect(resolvedManifest.hooks.find((hook) => hook.id === id)).toMatchObject({
        event,
        verdict,
        script: `checks/${id}.sh`,
        agents: ["claude-code"],
      });
      if (id === "perf-task-review") {
        // The Stop-time review is an owner-workflow hook: opt in via the overlay.
        expect(resolvedManifest.offByDefault).toContain(id);
        expect(managed.find((hook) => hook.command === `bash /tmp/deployed-hooks/${id}.sh`)).toBeUndefined();
        continue;
      }
      expect(resolvedManifest.offByDefault).not.toContain(id);
      expect(managed.find((hook) => hook.command === `bash /tmp/deployed-hooks/${id}.sh`)?.async).toBeUndefined();
    }
  });

  it("reads the declared or default bypass variable unless the manifest says none", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { hooks } = resolveManifest(repoRoot, {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
      requireCanonical: true,
    });
    const missing = [];
    for (const { id, script, bypassEnvVar } of hooks) {
      if (bypassEnvVar === "none") continue;
      const name = bypassEnvVar ?? `HOOK_BYPASS_${id.toUpperCase().replaceAll("-", "_")}`;
      const source = readFileSync(join(repoRoot, "hooks", script), "utf8").replace(/^\s*#.*$/gm, "");
      if (!new RegExp(`\\$\\{?${name}\\b`).test(source)) missing.push(`${id}: ${name}`);
    }
    expect(missing).toEqual([]);
  });

  it("declares a verdict that each script can really emit", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const { resolved: resolvedManifest } = loadManagedHooksFromManifest(repoRoot, "/tmp/deployed-hooks", {
      overlayPath: join(tempRoot(), "missing-overlay.yaml"),
    });
    const scriptOf = (script: string) => readFileSync(join(repoRoot, "hooks", script), "utf8");

    expect(mismatchedVerdicts(resolvedManifest.hooks, scriptOf)).toEqual([]);
    expect(
      mismatchedVerdicts(
        [
          { id: "silent-warn", verdict: "warn", script: "a.sh" },
          { id: "loud-allow", verdict: "allow", script: "b.sh" },
          { id: "real-block", verdict: "block", script: "c.sh" },
        ],
        (script) => ({ "a.sh": "verdict_allow x", "b.sh": "verdict_warn x", "c.sh": "verdict_block x" })[script] ?? "",
      ),
    ).toEqual(["silent-warn: declares warn but never emits it", "loud-allow: declares allow but calls verdict_warn"]);
    for (const id of ["gh-pr-body-attribution", "git-strip-agent-attribution"]) {
      const hook = resolvedManifest.hooks.find((entry) => entry.id === id);
      expect(hook?.verdict, id).toBe("warn");
      expect(scriptOf(hook?.script ?? ""), id).toMatch(/\bverdict_warn\b/);
    }
  });
});

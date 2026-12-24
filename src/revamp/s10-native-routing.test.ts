import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withDispatcher } from "../hooks/dispatch.js";
import { loadManagedHooksFromManifest } from "../hooks/manifest.js";
import { withNativeEntryPoint } from "../hooks/native-entry.js";
import { filterHooksForTarget, toClaudeHooksConfig } from "../sync/hooks-sync.js";
import type { ManagedHook } from "../types.js";

// Revamp story S10 went red on 2026-12-16: its check began to count the
// dotfiles hooks, while the installed agentbrew-hook was too old to run them.
// These tests feed what sync writes for Claude into the story's own check, so
// a hook that sync cannot route through the binary fails here first.
const REPO = join(import.meta.dirname, "..", "..");
const HELPERS = join(REPO, "revamp", "tests", "helpers.bash");
const DOTFILES_HOOKS = [
  ["block-dangerous-git", "Bash"],
  ["require-heavy-run", "Bash"],
  ["block-local-tests", "Bash"],
  ["prepend-endpoint-path", "Bash"],
  ["prepend-endpoint-path", "Shell"],
  ["prepend-endpoint-path", "Task"],
  ["block-tasks-md-edit", "Edit|Write|MultiEdit"],
  ["session-endpoint-path", "*"],
];
const roots: string[] = [];
const CURRENT = "agentbrew-hook run-dotfiles <id> agentbrew-hook run-group <id>...";

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A home whose `bin` holds only jq, so no installed agentbrew-hook is on the story's PATH. */
function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), "revamp-s10-"));
  roots.push(home);
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, "bin"));
  const jq = spawnSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(jq, join(home, "bin", "jq"));
  return home;
}

/** A stand-in binary whose `--help` lists the given usage line, as sync probes it. */
function hookBinary(home: string, usage: string): string {
  const path = join(home, "bin", "agentbrew-hook");
  const body = `case "$1" in --help) echo "  ${usage}" ;; bench) echo '{"median_ms": 1}' ;; esac\n`;
  writeFileSync(path, `#!/bin/bash\n${body}`, { mode: 0o755 });
  return path;
}

/** Every hook sync manages for Claude on the owner's Mac: the real manifest and the dotfiles hooks. */
function claudeHooks(home: string, extra: ManagedHook[] = []): { deployDir: string; hooks: ManagedHook[] } {
  const deployDir = join(home, ".claude", "codeassist", "hooks-scripts");
  const dotfiles = DOTFILES_HOOKS.map(
    ([id, matcher]): ManagedHook => ({
      event: matcher === "*" ? "SessionStart" : "PreToolUse",
      matcher,
      type: "command",
      command: `~/.config/dotfiles/hooks/${id}.sh`,
      source: "agentfile",
    }),
  );
  const { managed } = loadManagedHooksFromManifest(REPO, deployDir, { requireCanonical: true });
  return { deployDir, hooks: filterHooksForTarget([...managed, ...dotfiles, ...extra], "claude-code") };
}

/** Write the settings as sync does, then run the story's own check on them. */
function storyS10(home: string, hooks: ManagedHook[], deployDir: string, binary: string | null) {
  const grouped = withDispatcher("claude-code", hooks, { binary, deployDir, enabled: true });
  const routed = withNativeEntryPoint("claude-code", grouped, { binary, deployDir });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: toClaudeHooksConfig(routed) }));
  const script = 'source "$1"; claude_hook_counts; story_S10';
  // No BASH_ENV or ENV: a host start-up file must not put another agentbrew-hook on PATH.
  const env = { PATH: `${join(home, "bin")}${delimiter}/usr/bin${delimiter}/bin`, HOME: home, REVAMP_HOME: home };
  const result = spawnSync("bash", ["-c", script, "s10", HELPERS], { encoding: "utf8", env });
  const [total, native, dotfiles, deploy, otherForms, bashGroups, groups] = result.stdout
    .trim()
    .split("\t")
    .map(Number);
  const counts = { total, native, dotfiles, deploy, otherForms, bashGroups, groups };
  return { ...counts, reason: result.stderr.trim(), commands: routed.length };
}

describe("revamp story S10 and the Claude hook commands sync writes", () => {
  it("counts every manifest hook and every dotfiles hook as native with a current binary", () => {
    const home = scratchHome();
    const { deployDir, hooks } = claudeHooks(home);
    const binary = hookBinary(home, CURRENT);

    const s10 = storyS10(home, hooks, deployDir, binary);

    expect(s10.commands).toBeGreaterThan(DOTFILES_HOOKS.length);
    expect(s10).toMatchObject({ total: s10.commands, native: s10.commands, dotfiles: 0, deploy: 0, otherForms: 0 });
    expect(s10.groups).toBeGreaterThan(0);
    expect(s10.bashGroups).toBe(0);
    expect(s10.reason).toBe("");
  });

  it("counts the dispatcher groups of a binary from before run-group against native coverage", () => {
    const home = scratchHome();
    const { deployDir, hooks } = claudeHooks(home);
    const binary = hookBinary(home, "agentbrew-hook run-dotfiles <id>");

    const s10 = storyS10(home, hooks, deployDir, binary);

    expect(s10.bashGroups).toBeGreaterThan(0);
    expect(s10.native).toBe(s10.commands - s10.bashGroups);
    expect(s10.reason).toContain(`dispatcher groups started by bash: ${s10.bashGroups}`);
  });

  it("reports the 2026-12-16 regression: a binary from before run-dotfiles leaves the dotfiles hooks direct", () => {
    const home = scratchHome();
    const { deployDir, hooks } = claudeHooks(home);
    const binary = hookBinary(home, "agentbrew-hook run <id>");

    const s10 = storyS10(home, hooks, deployDir, binary);

    expect(s10).toMatchObject({ total: s10.commands, dotfiles: DOTFILES_HOOKS.length, deploy: 0, otherForms: 0 });
    expect(s10.native).toBe(s10.commands - DOTFILES_HOOKS.length - s10.bashGroups);
    const direct = DOTFILES_HOOKS.length + s10.bashGroups;
    expect(s10.reason).toContain(`RED: ${direct} of ${s10.commands} eligible Claude hook commands`);
    expect(s10.reason).toContain("agentbrew-hook on PATH has no run-dotfiles: run brew upgrade");
  });

  it("counts every script as direct when there is no binary", () => {
    const home = scratchHome();
    const { deployDir, hooks } = claudeHooks(home);

    const s10 = storyS10(home, hooks, deployDir, null);

    expect(s10).toMatchObject({ total: s10.commands, native: 0, dotfiles: DOTFILES_HOOKS.length });
    expect(s10.deploy).toBe(s10.commands - DOTFILES_HOOKS.length - s10.bashGroups);
    expect(s10.reason).toContain("agentbrew-hook is not on PATH");
  });

  it("counts a new hook that sync cannot route against native coverage", () => {
    const home = scratchHome();
    const unrouted: ManagedHook = {
      event: "PreToolUse",
      matcher: "Bash",
      type: "command",
      command: "bash ~/.config/dotfiles/hooks/new-check.sh",
      source: "agentfile",
    };
    const { deployDir, hooks } = claudeHooks(home, [unrouted]);
    const binary = hookBinary(home, CURRENT);

    const s10 = storyS10(home, hooks, deployDir, binary);

    expect(s10).toMatchObject({ total: s10.commands, native: s10.commands - 1, dotfiles: 1 });
    expect(s10.reason).toContain(`RED: 1 of ${s10.commands} eligible Claude hook commands`);
  });
});

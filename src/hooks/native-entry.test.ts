import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { managedHookIdsForConfig, mergeHooksConfig } from "../sync/hooks-sync.js";
import type { ManagedHook } from "../types.js";
import { defaultDeployDir, deployHookScripts } from "./deploy.js";
import { loadManagedHooksFromManifest, manifestEntryToManagedHook } from "./manifest.js";
import { deployedHookId, findNativeHookBinary, nativeHookCommand, withNativeEntryPoint } from "./native-entry.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const DEPLOY = "/home/me/.claude/codeassist/hooks-scripts";
const BINARY = "/opt/homebrew/bin/agentbrew-hook";

const hook = (command: string, extra: Partial<ManagedHook> = {}): ManagedHook => ({
  event: "PreToolUse",
  matcher: "Bash",
  type: "command",
  command,
  source: "agentbrew-hooks-manifest",
  ...extra,
});

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "agentbrew-native-entry-"));
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

function executable(dir: string, name: string, body = "exit 0\n"): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/bash\n${body}`, { mode: 0o755 });
  return path;
}

describe("findNativeHookBinary", () => {
  it("finds the binary on PATH and gives its full path", () => {
    const path = executable(join(scratch, "bin"), "agentbrew-hook");
    expect(findNativeHookBinary({ PATH: `${join(scratch, "empty")}${delimiter}${join(scratch, "bin")}` })).toBe(path);
  });

  it("gives nothing when PATH has no binary, or only a file that cannot run", () => {
    mkdirSync(join(scratch, "bin"));
    writeFileSync(join(scratch, "bin", "agentbrew-hook"), "", { mode: 0o644 });
    expect(findNativeHookBinary({ PATH: join(scratch, "bin") })).toBeUndefined();
    expect(findNativeHookBinary({})).toBeUndefined();
  });

  it("gives nothing for a binary in a relative PATH folder", () => {
    const cwd = process.cwd();
    executable(join(scratch, "bin"), "agentbrew-hook");
    process.chdir(scratch);
    try {
      expect(findNativeHookBinary({ PATH: "bin" })).toBeUndefined();
    } finally {
      process.chdir(cwd);
    }
  });

  it("lets AGENTBREW_HOOK_BIN name the binary, or turn it off with an empty value", () => {
    const onPath = executable(join(scratch, "bin"), "agentbrew-hook");
    const other = executable(join(scratch, "other"), "my-hook");
    const PATH = join(scratch, "bin");
    expect(findNativeHookBinary({ PATH })).toBe(onPath);
    expect(findNativeHookBinary({ PATH, AGENTBREW_HOOK_BIN: other })).toBe(other);
    expect(findNativeHookBinary({ PATH, AGENTBREW_HOOK_BIN: "" })).toBeUndefined();
    expect(findNativeHookBinary({ PATH, AGENTBREW_HOOK_BIN: join(scratch, "missing") })).toBeUndefined();
  });

  it("is off in every test file, so tests never use the developer's binary", () => {
    expect(process.env.AGENTBREW_HOOK_BIN).toBe("");
    expect(findNativeHookBinary()).toBeUndefined();
  });
});

describe("deployedHookId", () => {
  it("reads the id from a bash command on a script in the deploy folder", () => {
    expect(deployedHookId(`bash ${DEPLOY}/no-git-add-all.sh`, DEPLOY)).toBe("no-git-add-all");
    expect(deployedHookId(`bash ${DEPLOY}/perf_record.sh`, `${DEPLOY}/`)).toBe("perf_record");
  });

  it.each([
    ["a script path with no bash", `${DEPLOY}/no-git-add-all.sh`],
    ["a script in another folder", "bash /home/me/.config/dotfiles/hooks/block-dangerous-git.sh"],
    ["a script in a sub-folder", `bash ${DEPLOY}/lib/helper.sh`],
    ["a command with arguments", `bash ${DEPLOY}/no-git-add-all.sh --strict`],
    ["a command behind a wrapper", `wrapper.sh bash ${DEPLOY}/no-git-add-all.sh`],
    ["an id the binary refuses", `bash ${DEPLOY}/-x.sh`],
    ["a file that is not a .sh script", `bash ${DEPLOY}/no-git-add-all.py`],
    ["an inline shell command", 'if [ -n "$HOME" ]; then exit 0; fi'],
  ])("gives no id for %s", (_name, command) => {
    expect(deployedHookId(command, DEPLOY)).toBeUndefined();
  });
});

describe("nativeHookCommand", () => {
  it("runs the hook id through the binary", () => {
    expect(nativeHookCommand(BINARY, "no-git-add-all")).toBe(`${BINARY} run no-git-add-all`);
  });

  it("quotes a binary path that a shell would split", () => {
    expect(nativeHookCommand("/Users/a b/it's/agentbrew-hook", "x")).toBe("'/Users/a b/it'\\''s/agentbrew-hook' run x");
  });
});

describe("withNativeEntryPoint", () => {
  const options = { binary: BINARY, deployDir: DEPLOY };
  const deployed = hook(`bash ${DEPLOY}/no-git-add-all.sh`, { timeout: 15, async: true });

  it("moves a deployed-script command to the binary and keeps every other field", () => {
    expect(withNativeEntryPoint("claude-code", [deployed], options)).toEqual([
      { ...deployed, command: `${BINARY} run no-git-add-all` },
    ]);
  });

  it("routes direct dotfiles registrations by ID only when the binary supports them", () => {
    const binary = executable(
      scratch,
      "agentbrew-hook",
      'test "$1" = --help && echo "  agentbrew-hook run-dotfiles <id>"\n',
    );
    const registrations = [
      ["block-dangerous-git", "Bash"],
      ["require-heavy-run", "Bash"],
      ["block-local-tests", "Bash"],
      ["prepend-endpoint-path", "Bash"],
      ["prepend-endpoint-path", "Shell"],
      ["prepend-endpoint-path", "Task"],
      ["block-tasks-md-edit", "Edit|Write|MultiEdit"],
      ["session-endpoint-path", "*"],
    ];
    const hooks = registrations.map(([id, matcher], i) =>
      hook(`${i ? "~" : process.env.HOME}/.config/dotfiles/hooks/${id}.sh`, {
        source: "agentfile",
        matcher,
        event: matcher === "*" ? "SessionStart" : "PreToolUse",
      }),
    );
    expect(withNativeEntryPoint("claude-code", hooks, { binary })).toEqual(
      hooks.map((item, i) => ({ ...item, command: `${binary} run-dotfiles ${registrations[i][0]}` })),
    );
    expect(withNativeEntryPoint("codex", hooks, { binary })).toBe(hooks);
    const others = ["../escape.sh", "x.sh --arg", "x.sh;echo hi", "nested/x.sh"].map((name) =>
      hook(`~/.config/dotfiles/hooks/${name}`),
    );
    expect(withNativeEntryPoint("claude-code", others, { binary })).toEqual(others);
    executable(scratch, "agentbrew-hook", "echo old-version\n");
    const onDotfilesFallback = vi.fn();
    expect(withNativeEntryPoint("claude-code", hooks, { binary, onDotfilesFallback })).toEqual(hooks);
    expect(onDotfilesFallback).toHaveBeenCalledExactlyOnceWith("claude-code", binary);
  });

  it("keeps bash commands when there is no binary, so no hook is lost", () => {
    const hooks = [deployed];
    expect(withNativeEntryPoint("claude-code", hooks, { binary: null, deployDir: DEPLOY })).toBe(hooks);
    // No binary given: it looks one up, and tests have none.
    expect(withNativeEntryPoint("claude-code", hooks, { deployDir: DEPLOY })).toBe(hooks);
  });

  it("keeps bash commands for Codex, where a changed hook needs a new trust review", () => {
    const hooks = [deployed];
    expect(withNativeEntryPoint("codex", hooks, options)).toBe(hooks);
  });

  it("leaves commands the binary cannot start, and prompt hooks, as they are", () => {
    const others: ManagedHook[] = [
      hook("/home/me/.config/dotfiles/hooks/block-dangerous-git.sh", { source: "agentfile" }),
      hook('if [ -n "$HOME" ]; then exit 0; fi', { source: "agentfile" }),
      { event: "Stop", type: "prompt", prompt: `bash ${DEPLOY}/x.sh`, source: "agentfile" },
    ];
    expect(withNativeEntryPoint("claude-code", others, options)).toEqual(others);
  });
});

describe("a hook run through the native command", () => {
  // A stand-in with the binary's contract (docs/hook-protocol.md "Native entry
  // point"). rust/agentbrew-hook/tests/parity.rs checks the real binary.
  const STAND_IN = 'exec bash "$HOME/.claude/codeassist/hooks-scripts/$2.sh"\n';
  // Built here so this file holds no dated comment of its own.
  const datedComment = `// ${["2026", "05", "27"].join("-")} sample`;

  function run(command: string, input: object) {
    const result = spawnSync("/bin/sh", ["-c", command], {
      cwd: scratch,
      env: { ...process.env, HOOK_DECISIONS_LOG: join(scratch, "decisions.jsonl") },
      input: JSON.stringify(input),
      encoding: "utf8",
      timeout: 20_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it.each([
    ["allows", "export const sample = 1;", 0],
    ["blocks", `${datedComment}\nexport const sample = 1;`, 2],
  ])("%s exactly as the bash command does", (_name, content, status) => {
    const deployDir = defaultDeployDir();
    // The hook is off by default, so take it from the full list, as sync does for its script.
    const { resolved } = loadManagedHooksFromManifest(repoRoot, deployDir);
    deployHookScripts({ repoRoot, deployDir, entries: resolved.hooks, skipSyntaxCheck: true });
    const entry = resolved.hooks.find((candidate) => candidate.id === "code-no-timestamps");
    if (!entry) throw new Error("the manifest has no code-no-timestamps hook");
    const bashHook = manifestEntryToManagedHook(entry, deployDir);
    const bashCommand = bashHook.command ?? "";
    const binary = executable(join(scratch, "bin"), "agentbrew-hook", STAND_IN);
    const nativeCommand = withNativeEntryPoint("claude-code", [bashHook], { binary })[0].command ?? "";
    expect(nativeCommand).toBe(nativeHookCommand(binary, "code-no-timestamps"));

    const input = {
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: join(scratch, "sample.ts"), content },
    };
    const viaBash = run(bashCommand, input);
    expect(viaBash.status).toBe(status);
    expect(run(nativeCommand, input)).toEqual(viaBash);
  });
});

describe("a home path with a space", () => {
  const spaced = "/Volumes/My Disk/jane/.claude/codeassist/hooks-scripts";
  const entry = { id: "no-git-add-all", event: "PreToolUse", matcher: "Bash" } as never;

  it("writes a command that runs the script", () => {
    const dir = join(scratch, "My Disk", "hooks-scripts");
    executable(dir, "no-git-add-all.sh", "echo ran\n");
    const { command } = manifestEntryToManagedHook(entry, dir);
    expect(spawnSync("bash", ["-c", command ?? ""], { encoding: "utf8" }).stdout).toBe("ran\n");
  });

  it("reads the id back from the quoted command", () => {
    const { command } = manifestEntryToManagedHook(entry, spaced);
    expect(command).toBe(`bash '${spaced}/no-git-add-all.sh'`);
    expect(deployedHookId(command ?? "", spaced)).toBe("no-git-add-all");
  });

  it.each([
    ["with hook ids in the manifest", true],
    ["with a manifest that records keys only", false],
  ])("an upgrade from the unquoted command leaves one entry, %s", (_name, withIds) => {
    const config = (command: string) => ({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command" as const, command }] }],
    });
    const before = config(`bash ${spaced}/no-git-add-all.sh`);
    const after = config(manifestEntryToManagedHook(entry, spaced).command ?? "");
    const { managedKeys } = mergeHooksConfig({}, before, new Set());
    const previousManagedIds = withIds ? new Set(managedHookIdsForConfig(before)) : undefined;

    const { merged } = mergeHooksConfig(before, after, new Set(managedKeys), { previousManagedIds, deployDir: spaced });

    expect(merged.PreToolUse?.flatMap((group) => group.hooks.map((item) => item.command))).toEqual([
      `bash '${spaced}/no-git-add-all.sh'`,
    ]);
  });
});

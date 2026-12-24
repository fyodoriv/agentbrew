import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ManagedHook } from "../types.js";
import { dispatchCommand, dispatchedIds, dispatcherEnabled, withDispatcher } from "./dispatch.js";

const DEPLOY = "/home/me/.claude/codeassist/hooks-scripts";
const BINARY = "/opt/homebrew/bin/agentbrew-hook";

const hook = (id: string, extra: Partial<ManagedHook> = {}): ManagedHook => ({
  event: "PreToolUse",
  matcher: "Bash",
  type: "command",
  command: `bash ${DEPLOY}/${id}.sh`,
  timeout: 15,
  source: "agentbrew-hooks-manifest",
  ...extra,
});

const options = { deployDir: DEPLOY, binary: null, enabled: true };

describe("withDispatcher", () => {
  it("groups the checks of one event and matcher into one command, in order", () => {
    const result = withDispatcher("claude-code", [hook("a"), hook("b"), hook("c")], options);
    expect(result).toHaveLength(1);
    expect(result[0].command).toBe(`bash ${DEPLOY}/dispatch.sh a b c`);
    expect(result[0]).toMatchObject({ event: "PreToolUse", matcher: "Bash", type: "command" });
  });

  it("scales the timeout with the group size, up to MAX_TIMEOUT_FACTOR", () => {
    expect(withDispatcher("claude-code", [hook("a"), hook("b")], options)[0].timeout).toBe(30);
    const many = ["a", "b", "c", "d", "e", "f"].map((id) => hook(id));
    expect(withDispatcher("claude-code", many, options)[0].timeout).toBe(60);
  });

  it("puts the group where its first check was and leaves other hooks in place", () => {
    const own: ManagedHook = { ...hook("x"), command: "my-own-check.sh", source: "user" };
    const write = hook("w", { event: "PreToolUse", matcher: "Write|Edit" });
    const result = withDispatcher("claude-code", [own, hook("a"), write, hook("b")], options);
    expect(result.map((h) => h.command)).toEqual(["my-own-check.sh", `bash ${DEPLOY}/dispatch.sh a b`, write.command]);
  });

  it("keeps separate groups for each event, matcher and timeout", () => {
    const hooks = [
      hook("a"),
      hook("b"),
      hook("c", { matcher: "Write" }),
      hook("d", { matcher: "Write" }),
      hook("e", { event: "PostToolUse" }),
      hook("f", { event: "PostToolUse" }),
      hook("g", { timeout: 30 }),
      hook("h", { timeout: 30 }),
    ];
    expect(withDispatcher("claude-code", hooks, options).map((h) => h.command)).toEqual([
      `bash ${DEPLOY}/dispatch.sh a b`,
      `bash ${DEPLOY}/dispatch.sh c d`,
      `bash ${DEPLOY}/dispatch.sh e f`,
      `bash ${DEPLOY}/dispatch.sh g h`,
    ]);
  });

  it("runs a check that is listed twice once", () => {
    const result = withDispatcher("claude-code", [hook("a"), hook("b"), hook("a")], options);
    expect(result.map((h) => h.command)).toEqual([`bash ${DEPLOY}/dispatch.sh a b`]);
  });

  it("leaves a group of one check as it is", () => {
    const hooks = [hook("a")];
    expect(withDispatcher("claude-code", hooks, options)).toEqual(hooks);
  });

  it("leaves out checks with a control field, an isolate flag, or another command form", () => {
    const keep = [
      hook("async", { async: true }),
      hook("iso", { isolate: true }),
      hook("cond", { if: "Bash(git *)" }),
      hook("once", { once: true }),
      { ...hook("wrapped"), command: `wrapper.sh bash ${DEPLOY}/wrapped.sh` },
      { ...hook("prompt"), type: "prompt" as const, command: undefined, prompt: "check it" },
    ];
    const result = withDispatcher("claude-code", [...keep, hook("a"), hook("b")], options);
    expect(result.slice(0, keep.length)).toEqual(keep);
    expect(result.at(-1)?.command).toBe(`bash ${DEPLOY}/dispatch.sh a b`);
  });

  it("leaves other agents and a disabled dispatcher unchanged", () => {
    const hooks = [hook("a"), hook("b")];
    expect(withDispatcher("codex", hooks, options)).toEqual(hooks);
    expect(withDispatcher("claude-code", hooks, { ...options, enabled: false })).toEqual(hooks);
  });

  it("asks the native binary first when there is one", () => {
    const result = withDispatcher("claude-code", [hook("a"), hook("b")], { ...options, binary: BINARY });
    expect(result[0].command).toBe(`bash ${DEPLOY}/dispatch.sh --front ${BINARY} a b`);
  });

  it("does not use a binary path that needs shell quoting", () => {
    const result = withDispatcher("claude-code", [hook("a"), hook("b")], {
      ...options,
      binary: "/odd path/agentbrew-hook",
    });
    expect(result[0].command).toBe(`bash ${DEPLOY}/dispatch.sh a b`);
  });
});

describe("dispatchedIds", () => {
  it("reads back the ids of a command that dispatchCommand wrote", () => {
    for (const binary of [undefined, BINARY]) {
      expect(dispatchedIds(dispatchCommand(DEPLOY, ["a", "b-c", "d_e"], binary), DEPLOY)).toEqual(["a", "b-c", "d_e"]);
    }
  });

  it("gives nothing for any other command", () => {
    expect(dispatchedIds(`bash ${DEPLOY}/a.sh`, DEPLOY)).toBeUndefined();
    expect(dispatchedIds("my-own-check.sh", DEPLOY)).toBeUndefined();
    expect(dispatchedIds(`bash ${DEPLOY}/dispatch.sh `, DEPLOY)).toBeUndefined();
    expect(dispatchedIds(`bash ${DEPLOY}/dispatch.sh a`, "/elsewhere")).toBeUndefined();
  });
});

describe("dispatcherEnabled", () => {
  it("is on by default, off by the setting, and the env var wins over the setting", () => {
    expect(dispatcherEnabled({}, undefined)).toBe(true);
    expect(dispatcherEnabled({}, { hookDispatcher: "on" })).toBe(true);
    expect(dispatcherEnabled({}, { hookDispatcher: "off" })).toBe(false);
    expect(dispatcherEnabled({ AGENTBREW_HOOK_DISPATCH: "0" }, { hookDispatcher: "on" })).toBe(false);
    expect(dispatcherEnabled({ AGENTBREW_HOOK_DISPATCH: "1" }, { hookDispatcher: "off" })).toBe(true);
  });
});

/** A stand-in binary whose `--help` lists the given usage line. */
function helpBinary(usage: string): string {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-bin-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agentbrew-hook");
  writeFileSync(path, `#!/bin/sh\necho '  ${usage}'\n`, { mode: 0o755 });
  return path;
}

describe("native group runner", () => {
  const command = (binary: string) =>
    withDispatcher("claude-code", [hook("a"), hook("b")], { ...options, binary })[0].command;

  it("writes run-group for a binary that lists it", () => {
    const binary = helpBinary("agentbrew-hook run-group <id>...");
    expect(command(binary)).toBe(`${binary} run-group a b`);
  });

  it("keeps the bash dispatcher for an older binary, which would skip every check", () => {
    const binary = helpBinary("agentbrew-hook run <id>");
    expect(command(binary)).toBe(`bash ${DEPLOY}/dispatch.sh --front ${binary} a b`);
  });

  it("reads the check ids of a run-group command, and of no other binary command", () => {
    expect(dispatchedIds(`${BINARY} run-group a b`, DEPLOY)).toEqual(["a", "b"]);
    expect(dispatchedIds(`${BINARY} run a`, DEPLOY)).toBeUndefined();
    expect(dispatchedIds(`${BINARY} run-group`, DEPLOY)).toBeUndefined();
    expect(dispatchedIds("/usr/bin/other run-group a", DEPLOY)).toBeUndefined();
  });
});

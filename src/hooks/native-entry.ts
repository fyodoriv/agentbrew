/**
 * Native entry point for hook commands: `agentbrew-hook run <id>` in place of
 * `bash <scripts folder>/<id>.sh`. The binary starts that same script, so the
 * verdict does not change. Contract: docs/hook-protocol.md "Native entry point".
 *
 * Sync and the drift check both build their hook list here, so they always
 * agree on the command form. No module-scope state.
 */

import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, join } from "node:path";
import { findExecutable } from "../core/agent-runtime.js";
import type { ManagedHook } from "../types.js";
import { expandHome } from "../utils.js";
import { defaultDeployDir } from "./deploy.js";

const BINARY_NAME = "agentbrew-hook";

/** A path uses that binary; an empty value keeps `bash` commands. Tests set it. */
const BINARY_ENV = "AGENTBREW_HOOK_BIN";

/** Agents whose hook commands move to the binary. Codex stays on `bash`
 *  commands: each changed definition needs a new trust review there. */
const NATIVE_ENTRY_AGENTS = new Set(["claude-code"]);

/** Same rule as `is_hook_id` in rust/agentbrew-hook/src/main.rs. */
const HOOK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;

const SHELL_SAFE = /^[A-Za-z0-9_/.+@:-]+$/u;

/** The full path of the `agentbrew-hook` binary to run hooks with, or undefined when there is none. */
export function findNativeHookBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const override = env[BINARY_ENV];
  const found =
    override === undefined
      ? findExecutable(BINARY_NAME, env.PATH ?? "")
      : override !== "" && findExecutable(basename(override), dirname(override));
  // A relative PATH folder would give a command that depends on the hook's working folder.
  return found && isAbsolute(found) ? found : undefined;
}

/** The command that runs deployed hook `id`. A folder with a space is quoted. */
export function deployedScriptCommand(deployDir: string, id: string): string {
  return `bash ${shellWord(join(deployDir, `${id}.sh`))}`;
}

/** The hook id when `command` is exactly {@link deployedScriptCommand}, the one
 *  form that `agentbrew-hook run <id>` starts. */
export function deployedHookId(command: string, deployDir: string): string | undefined {
  const id = /\/([^/']+)\.sh'?$/u.exec(command)?.[1];
  if (!id || !HOOK_ID.test(id)) return undefined;
  return command === deployedScriptCommand(deployDir, id) ? id : undefined;
}

function scriptId(command: string, prefix: string): string | undefined {
  if (!command.startsWith(prefix) || !command.endsWith(".sh")) return undefined;
  const id = command.slice(prefix.length, -".sh".length);
  return HOOK_ID.test(id) ? id : undefined;
}

/** Match only direct calls. An explicit interpreter or arguments must survive unchanged. */
function dotfilesHookId(command: string): string | undefined {
  return scriptId(expandHome(command), expandHome("~/.config/dotfiles/hooks/"));
}

/** True when `--help` of the binary lists `usage`. An older binary would reject
 *  a command it does not list, and so skip the guard. */
export function binaryLists(binary: string, usage: string): boolean {
  const result = spawnSync(binary, ["--help"], { encoding: "utf8", timeout: 1000, maxBuffer: 16384 });
  return result.status === 0 && result.stdout.includes(usage);
}

export function shellWord(value: string): string {
  return SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** The command that runs hook `id` through the binary at `binary`. */
export function nativeHookCommand(binary: string, id: string): string {
  return `${shellWord(binary)} run ${id}`;
}

export interface NativeEntryOptions {
  /** The binary to use. Omit it to look on `PATH`; pass `null` for none. */
  binary?: string | null;
  /** The folder the binary reads scripts from. Default: the deploy folder. */
  deployDir?: string;
  /** Report a direct dotfiles fallback once per probe, outside repairable drift. */
  onDotfilesFallback?: (agent: string, binary: string) => void;
}

/**
 * The hooks for one agent, with each supported command moved to the
 * binary. Without a binary, and for other agents, the hooks come back
 * unchanged, so a machine without `agentbrew-hook` keeps every hook.
 */
export function withNativeEntryPoint(
  agentName: string,
  hooks: ManagedHook[],
  options: NativeEntryOptions = {},
): ManagedHook[] {
  if (!NATIVE_ENTRY_AGENTS.has(agentName)) return hooks;
  const binary = options.binary === undefined ? findNativeHookBinary() : options.binary;
  if (!binary) return hooks;
  const deployDir = options.deployDir ?? defaultDeployDir();
  let dotfilesSupported: boolean | undefined;
  return hooks.map((hook) => {
    if (hook.type !== "command" || !hook.command) return hook;
    const id = deployedHookId(hook.command, deployDir);
    if (id !== undefined) return { ...hook, command: nativeHookCommand(binary, id) };
    const dotfilesId = dotfilesHookId(hook.command);
    if (dotfilesId === undefined) return hook;
    if (dotfilesSupported === undefined) {
      dotfilesSupported = binaryLists(binary, "agentbrew-hook run-dotfiles <id>");
      if (!dotfilesSupported) options.onDotfilesFallback?.(agentName, binary);
    }
    return dotfilesSupported ? { ...hook, command: `${shellWord(binary)} run-dotfiles ${dotfilesId}` } : hook;
  });
}

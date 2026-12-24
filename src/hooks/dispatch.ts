/**
 * Hook dispatcher wiring: one Claude Code hook command per event and matcher.
 *
 * Each Bash tool call used to start one hook process per check. The script
 * `hooks/dispatch.sh` (deployed as `<deploy dir>/dispatch.sh`) reads the event
 * once and runs every check of one group in one process. This module turns
 * the deployed-script hooks of a group into that one command. A binary that
 * has `run-group` gets `<binary> run-group <id>...`: it starts the script only
 * for a check it cannot answer. Contract: docs/hook-protocol.md "Hook
 * dispatcher" and "Native group runner". No module-scope state.
 *
 * Sync and the drift check both call `withDispatcher`, so they agree on the
 * command form, as they do for the native entry point (native-entry.ts).
 */

import { basename, join } from "node:path";
import { loadState } from "../state.js";
import type { AgentBrewState, ManagedHook } from "../types.js";
import { DISPATCHER_SCRIPT, defaultDeployDir } from "./deploy.js";
import { binaryLists, deployedHookId, findNativeHookBinary, shellWord } from "./native-entry.js";

/** Env override of the `hookDispatcher` setting: `0` off, `1` on. Tests set it to `0`. */
const DISPATCH_ENV = "AGENTBREW_HOOK_DISPATCH";

/** Agents whose hook commands move to the dispatcher. Codex stays on one command per check:
 *  each changed definition needs a new trust review there. */
const DISPATCH_AGENTS = new Set(["claude-code"]);

/** Each check in a group may need its own time; a group gets this many checks' worth, at most. */
const MAX_TIMEOUT_FACTOR = 4;

const DEFAULT_MATCHER = "*";

/** True unless `AGENTBREW_HOOK_DISPATCH=0` or `hookDispatcher: off` in state.yaml. */
export function dispatcherEnabled(
  env: NodeJS.ProcessEnv = process.env,
  state: Pick<AgentBrewState, "hookDispatcher"> | undefined = loadState(),
): boolean {
  const override = env[DISPATCH_ENV];
  if (override === "0") return false;
  if (override === "1") return true;
  return state?.hookDispatcher !== "off";
}

/** The command that runs the checks `ids`, in order, through the dispatcher.
 *  `binary` must be a path that needs no shell quoting. With `runGroup` the
 *  binary runs the group itself and starts the dispatcher when it has to. */
export function dispatchCommand(deployDir: string, ids: string[], binary?: string, runGroup = false): string {
  if (binary && runGroup) return `${binary} run-group ${ids.join(" ")}`;
  const front = binary ? `--front ${binary} ` : "";
  return `bash ${shellWord(join(deployDir, DISPATCHER_SCRIPT))} ${front}${ids.join(" ")}`;
}

/** The check ids a dispatcher command runs, or undefined when `command` is not one. */
export function dispatchedIds(command: string, deployDir: string): string[] | undefined {
  const ids = scriptGroupIds(command, deployDir) ?? nativeGroupIds(command);
  return ids && ids.length > 0 && ids.every((id) => id !== "") ? ids : undefined;
}

function scriptGroupIds(command: string, deployDir: string): string[] | undefined {
  const prefix = `bash ${shellWord(join(deployDir, DISPATCHER_SCRIPT))} `;
  if (!command.startsWith(prefix)) return undefined;
  const words = command.slice(prefix.length).split(" ");
  return words[0] === "--front" ? words.slice(2) : words;
}

function nativeGroupIds(command: string): string[] | undefined {
  const [binary, verb, ...ids] = command.split(" ");
  return verb === "run-group" && basename(binary) === "agentbrew-hook" ? ids : undefined;
}

export interface DispatchOptions {
  /** The folder the scripts are deployed to. Default: the deploy folder. */
  deployDir?: string;
  /** The `agentbrew-hook` binary for `--front`. Omit it to look on `PATH`; pass `null` for none. */
  binary?: string | null;
  /** Turn the dispatcher on or off. Default: {@link dispatcherEnabled}. */
  enabled?: boolean;
}

/** A hook that may join a group: a plain `bash <deploy dir>/<id>.sh` command and no control field. */
function groupableId(hook: ManagedHook, deployDir: string): string | undefined {
  if (hook.type !== "command" || !hook.command || hook.isolate) return undefined;
  if (hook.async || hook.asyncRewake || hook.once || hook.if !== undefined || hook.statusMessage !== undefined) {
    return undefined;
  }
  return deployedHookId(hook.command, deployDir);
}

function groupKey(hook: ManagedHook): string {
  return `${hook.event}\0${hook.matcher ?? DEFAULT_MATCHER}\0${hook.timeout ?? ""}`;
}

/**
 * The hooks for one agent, with the checks of each event, matcher and timeout
 * moved into one dispatcher command. The group takes the place of its first
 * check, and the checks keep their order. A check that appears twice runs once.
 * A group of one check, a check with a control field (`async`, `if`, `once`),
 * an `isolate` check and every other command stay as they are, so the native
 * entry point still handles them. For other agents, or with the dispatcher
 * off, the hooks come back unchanged.
 */
export function withDispatcher(agentName: string, hooks: ManagedHook[], options: DispatchOptions = {}): ManagedHook[] {
  if (!DISPATCH_AGENTS.has(agentName)) return hooks;
  if (!(options.enabled ?? dispatcherEnabled())) return hooks;
  const deployDir = options.deployDir ?? defaultDeployDir();
  const found = options.binary === undefined ? findNativeHookBinary() : options.binary;
  // A path that needs shell quoting stays out: dispatchedIds reads plain words.
  const binary = found && shellWord(found) === found ? found : undefined;
  let runGroup: boolean | undefined;
  const supportsRunGroup = () => {
    runGroup ??= binary !== undefined && binaryLists(binary, "agentbrew-hook run-group <id>...");
    return runGroup;
  };

  const groups = collectGroups(hooks, deployDir);
  const emitted = new Set<string>();
  const result: ManagedHook[] = [];
  for (const hook of hooks) {
    const key = groupKey(hook);
    const group = groupableId(hook, deployDir) === undefined ? undefined : groups.get(key);
    if (!group || group.ids.length < 2) {
      result.push(hook);
    } else if (!emitted.has(key)) {
      emitted.add(key);
      result.push(groupHook(group, deployDir, binary, supportsRunGroup()));
    }
  }
  return result;
}

interface Group {
  ids: string[];
  first: ManagedHook;
}

/** The checks of each event, matcher and timeout, in order, without repeats. */
function collectGroups(hooks: ManagedHook[], deployDir: string): Map<string, Group> {
  const groups = new Map<string, Group>();
  for (const hook of hooks) {
    const id = groupableId(hook, deployDir);
    if (id === undefined) continue;
    const group = groups.get(groupKey(hook)) ?? { ids: [], first: hook };
    if (!group.ids.includes(id)) group.ids.push(id);
    groups.set(groupKey(hook), group);
  }
  return groups;
}

/** The one hook that stands for a group: its first check's fields, the dispatcher command. */
function groupHook(group: Group, deployDir: string, binary: string | undefined, runGroup: boolean): ManagedHook {
  const { first } = group;
  const hook: ManagedHook = { ...first, command: dispatchCommand(deployDir, group.ids, binary, runGroup) };
  if (first.timeout !== undefined) hook.timeout = first.timeout * Math.min(group.ids.length, MAX_TIMEOUT_FACTOR);
  return hook;
}

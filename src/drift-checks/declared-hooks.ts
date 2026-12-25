/**
 * The hooks a project or global Agentfile declares that are not installed, with
 * the folder of the Agentfile that declares each (#2782). `agentbrew status` names them: a
 * missing safety hook must not be silent. Read-only.
 */

import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { loadAgentfile } from "../agentfile.js";
import { liveStateHooks, standardAgentfilePath } from "../agentfile-hooks.js";
import { logSkipped } from "../core/logger.js";
import { defaultDeployDir } from "../hooks/deploy.js";
import { dispatchedIds } from "../hooks/dispatch.js";
import { deployedHookId, withNativeEntryPoint } from "../hooks/native-entry.js";
import { loadState } from "../state.js";
import { filterHooksForTarget } from "../sync/hooks-sync.js";
import { linkedWorktreeToSkip } from "../sync/linked-worktree.js";
import { AGENT_DEFINITIONS, type AgentConfig, type ManagedHook } from "../types.js";
import { isHookPresent, readHooksForAgent, readSettingsFromFile, resolveHooksFilePath } from "./hooks.js";

export interface MissingDeclaredHook {
  event: string;
  matcher: string;
  command: string;
  folder: string;
  /** False for a hook only the Agentfile in the current folder names: no sync has recorded it. */
  synced: boolean;
  /** The detected agents whose hooks file lacks it. */
  agents: string[];
}

/** State hooks with a folder, plus what the Agentfile in `cwd` declares before its first sync. */
function declaredHooks(cwd: string): Array<ManagedHook & { synced: boolean }> {
  const state = loadState();
  const known = liveStateHooks(state?.hooks ?? [])
    .filter((hook) => hook.declaredBy)
    .map((hook) => ({ ...hook, synced: true }));
  if (linkedWorktreeToSkip(cwd, () => state)) return known;
  const file = standardAgentfilePath(cwd);
  const local = (loadAgentfile(cwd)?.hooks ?? []).map((entry): ManagedHook & { synced: boolean } => ({
    synced: false,
    ...entry,
    type: entry.type ?? (entry.prompt ? "prompt" : "command"),
    source: "agentfile",
    declaredBy: [file],
  }));
  return [...known, ...local];
}

/** True when the agent's hooks file holds the hook, alone or inside a dispatcher command. */
function isInstalled(agent: Omit<AgentConfig, "detected">, hook: ManagedHook): boolean {
  const path = resolveHooksFilePath(agent);
  if (!existsSync(path)) return false;
  const groups = readHooksForAgent(readSettingsFromFile(path), agent)[hook.event];
  const [native] = withNativeEntryPoint(agent.name, [hook]);
  if (isHookPresent(groups, hook) || isHookPresent(groups, native)) return true;
  const deployDir = defaultDeployDir();
  const id = deployedHookId(hook.command ?? "", deployDir);
  if (id === undefined) return false;
  return (groups ?? []).some((g) => g.commands.some((command) => dispatchedIds(command, deployDir)?.includes(id)));
}

export function missingDeclaredHooks(cwd = process.cwd()): MissingDeclaredHook[] {
  try {
    const detected = new Set((loadState()?.agents ?? []).filter((a) => a.detected).map((a) => a.name));
    const agents = AGENT_DEFINITIONS.filter((agent) => agent.hooksFile && detected.has(agent.name));
    const missing = new Map<string, MissingDeclaredHook>();
    for (const hook of declaredHooks(cwd)) {
      const names = agents
        .filter((agent) => filterHooksForTarget([hook], agent.name).length > 0 && !isInstalled(agent, hook))
        .map((agent) => agent.name);
      if (names.length === 0) continue;
      const matcher = hook.matcher ?? "*";
      const command = hook.command ?? hook.prompt ?? "";
      for (const owner of hook.declaredBy ?? []) {
        const folder = dirname(owner);
        const key = JSON.stringify([folder, hook.event, matcher, command]);
        // State hooks come first, so a recorded one keeps `synced`.
        if (missing.has(key)) continue;
        const synced = hook.synced;
        missing.set(key, { event: hook.event, matcher, command, folder, synced, agents: names });
      }
    }
    return [...missing.values()];
  } catch (error) {
    logSkipped("drift/declared-hooks", error);
    return [];
  }
}

/**
 * The hooks a project or global Agentfile declares that are not installed, with
 * the folder that declares each (#2782). `agentbrew status` names them: a
 * missing safety hook must not be silent. Read-only.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadAgentfile } from "../agentfile.js";
import { liveStateHooks } from "../agentfile-hooks.js";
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
  /** The detected agents whose hooks file lacks it. */
  agents: string[];
}

/** State hooks with a folder, plus what the Agentfile in `cwd` declares before its first sync. */
function declaredHooks(cwd: string): ManagedHook[] {
  const state = loadState();
  const known = liveStateHooks(state?.hooks ?? []).filter((hook) => hook.declaredBy);
  if (linkedWorktreeToSkip(cwd, () => state)) return known;
  const folder = resolve(cwd);
  const local = (loadAgentfile(cwd)?.hooks ?? []).map(
    (entry): ManagedHook => ({
      ...entry,
      type: entry.type ?? (entry.prompt ? "prompt" : "command"),
      source: "agentfile",
      declaredBy: [folder],
    }),
  );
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
      for (const folder of hook.declaredBy ?? []) {
        missing.set(JSON.stringify([folder, hook.event, matcher, command]), {
          event: hook.event,
          matcher,
          command,
          folder,
          agents: names,
        });
      }
    }
    return [...missing.values()];
  } catch (error) {
    logSkipped("drift/declared-hooks", error);
    return [];
  }
}

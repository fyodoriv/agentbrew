/**
 * Which folder's Agentfile declares each hook in state (#2782). A sync applies
 * only the global and the current folder's Agentfile, so a hook stays in state
 * until the folder that declares it drops it, or that folder is gone. Pure,
 * apart from the folder check.
 */

import { existsSync } from "node:fs";
import type { ManagedHook } from "./types.js";

/** Everything that makes two declarations the same hook. An absent matcher means "*". */
function declarationId(hook: ManagedHook): string {
  return JSON.stringify([
    hook.event,
    hook.matcher ?? "*",
    hook.type,
    hook.command,
    hook.prompt,
    hook.timeout,
    hook.agents,
    hook.async,
    hook.asyncRewake,
    hook.once,
    hook.if,
    hook.statusMessage,
  ]);
}

/** The state hooks without folders that are gone. A hook with no folder left goes too. */
export function liveStateHooks(hooks: ManagedHook[]): ManagedHook[] {
  return hooks.flatMap((hook) => {
    if (!hook.declaredBy) return [hook];
    const declaredBy = hook.declaredBy.filter((folder) => existsSync(folder));
    if (declaredBy.length === hook.declaredBy.length) return [hook];
    return declaredBy.length > 0 ? [{ ...hook, declaredBy }] : [];
  });
}

interface Declaration {
  wanted: Set<string>;
  folder: string;
  release: boolean;
}

/** One state hook after the declaration: unchanged, with other owners, or `undefined` when dropped. */
function nextHook(hook: ManagedHook, { wanted, folder, release }: Declaration): ManagedHook | undefined {
  if (hook.source !== "agentfile") return hook;
  const owners = hook.declaredBy;
  if (wanted.has(declarationId(hook))) {
    return owners?.includes(folder) ? hook : { ...hook, declaredBy: [...(owners ?? []), folder] };
  }
  if (!release) return hook;
  if (!owners) return wanted.size === 0 ? hook : undefined;
  if (!owners.includes(folder)) return hook;
  const others = owners.filter((owner) => owner !== folder);
  return others.length > 0 ? { ...hook, declaredBy: others } : undefined;
}

/**
 * The state hooks after `folder`'s Agentfile declares `declared`. Hooks of other
 * folders and hooks no Agentfile wrote stay. With `release`, the folder gives up
 * what it no longer declares. A hook from an older agentbrew names no folder: a
 * file that declares hooks replaces those, and the next sync in their folder
 * brings them back with an owner.
 */
export function mergeDeclaredHooks(
  existing: ManagedHook[],
  declared: ManagedHook[],
  folder: string,
  release: boolean,
): ManagedHook[] {
  const declaration = { wanted: new Set(declared.map(declarationId)), folder, release };
  const seen = new Set<string>();
  const result: ManagedHook[] = [];
  for (const hook of liveStateHooks(existing)) {
    const next = nextHook(hook, declaration);
    if (!next) continue;
    const id = declarationId(next);
    if (declaration.wanted.has(id) && seen.has(id)) continue;
    seen.add(id);
    result.push(next);
  }
  for (const hook of declared) {
    const id = declarationId(hook);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({ ...hook, declaredBy: [folder] });
  }
  return result;
}

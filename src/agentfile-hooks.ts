/**
 * Which Agentfile declares each hook in state (#2782). A sync applies only the
 * global and the current folder's Agentfile, so a hook stays in state until the
 * file that declares it drops it, or its folder is gone. Pure, apart from the
 * file and folder checks.
 */

import { dirname } from "node:path";
import { agentfileOwners as hookOwners, isDeletedAgentfile, isLiveOwner } from "./agentfile-owners.js";
import type { ManagedHook } from "./types.js";

export { standardAgentfilePath } from "./agentfile-owners.js";
export { hookOwners };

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

/**
 * The state hooks without owners that are gone: a folder that no longer exists
 * (also on an unmounted disk: the next sync there brings its hooks back), or a
 * deleted Agentfile with its own name. A hook with no owner left goes too.
 */
export function liveStateHooks(hooks: ManagedHook[]): ManagedHook[] {
  return hooks.flatMap((hook) => {
    if (hook.declaredBy === undefined) return [hook];
    const owners = hookOwners(hook);
    if (!owners) {
      const { declaredBy: _unusable, ...rest } = hook;
      return [rest];
    }
    const declaredBy = owners.filter((owner) => isLiveOwner(owner));
    if (declaredBy.length === 0) return [];
    return [{ ...hook, declaredBy }];
  });
}

interface Declaration {
  wanted: Set<string>;
  /** The Agentfile that declares `wanted`, or undefined when none is applied. */
  file: string | undefined;
  /** True for an owner whose old declarations no longer count. */
  releases: (owner: string) => boolean;
  release: boolean;
}

/** One state hook after the declaration: unchanged, with other owners, or `undefined` when dropped. */
function nextHook(hook: ManagedHook, { wanted, file, releases, release }: Declaration): ManagedHook | undefined {
  if (hook.source !== "agentfile") return hook;
  const owners = hook.declaredBy;
  if (file !== undefined && wanted.has(declarationId(hook))) {
    return owners?.includes(file) ? hook : { ...hook, declaredBy: [...(owners ?? []), file] };
  }
  if (!release) return hook;
  if (!owners) return wanted.size === 0 ? hook : undefined;
  const others = owners.filter((owner) => !releases(owner));
  if (others.length === owners.length) return hook;
  return others.length > 0 ? { ...hook, declaredBy: others } : undefined;
}

/**
 * The state hooks after the Agentfile at `file` declares `declared`. Hooks of
 * other Agentfiles and hooks no Agentfile wrote stay. With `release`, `file`
 * gives up what it no longer declares, and so does a deleted standard Agentfile
 * of its folder. A hook from an older agentbrew names no owner: a file that
 * declares hooks replaces those, and the next sync of their Agentfile brings
 * them back with an owner.
 */
export function mergeDeclaredHooks(
  existing: ManagedHook[],
  declared: ManagedHook[],
  file: string,
  release: boolean,
): ManagedHook[] {
  const releases = (owner: string) => owner === file || isDeletedAgentfile(owner, dirname(file));
  const declaration = { wanted: new Set(declared.map(declarationId)), file, releases, release };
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
    result.push({ ...hook, declaredBy: [file] });
  }
  return result;
}

/** The state hooks after the standard Agentfiles of `folder` were deleted. */
export function releaseDeletedAgentfiles(existing: ManagedHook[], folder: string): ManagedHook[] {
  const releases = (owner: string) => isDeletedAgentfile(owner, folder);
  const declaration = { wanted: new Set<string>(), file: undefined, releases, release: true };
  return liveStateHooks(existing).flatMap((hook) => nextHook(hook, declaration) ?? []);
}

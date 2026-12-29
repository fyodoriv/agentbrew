/**
 * Which Agentfile declares each hook in state (#2782). A sync applies only the
 * global and the current folder's Agentfile, so a hook stays in state until the
 * file that declares it drops it, or its folder is gone. Pure, apart from the
 * file and folder checks.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";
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

/** The Agentfiles that declare a hook. `state.yaml` is hand-editable, so a single path as text counts too. */
export function hookOwners(hook: ManagedHook): string[] | undefined {
  const value: unknown = hook.declaredBy;
  const list = Array.isArray(value) ? value : [value];
  const owners = list.filter((owner): owner is string => typeof owner === "string" && isAbsolute(owner));
  return owners.length > 0 ? owners : undefined;
}

/** True when nothing is at `path`. A link without a target is still there. */
function isMissing(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** The real path of a folder, also when its last parts do not exist yet. */
function realFolder(folder: string): string {
  const path = resolve(folder);
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realFolder(parent), basename(path));
  }
}

/** The owner name of the Agentfile at `path`: its name in the real path of its folder. */
export function agentfileOwner(path: string): string {
  return join(realFolder(dirname(path)), basename(path));
}

/** False when the Agentfile behind `owner` can declare nothing any more. */
export function isLiveOwner(owner: string, syncedFolder?: string): boolean {
  const folder = dirname(owner);
  // A `--only` sync records the merged workspace file without writing it, so
  // that file is gone only when its folder is there and the file is not.
  if (basename(owner) === "workspace-Agentfile.yaml" && basename(folder) === "generated") {
    return !(existsSync(folder) && isMissing(owner));
  }
  if (!existsSync(folder)) return false;
  // A standard name is released by a sync in its folder; no sync reads another name again.
  if (AGENTFILE_NAMES.includes(basename(owner))) return !syncedFolder || !isDeletedAgentfile(owner, syncedFolder);
  return !isMissing(owner);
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

/** The Agentfile sync reads in `folder`: the one that exists, else the default name. */
export function standardAgentfilePath(folder: string): string {
  const real = realFolder(folder);
  const paths = AGENTFILE_NAMES.map((name) => join(real, name));
  return paths.find((path) => existsSync(path)) ?? paths[0];
}

/** True for a standard Agentfile name in `folder` that is not there any more. */
export function isDeletedAgentfile(owner: string, folder: string): boolean {
  return dirname(owner) === realFolder(folder) && AGENTFILE_NAMES.includes(basename(owner)) && isMissing(owner);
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

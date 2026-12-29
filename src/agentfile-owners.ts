import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";

/** The Agentfiles that declare a hook or MCP server. `state.yaml` is hand-editable, so a single path as text counts too. */
export function agentfileOwners(entry: { declaredBy?: string[] }): string[] | undefined {
  const value: unknown = entry.declaredBy;
  const list = Array.isArray(value) ? value : [value];
  const owners = list.filter((owner): owner is string => typeof owner === "string" && isAbsolute(owner));
  return owners.length > 0 ? owners : undefined;
}

/** A linked checkout points into Git's worktrees directory. A submodule points into modules. */
export function isWorktreeAgentfile(file: string): boolean {
  const git = join(dirname(file), ".git");
  try {
    if (!lstatSync(git, { throwIfNoEntry: false })?.isFile()) return false;
    return /^gitdir:\s*.+[/\\]worktrees[/\\][^/\\]+$/u.test(readFileSync(git, "utf8").trim());
  } catch {
    return false;
  }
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

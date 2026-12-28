import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";

/**
 * True when `name` is one folder name. Code that joins a name onto a skills or
 * commands folder and deletes the result must check this first: "." is the
 * folder itself and ".." is its parent.
 */
export function isOneFolderName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\\]/.test(name);
}

/** True when the folder that holds `path` is really outside `directory`, through a link. */
export function heldOutside(directory: string, path: string): boolean {
  const way = relative(realpathSync(directory), realpathSync(dirname(path)));
  return way === ".." || way.startsWith(`..${sep}`) || isAbsolute(way);
}

import { realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * True when `name` is one folder name. Code that joins a name onto a skills or
 * commands folder and deletes the result must check this first: "." is the
 * folder itself and ".." is its parent.
 */
export function isOneFolderName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\\]/.test(name);
}

/** Only the exact managed path is ours. A link can point back into project code. */
export function isManagedCopy(directory: string, relativePath: string): boolean {
  return realpathSync(join(directory, relativePath)) === join(realpathSync(directory), relativePath);
}

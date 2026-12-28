/**
 * True when `name` is one folder name. Code that joins a name onto a skills or
 * commands folder and deletes the result must check this first: "." is the
 * folder itself and ".." is its parent.
 */
export function isOneFolderName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\\]/.test(name);
}

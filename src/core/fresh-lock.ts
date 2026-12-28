import { closeSync, fstatSync, lstatSync, openSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Fill a lock that this process has just created. When that first write fails,
 * no work has started under the lock, so take it away again. Left behind, it
 * would have no readable owner and would block every later run.
 */
export function fillFreshLock<T>(fill: () => T, remove: () => void): T {
  try {
    return fill();
  } catch (error) {
    try {
      remove();
    } catch {
      // The first error is the one the person needs.
    }
    throw error;
  }
}

/**
 * Write the owner record into a lock folder that this process has just made.
 * A paused run can wake after another run took the folder over. So a failed
 * write removes only the file that this call made, and only from the same folder.
 */
export function writeFreshOwner(folder: string, record: string): void {
  const folderInode = lstatSync(folder).ino;
  const owner = join(folder, "owner");
  let fileInode: number | undefined;
  fillFreshLock(
    () => {
      const fd = openSync(owner, "wx", 0o600);
      try {
        fileInode = fstatSync(fd).ino;
        writeFileSync(fd, record);
      } finally {
        closeSync(fd);
      }
    },
    () => {
      if (lstatSync(folder).ino !== folderInode) return;
      if (fileInode !== undefined && lstatSync(owner).ino === fileInode) unlinkSync(owner);
      // This fails on a folder that holds the record of another run, which keeps it.
      rmdirSync(folder);
    },
  );
}

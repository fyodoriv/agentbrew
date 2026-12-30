import { renameSync, rmSync } from "node:fs";

/** The caller owns the backup until publication and registration both succeed. */
export function swapDirectory(staged: string, live: string, backup?: string, save?: () => void): void {
  if (backup) renameSync(live, backup);
  let published = false;
  try {
    renameSync(staged, live);
    published = true;
    save?.();
  } catch (error) {
    if (published) rmSync(live, { recursive: true, force: true });
    if (backup) renameSync(backup, live);
    throw error;
  }
}

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const refreshRoot = join(homedir(), ".config", "agentbrew");
export const pending = join(refreshRoot, "refresh-pending");
export const interrupted = "Refresh interrupted. Check refresh-pending and run install <name> --recover-refresh.";
const lock = join(refreshRoot, "skill-writer.lock");
export const busy = `Check ${lock} and configuration permissions, then retry when no refresh is running.`;

/** A refusal whose message tells the user what to repair. */
export class RefreshRefusal extends Error {}

export function warnInterruptedRefresh(command: string, options: Record<string, unknown>): void {
  if (command === "install" && (options.refresh || options.recoverRefresh)) return;
  if (existsSync(pending)) console.warn(`Warning: ${interrupted}`);
}

export function hasPending(): boolean {
  return !!lstatSync(pending, { throwIfNoEntry: false });
}

// The mkdir/rmdir guard from memory/db-guard.ts, scoped to targeted publication or recovery.
// Hold the inode open so cleanup cannot mistake a replacement for our lock.
// Never reclaim a prior invocation's lock from its age or PID.
export function acquireRefreshLock(): () => void {
  const root = statSync(refreshRoot);
  if (root.uid !== process.getuid?.()) throw new Error(busy);
  // Linux with umask 002 makes this folder 0775.
  if (root.mode & 0o022) {
    throw new RefreshRefusal(
      `Group or others can write to ${refreshRoot}. Run chmod g-w,o-w '${refreshRoot}', then retry.`,
    );
  }
  mkdirSync(lock, { mode: 0o700 });
  const fd = openSync(lock, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const held = fstatSync(fd);
  return () => {
    try {
      const current = lstatSync(lock);
      if (held.dev !== current.dev || held.ino !== current.ino) throw new Error(busy);
      rmdirSync(lock);
    } finally {
      closeSync(fd);
    }
  };
}

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const refreshRoot = join(homedir(), ".config", "agentbrew");
export const pending = join(refreshRoot, "refresh-pending");
export const interrupted = "Refresh interrupted. Check refresh-pending and run install <name> --recover-refresh.";
const lock = join(refreshRoot, "skill-writer.lock");
const busy = "Check skill-writer.lock and retry after the active skill writer finishes.";

export function hasPending(): boolean {
  return !!lstatSync(pending, { throwIfNoEntry: false });
}

// The mkdir/rmdir guard from memory/db-guard.ts, scoped to one write.
// Hold the inode open so cleanup cannot mistake a replacement for our lock.
// Never reclaim a prior invocation's lock from its age or PID.
export function acquireSkillWriter(recover = false): () => void {
  mkdirSync(refreshRoot, { recursive: true, mode: 0o700 });
  const root = statSync(refreshRoot);
  if (root.uid !== process.getuid?.() || root.mode & 0o022) throw new Error(busy);
  if (!recover && hasPending()) throw new Error(interrupted);
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    throw new Error(busy);
  }
  const fd = openSync(lock, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const held = fstatSync(fd);
  const release = () => {
    try {
      const current = lstatSync(lock);
      if (held.dev !== current.dev || held.ino !== current.ino) throw new Error(busy);
      rmdirSync(lock);
    } finally {
      closeSync(fd);
    }
  };
  if (!recover && hasPending()) {
    release();
    throw new Error(interrupted);
  }
  return release;
}

export function withSkillWriter<T>(write: () => T, dryRun = false): T {
  if (dryRun) return write();
  const release = acquireSkillWriter();
  try {
    return write();
  } finally {
    release();
  }
}

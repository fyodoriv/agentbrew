import { closeSync, constants, existsSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { tryLockPluginDescriptor } from "../plugins/file-descriptor-lock.js";

export function withCodexConfigLock<T>(path: string, update: () => T): T {
  return withConfigLock(path, update, "Codex settings", 3000);
}

// Writers use the same stable sibling. Atomic replacement
// changes the config inode. Never unlink the lock file while waiters may hold it.
// The kernel releases the process lock when the descriptor closes, even on exit.
export function withConfigLock<T>(path: string, update: () => T, label: string, timeoutMs: number): T {
  mkdirSync(dirname(path), { recursive: true });
  const target = existsSync(path) ? realpathSync(path) : path;
  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(`${target}.agentbrew.lock`, flags, 0o600);
  try {
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = tryLockPluginDescriptor(fd);
      if (status === "locked") return update();
      if (status !== "busy" || Date.now() >= deadline)
        throw new Error(`Cannot lock ${label} for update.`, { cause: status });
      Atomics.wait(pause, 0, 0, 25);
    }
  } finally {
    closeSync(fd);
  }
}

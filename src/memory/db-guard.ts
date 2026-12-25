import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MEMORY_AGENT_LABEL, MEMORY_PINNED_SPEC } from "./constants.js";
import { memoryDbLockPath } from "./paths.js";

/**
 * Keeps two service versions, and two writers during an upgrade, off one
 * database (#2494). A command that opens the database asks here first.
 */

export function memoryPlistPath(): string {
  return join(homedir(), "Library/LaunchAgents", `${MEMORY_AGENT_LABEL}.plist`);
}

/** The `--from` pin in a plist: undefined without a plist, null when it cannot be read. */
export function readMemoryJobPin(plistPath: string): string | null | undefined {
  if (!existsSync(plistPath)) return undefined;
  try {
    const contents = readFileSync(plistPath, "utf-8");
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(contents)?.[1] ?? "";
    const pins = [...args.matchAll(/<string>--from<\/string>\s*<string>([^<]*)<\/string>/gu)];
    return pins.length === 1 ? (pins[0]?.[1] ?? null) : null;
  } catch {
    return null;
  }
}

/** The uv cache of the installed daemon job; undefined while it still uses the shared one. */
export function installedMemoryJobUvCacheDir(): string | undefined {
  const path = memoryPlistPath();
  if (!existsSync(path)) return undefined;
  return /<key>UV_CACHE_DIR<\/key>\s*<string>([^<]*)<\/string>/u.exec(readFileSync(path, "utf-8"))?.[1];
}

/** The package pin of the installed daemon job. */
export function installedMemoryJobPin(): string | null | undefined {
  return readMemoryJobPin(memoryPlistPath());
}

/** Why a command must not open the database with the current pin, or undefined when it may. */
export function memoryDbBlockReason(): string | undefined {
  const pin = installedMemoryJobPin();
  if (pin === undefined || pin === MEMORY_PINNED_SPEC) return undefined;
  return `the memory job does not run ${MEMORY_PINNED_SPEC}, so the database was not opened. Next: run \`agentbrew sync\``;
}

export const MEMORY_DB_BUSY =
  "another memory command or an upgrade is using the database, so it was not opened. Next: try again when it ends";

/** True when a process (or, for a negative ID, a process group) exists. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the database lock: a symlink whose target is the holder's process ID, so
 * creating it is atomic. Returns the release function, or undefined when another
 * live process holds it. The same process may take it again. A dead holder's
 * lock is replaced.
 */
export function acquireMemoryDbLock(): (() => void) | undefined {
  const path = memoryDbLockPath();
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      symlinkSync(String(process.pid), path);
      return () => rmSync(path, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let holder: number;
    try {
      holder = Number(readlinkSync(path));
    } catch (error) {
      // The holder released it between the two calls: the lock is free.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (holder === process.pid) return () => {};
    if (processExists(holder)) return undefined;
    rmSync(path, { force: true });
  }
  return undefined;
}

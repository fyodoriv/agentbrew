import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { MEMORY_AGENT_LABEL, MEMORY_OLDER_PINNED_SPECS, MEMORY_PINNED_SPEC } from "./constants.js";
import { defaultMemoryDbPath, legacyMemoryDbLockPath, memoryDbLockPath } from "./paths.js";

/**
 * Keeps two service versions, and two writers during an upgrade, off one
 * database (#2494). A command that opens the database asks here first.
 */

export function memoryPlistPath(home = homedir()): string {
  return join(home, "Library/LaunchAgents", `${MEMORY_AGENT_LABEL}.plist`);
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

export const MEMORY_UPGRADE_REQUIRED =
  "Run `agentbrew memory upgrade` before opening this existing store with memory service 14.x.";

function upgradeMarkerPath(home: string): string {
  return `${defaultMemoryDbPath(home)}.agentbrew-upgrade.json`;
}

function storeIdentity(home: string): string | undefined {
  const db = lstatSync(defaultMemoryDbPath(home), { bigint: true, throwIfNoEntry: false });
  return db?.isFile() ? `${db.ino}:${db.birthtimeNs}` : undefined;
}

function matchesStore(home: string, store: unknown): boolean {
  if (typeof store !== "string") return false;
  const identity = storeIdentity(home);
  // Older receipts include a device number that macOS can change on reboot.
  return identity !== undefined && (store === identity || /^\d+:(\d+:-?\d+)$/u.exec(store)?.[1] === identity);
}

/** An upgrade receipt is valid only for this SQLite file and this package pin. */
export function memoryUpgradeRecorded(home = homedir(), pin: string = MEMORY_PINNED_SPEC): boolean {
  try {
    const receipt = JSON.parse(readFileSync(upgradeMarkerPath(home), "utf8"));
    return receipt.pin === pin && matchesStore(home, receipt.store);
  } catch {
    return false;
  }
}

/** An older pin may open the store unless a receipt says that another pin or file was upgraded (#3062). */
export function olderMemoryPinBlockReason(home: string, pin: string): string | undefined {
  try {
    if (!lstatSync(upgradeMarkerPath(home), { throwIfNoEntry: false })) return undefined;
    if (!lstatSync(defaultMemoryDbPath(home), { throwIfNoEntry: false })) return undefined;
  } catch {
    return MEMORY_UPGRADE_REQUIRED;
  }
  return memoryUpgradeRecorded(home, pin) ? undefined : MEMORY_UPGRADE_REQUIRED;
}

export function recordMemoryUpgrade(home: string): void {
  const store = storeIdentity(home);
  if (!store) throw new Error("The memory service did not create a database");
  writeFileAtomicSync(upgradeMarkerPath(home), JSON.stringify({ store, pin: MEMORY_PINNED_SPEC }), { mode: 0o600 });
}

export function clearMemoryUpgrade(home = homedir()): void {
  rmSync(upgradeMarkerPath(home), { force: true });
}

/** A verified upgrade can start its daemon while the parent still holds the database lock. */
export function authorizeMemoryUpgradeStart(home: string): () => void {
  const path = `${upgradeMarkerPath(home)}.pending`;
  const store = storeIdentity(home);
  if (!store || readlinkSync(memoryDbLockPath(home)) !== String(process.pid)) {
    throw new Error("The upgrade must hold the database lock");
  }
  writeFileAtomicSync(path, JSON.stringify({ store, pid: process.pid, pin: MEMORY_PINNED_SPEC }), { mode: 0o600 });
  return () => rmSync(path, { force: true });
}

/** Only the daemon start can use this receipt, and only while its owner holds the lock. */
export function memoryUpgradeStartAuthorized(home: string): boolean {
  try {
    const receipt = JSON.parse(readFileSync(`${upgradeMarkerPath(home)}.pending`, "utf8"));
    return (
      receipt.pin === MEMORY_PINNED_SPEC &&
      matchesStore(home, receipt.store) &&
      Number.isSafeInteger(receipt.pid) &&
      receipt.pid > 0 &&
      readlinkSync(memoryDbLockPath(home)) === String(receipt.pid) &&
      lockHolderAlive(memoryDbLockPath(home), receipt.pid)
    );
  } catch {
    return false;
  }
}

/** Fail closed before a 14.x process can open an existing database. */
export function memoryDbBlockReason(home = homedir(), transport: "local" | "http" = "local"): string | undefined {
  const pin = readMemoryJobPin(memoryPlistPath(home));
  // The HTTP client can keep talking to a known older daemon while the upgrade is blocked.
  if (transport === "http" && typeof pin === "string" && MEMORY_OLDER_PINNED_SPECS.includes(pin)) return undefined;
  try {
    const db = lstatSync(defaultMemoryDbPath(home), { throwIfNoEntry: false });
    if (db && !memoryUpgradeRecorded(home)) return MEMORY_UPGRADE_REQUIRED;
  } catch {
    return MEMORY_UPGRADE_REQUIRED;
  }
  if (pin === undefined || pin === MEMORY_PINNED_SPEC) return undefined;
  return MEMORY_UPGRADE_REQUIRED;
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

/** Room for a clock step between the start of the holder and its lock. */
const LOCK_START_SLACK_MS = 10_000;

/** When a process started, from its `[[dd-]hh:]mm:ss` age; undefined when `ps` cannot say. */
function processStartMs(pid: number): number | undefined {
  const result = spawnSync("/bin/ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
  const age = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/u.exec(result.stdout?.trim() ?? "");
  if (!age) return undefined;
  const [days = 0, hours = 0, minutes = 0, seconds = 0] = age.slice(1).map((part) => Number(part ?? 0));
  return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/**
 * The PID file or link records when the holder took the lock. A process that started
 * later only reuses its number, for example after a power loss (#3062).
 */
export function lockHolderAlive(path: string, holder: number): boolean {
  if (!processExists(holder)) return false;
  const taken = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;
  const started = processStartMs(holder);
  return taken === undefined || started === undefined || started <= taken + LOCK_START_SLACK_MS;
}

/** Older releases used an empty directory with no owner. Give an active waiter time to finish. */
function clearLegacyRecovery(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry?.isDirectory()) return true;
  if (Date.now() - entry.mtimeMs < 30_000) return false;
  try {
    rmdirSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** A recovery waiter owns a PID link too, so another waiter can recover it after a crash. */
function recoverMemoryDbLock(path: string, holder: number): boolean {
  if (lockHolderAlive(path, holder)) return false;
  const recovery = `${path}.recovery`;
  if (!clearLegacyRecovery(recovery)) return false;
  const release = acquireDbLockPath(recovery);
  if (!release) return false;
  try {
    if (readlinkSync(path) === String(holder) && !lockHolderAlive(path, holder)) rmSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  } finally {
    release();
  }
  return true;
}

/**
 * Take the database lock: a symlink whose target is the holder's process ID, so
 * creating it is atomic. Returns the release function, or undefined when another
 * live process holds it. The same process may take it again. The lock of a dead
 * holder, or of a reused process number, is replaced.
 */
export function acquireMemoryDbLock(home = homedir()): (() => void) | undefined {
  return acquireDbLockPath(memoryDbLockPath(home));
}

/** Upgrade and rollback always take the store lock first and the legacy lock second. */
export function acquireMemoryUpgradeLocks(home = homedir()): (() => void) | undefined {
  const releaseStore = acquireMemoryDbLock(home);
  if (!releaseStore) return undefined;
  let releaseLegacy: (() => void) | undefined;
  try {
    releaseLegacy = acquireDbLockPath(legacyMemoryDbLockPath(home));
    if (!releaseLegacy) return undefined;
    return () => {
      try {
        releaseLegacy?.();
      } finally {
        releaseStore();
      }
    };
  } finally {
    if (!releaseLegacy) releaseStore();
  }
}

/** Its own number on an older link is an earlier process, so the age counts too. */
function holdsOwnLock(path: string, holder: number): boolean {
  return holder === process.pid && lockHolderAlive(path, holder);
}

function acquireDbLockPath(path: string): (() => void) | undefined {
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
    if (holdsOwnLock(path, holder)) return () => {};
    if (!recoverMemoryDbLock(path, holder)) return undefined;
  }
  return undefined;
}

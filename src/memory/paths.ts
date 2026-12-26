import { homedir } from "node:os";
import { join } from "node:path";
import { expandHome, resolveStateHome } from "../utils.js";
import { memoryChildEnvironment } from "./memory-environment.js";

export const MEMORY_PACKS_LEDGER_DIR = "~/.config/agentbrew/memory-packs";
export const MEMORY_PROJECT_SYNC_LEDGER_FILE = "memory-project-sync.json";
export const MEMORY_PROJECT_SYNC_SCHEDULER_RECEIPT_FILE = "memory-sync-projects-scheduler.json";

function defaultMemoryBaseDir(home: string): string {
  if (process.platform === "darwin") return join(home, "Library/Application Support/mcp-memory");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(home, "AppData/Local"), "mcp-memory");
  return join(home, ".local/share/mcp-memory");
}

export function defaultMemoryDbPath(home = homedir()): string {
  return join(defaultMemoryBaseDir(home), "sqlite_vec.db");
}

export function defaultMemoryBackupsDir(home = homedir()): string {
  return join(defaultMemoryBaseDir(home), "backups");
}

/**
 * The database the managed memory service uses. It ignores a caller's `MCP_MEMORY_SQLITE_PATH`,
 * because the job and the `memory` children run without it (#2465), so backup and check-db agree.
 */
export function resolveMemoryDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const { MCP_MEMORY_SQLITE_PATH } = memoryChildEnvironment(env);
  if (MCP_MEMORY_SQLITE_PATH) return MCP_MEMORY_SQLITE_PATH;
  return defaultMemoryDbPath();
}

export function resolveMemoryBackupsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MCP_MEMORY_BACKUPS_PATH) return env.MCP_MEMORY_BACKUPS_PATH;
  return defaultMemoryBackupsDir();
}

export function memoryPacksLedgerDir(): string {
  return expandHome(MEMORY_PACKS_LEDGER_DIR);
}

export function memoryPackLedgerPath(packId: string): string {
  return join(memoryPacksLedgerDir(), `${packId}.json`);
}

export function memoryMaintainMarkerPath(home = homedir()): string {
  return join(resolveStateHome(home, process.env.XDG_STATE_HOME), "agentbrew/memory-maintain.ok");
}

/** Held by the one process that may open the database: a memory command or an upgrade. */
export function memoryDbLockPath(home = homedir()): string {
  return `${defaultMemoryDbPath(home)}.agentbrew.lock`;
}

/** Older releases use this state-directory lock. */
export function legacyMemoryDbLockPath(home = homedir()): string {
  return join(resolveStateHome(home, process.env.XDG_STATE_HOME), "agentbrew/memory-db.lock");
}

/** Written by `memory disable` after it verified the managed job; lets `memory enable` reuse the database. */
export function memoryDisableReceiptPath(home = homedir()): string {
  return join(resolveStateHome(home, process.env.XDG_STATE_HOME), "agentbrew/memory-disabled.json");
}

export function memoryProjectSyncLedgerPath(home = homedir(), stateHome = process.env.XDG_STATE_HOME): string {
  return join(resolveStateHome(home, stateHome), "agentbrew", MEMORY_PROJECT_SYNC_LEDGER_FILE);
}

export function memoryProjectSyncSchedulerReceiptPath(
  home = homedir(),
  stateHome = process.env.XDG_STATE_HOME,
): string {
  return join(resolveStateHome(home, stateHome), "agentbrew", MEMORY_PROJECT_SYNC_SCHEDULER_RECEIPT_FILE);
}

export function memoryLaunchAgentLogDir(home = homedir()): string {
  return join(home, ".local/share/agentbrew/logs");
}

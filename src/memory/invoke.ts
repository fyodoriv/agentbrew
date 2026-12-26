import { execFileSync, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { MEMORY_UVX_ARGS } from "./constants.js";
import { acquireMemoryDbLock, installedMemoryJobUvCacheDir, MEMORY_DB_BUSY, memoryDbBlockReason } from "./db-guard.js";
import { memoryChildEnvironment } from "./memory-environment.js";
import { defaultMemoryDbPath } from "./paths.js";

export interface MemoryInvokeOptions {
  memoryBin?: string;
  uvxBin?: string;
  env?: NodeJS.ProcessEnv;
}

function resolveMemoryBin(options?: MemoryInvokeOptions): string | undefined {
  const candidate = options?.memoryBin ?? process.env.AGENTBREW_MEMORY_BIN;
  if (candidate) return candidate;
  try {
    return execFileSync("command", ["-v", "memory"], { encoding: "utf-8", env: options?.env }).trim();
  } catch {
    return undefined;
  }
}

/** Resolve uvx for LaunchAgents — launchd ignores PATH env for ProgramArguments[0]. */
export function resolveUvxBin(options?: MemoryInvokeOptions): string | undefined {
  const candidate = options?.uvxBin ?? process.env.AGENTBREW_UVX_BIN;
  if (candidate) return candidate;
  try {
    return execFileSync("command", ["-v", "uvx"], { encoding: "utf-8", env: options?.env }).trim();
  } catch {
    return undefined;
  }
}

export interface MemoryInvokeResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  /** Set when the command did not run, so that the database stayed closed. */
  blocked?: boolean;
}

const blockedResult = (stderr: string): MemoryInvokeResult => ({
  ok: false,
  status: null,
  stdout: "",
  stderr,
  blocked: true,
});

/**
 * Invoke upstream `memory` CLI, falling back to pinned uvx spec. Every
 * subcommand except `stop-dashboard` can open the database, so it runs only
 * when the installed job has the same pin and no other process holds the lock.
 */
export function invokeMemory(args: string[], options?: MemoryInvokeOptions): MemoryInvokeResult {
  const home = options?.env?.HOME || homedir();
  if (args[0] === "stop-dashboard") return spawnMemory(args, home, options);
  const release = acquireMemoryDbLock(home);
  if (!release) return blockedResult(MEMORY_DB_BUSY);
  try {
    const reason = memoryDbBlockReason(home);
    return reason ? blockedResult(reason) : spawnMemory(args, home, options);
  } finally {
    release();
  }
}

function spawnMemory(args: string[], home: string, options?: MemoryInvokeOptions): MemoryInvokeResult {
  const memoryBin = resolveMemoryBin(options);
  const uvxBin = resolveUvxBin(options);
  // The daemon runs without the caller's Python and database variables; so must this child.
  const env = memoryChildEnvironment(options?.env ?? process.env);
  env.MCP_MEMORY_SQLITE_PATH = defaultMemoryDbPath(home);
  env.MCP_MEMORY_STORAGE_BACKEND = "sqlite_vec";

  let result: ReturnType<typeof spawnSync>;
  if (memoryBin) {
    result = spawnSync(memoryBin, args, { encoding: "utf-8", env });
  } else if (uvxBin) {
    // The daemon's cache only after the daemon moved: before that it is empty.
    const cacheDir = installedMemoryJobUvCacheDir();
    result = spawnSync(uvxBin, [...MEMORY_UVX_ARGS, ...args], {
      encoding: "utf-8",
      env: cacheDir ? { ...env, UV_CACHE_DIR: cacheDir } : env,
    });
  } else {
    return { ok: false, status: 127, stdout: "", stderr: "memory/uvx not found on PATH" };
  }

  const status = result.status;
  return {
    ok: status === 0,
    status,
    stdout: result.stdout ? String(result.stdout) : "",
    stderr: result.stderr ? String(result.stderr) : "",
  };
}

/** Under the 30 s limit that the file watcher gives `agentbrew sync`. */
const CACHE_FILL_TIMEOUT_MS = 20_000;

/**
 * Download the pinned service into the daemon's uv cache, without opening the
 * database. An upgrade does this while the old service still runs, because the
 * new one cannot start from an empty cache offline. False when it did not finish.
 */
export function fillMemoryUvCache(uvxBin: string, cacheDir: string): boolean {
  const result = spawnSync(uvxBin, [...MEMORY_UVX_ARGS, "--help"], {
    env: { ...memoryChildEnvironment(process.env), UV_CACHE_DIR: cacheDir },
    stdio: "ignore",
    timeout: CACHE_FILL_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  return result.status === 0;
}

/** Upstream 11.7.0 dropped `maintain`; fall back to read-only schema check. */
export function invokeMemoryMaintenance(options?: MemoryInvokeOptions): MemoryInvokeResult & { command: string } {
  const maintain = invokeMemory(["maintain"], options);
  if (maintain.ok) {
    return { ...maintain, command: "maintain" };
  }
  if (maintain.stderr.includes("No such command 'maintain'")) {
    const checkDb = invokeMemory(["check-db"], options);
    return { ...checkDb, command: "check-db" };
  }
  return { ...maintain, command: "maintain" };
}

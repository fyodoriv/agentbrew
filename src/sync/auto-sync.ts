import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import chalk from "chalk";
import chokidar from "chokidar";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { LOCAL_SKILL_DIRECTORY_ORIGIN } from "../agentfile-skill-directories.js";
import { getSourceCacheDir } from "../catalog/index-source.js";
import { errorMessage } from "../core/errors.js";
import { logSkipped } from "../core/logger.js";
import { probeSystemctlUser, userSchedulersTargetThisHome } from "../core/user-scheduler.js";
import { loadManifest, type Manifest } from "../manifest.js";
import { activePlugins } from "../plugins/contributions.js";
import { autoRepairOptedOut } from "../settings.js";
import { invalidateState, loadState } from "../state.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { expandHome } from "../utils.js";
import { isUnchangedOwnedCommand } from "./command-source-files.js";
import { hasCrontab, installCron, isCronInstalled, uninstallCron } from "./cron.js";
import {
  getLaunchAgentPlistPath,
  getLegacyPlistsOnDisk,
  installLaunchAgent,
  isLaunchAgentInstalled,
  missingLaunchAgentProgram,
  uninstallLaunchAgent,
} from "./launchagent.js";
import { getAgentBrewBin, getLogDir } from "./scheduler-paths.js";
import {
  hasSystemctl,
  installSystemdTimer,
  isSystemdTimerInstalled,
  removeSystemdUnits,
  stopSystemdTimer,
  uninstallSystemdTimer,
} from "./systemd.js";
import { installTaskScheduler, isTaskSchedulerInstalled, uninstallTaskScheduler } from "./taskscheduler.js";

export { installCron, isCronInstalled, uninstallCron } from "./cron.js";
// Re-export backend symbols so callers can import everything from auto-sync.
export {
  cleanupLegacyAgents,
  installLaunchAgent,
  isLaunchAgentInstalled,
  uninstallLaunchAgent,
} from "./launchagent.js";
export { getLogDir } from "./scheduler-paths.js";
export { installSystemdTimer, isSystemdTimerInstalled, uninstallSystemdTimer } from "./systemd.js";

function getConfigDir(): string {
  return expandHome("~/.config/agentbrew");
}

/** Maximum log file size in bytes before trimming to the last LOG_KEEP_LINES lines. */
const LOG_MAX_BYTES = 1_048_576; // 1 MB
const LOG_KEEP_LINES = 500;
const NOTIFY_TIMEOUT_MS = 5_000;
// Above the limits of the single steps (60 s each, several in a row), so the
// watcher does not stop a sync in the middle of its writes.
const SYNC_TIMEOUT_MS = 600_000;
const FILE_WRITE_STABILITY_MS = 500;
const DEBOUNCE_DELAY_MS = 2_000;
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Trim a log file to the last LOG_KEEP_LINES lines when it exceeds LOG_MAX_BYTES.
 * Prevents unbounded growth on machines running auto-sync for months.
 */
export function trimLogIfNeeded(logFile: string): void {
  try {
    const size = statSync(logFile).size;
    if (size <= LOG_MAX_BYTES) return;
    const content = readFileSync(logFile, "utf-8");
    const lines = content.split("\n");
    const kept = lines.slice(-LOG_KEEP_LINES).join("\n");
    writeFileAtomicSync(logFile, kept, "utf-8");
  } catch (e) {
    logSkipped("sync/auto-sync/writeFileSync", e);
    // Non-critical — log rotation failure should never crash the sync
  }
}

function log(message: string): void {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${message}`;
  console.log(line);

  const logDir = getLogDir();
  try {
    mkdirSync(logDir, { recursive: true });
    const logFile = join(logDir, "auto-sync.log");
    trimLogIfNeeded(logFile);
    appendFileSync(logFile, `${line}\n`, "utf-8");
  } catch (e) {
    logSkipped("sync/auto-sync/appendFileSync", e);
    // Non-critical — log write failure must never crash the sync process
  }
}

function notify(title: string, message: string): void {
  if (process.platform !== "darwin") return;
  try {
    execFileSync("osascript", ["-e", `display notification "${message}" with title "${title}"`], {
      stdio: "pipe",
      timeout: NOTIFY_TIMEOUT_MS,
    });
  } catch (e) {
    logSkipped("sync/auto-sync/execFileSync", e);
    // Notification not critical
  }
}

function runSync(): boolean {
  const bin = getAgentBrewBin();
  try {
    execFileSync(bin, ["sync"], { stdio: "pipe", timeout: SYNC_TIMEOUT_MS });
    return true;
  } catch (error) {
    log(`Sync failed: ${errorMessage(error)}`);
    return false;
  }
}

function syncWatchRoots(configDir: string): string[] {
  const state = loadState();
  const directories = [
    ...(state?.commandSourceDirs ?? []),
    ...(state?.skillSourceDirs ?? []),
    ...(state?.agentSourceDirs ?? []),
  ].map((source) => source.path);
  // Parent coverage survives a selected file's deletion and later recreation.
  directories.push(
    ...(state?.commandSourceDirs ?? [])
      .filter((source) => source.path.endsWith(".md"))
      .map((source) => dirname(source.path)),
  );
  directories.push(
    ...(state?.skillSourceDirs ?? [])
      .filter((source) => source.origin === LOCAL_SKILL_DIRECTORY_ORIGIN)
      .map((source) => dirname(source.path)),
  );
  directories.push(...(state?.memory?.packPaths ?? []), ...watcherPluginDirs());
  for (const source of state?.sources ?? []) {
    directories.push(source.type === "local" ? source.url : getSourceCacheDir(source));
  }
  return [...new Set([configDir, ...directories].map((path) => resolve(expandHome(path))))];
}

/** A damaged manifest stops each sync with its own message; it must not stop the watcher. */
function watcherManifest(): Manifest {
  try {
    return loadManifest();
  } catch (e) {
    log(errorMessage(e));
    return { hashes: {} };
  }
}

/** The same for a damaged lock file: the watcher runs on, without plugin folders. */
function watcherPluginDirs(): string[] {
  try {
    return activePlugins().map((plugin) => plugin.dir);
  } catch (e) {
    log(errorMessage(e));
    return [];
  }
}

/** Sync-owned files cannot be inputs: writing them must not start another run. */
function ownedCanonicalPaths(configDir: string): Set<string> {
  const manifest = watcherManifest();
  return new Set(
    Object.keys(manifest.hashes).filter(
      (path) => dirname(path) === join(configDir, "commands") && isUnchangedOwnedCommand(path, manifest),
    ),
  );
}

function generatedSyncPath(configDir: string, path: string, event: string, knownMirrors: Set<string>): boolean {
  const absolute = resolve(path);
  if (dirname(absolute) === join(configDir, "commands")) {
    if (isUnchangedOwnedCommand(absolute, watcherManifest())) return true;
    if (event === "unlink" && knownMirrors.has(absolute) && !existsSync(absolute)) return true;
  }
  const part = relative(configDir, resolve(path)).split(/[\\/]/)[0];
  return new Set([
    "sync-errors.json",
    "manifest.json",
    "state.yaml.bak",
    "state.yaml.agentbrew.lock",
    "agentbrew.lock.agentbrew.lock",
    "repair-log.json",
    "last-seen.json",
    "backups",
    "memory-packs",
    "metrics",
    "context",
    "scripts",
    "shell-hook.sh",
    "shell-hook.fish",
  ]).has(part);
}

const UNWATCHED_DIRS = new Set([".git", "node_modules"]);

/**
 * Chokidar compares ignore strings literally, so this is a function. Folders count
 * only below a watched root: a plugin installed in `node_modules` stays watched.
 */
function ignoredWatchPath(path: string, roots: string[]): boolean {
  if (path.endsWith(".log")) return true;
  const below = roots
    .map((root) => relative(root, path))
    .filter((rel) => rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  return below.length > 0 && below.every((rel) => rel.split(sep).some((part) => UNWATCHED_DIRS.has(part)));
}

/** Watch registered sources as well as configuration; generated writes never trigger sync. */
export async function watchAndSync(): Promise<void> {
  const configDir = getConfigDir();
  if (!existsSync(configDir)) {
    console.error(chalk.yellow("Config directory not found. Run `agentbrew init` first."));
    return;
  }

  log(`Starting file watcher on ${configDir}`);
  console.log(chalk.bold("\nWatching for changes..."));
  console.log(chalk.dim(`  Config dir: ${configDir}`));
  console.log(chalk.dim(`  Log file: ${getLogDir()}/auto-sync.log`));
  console.log(chalk.dim("  Press Ctrl+C to stop.\n"));

  let watchedRoots = syncWatchRoots(configDir);
  const watcher = chokidar.watch(watchedRoots, {
    ignoreInitial: true,
    ignored: (path) => ignoredWatchPath(path, watchedRoots),
    awaitWriteFinish: { stabilityThreshold: FILE_WRITE_STABILITY_MS },
  });

  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let knownMirrors = ownedCanonicalPaths(configDir);

  // Watch-instance scope: roots, mirror deletion receipts and the timer end when this watcher closes.
  const refreshRoots = (): void => {
    invalidateState();
    const previous = watchedRoots;
    // Set first: `add` asks the ignore function about each new root.
    watchedRoots = syncWatchRoots(configDir);
    watcher.add(watchedRoots.filter((path) => !previous.includes(path)));
    void watcher.unwatch(previous.filter((path) => !watchedRoots.includes(path)));
  };
  watcher.on("error", (err) => log(`Watcher error: ${errorMessage(err)}`));
  watcher.on("all", (event, filePath) => {
    if (resolve(filePath) === join(configDir, "state.yaml")) {
      refreshRoots();
      return;
    }
    if (generatedSyncPath(configDir, filePath, event, knownMirrors)) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      log(`Change detected: ${filePath} — syncing...`);
      knownMirrors = ownedCanonicalPaths(configDir);
      if (runSync()) {
        knownMirrors = new Set([...knownMirrors, ...ownedCanonicalPaths(configDir)]);
        refreshRoots();
        log("Sync complete.");
        notify("agentbrew", "Config change detected and synced.");
      }
    }, DEBOUNCE_DELAY_MS);
  });

  // Close the watcher cleanly on SIGINT/SIGTERM so file descriptors are released
  // before the process exits rather than leaking on forced termination.
  const closeWatcher = (): Promise<void> => {
    if (debounceTimer) clearTimeout(debounceTimer);
    return watcher.close();
  };

  // Keep process alive until a termination signal is received.
  await new Promise<void>((resolve) => {
    const handleSignal = (): void => {
      void closeWatcher()
        .then(resolve)
        .catch((err) => {
          logSkipped("auto-sync/watcher-close", err);
          resolve();
        });
    };
    process.once("SIGINT", handleSignal);
    process.once("SIGTERM", handleSignal);
  });
  process.exit(0);
}

/** The platform-specific backend used to schedule periodic drift repair. */
export type AutoSyncBackend = "launchagent" | "systemd" | "cron" | "taskscheduler" | "none";

/** Detect which scheduling backend is appropriate for the current platform. */
export function detectBackend(): AutoSyncBackend {
  if (process.platform === "darwin") return "launchagent";
  if (process.platform === "linux") {
    if (hasSystemctl()) return "systemd";
    return hasCrontab() ? "cron" : "none";
  }
  if (process.platform === "win32") return "taskscheduler";
  return "none";
}

/** Detect which scheduling backend is currently active (installed). */
export function activeBackend(): AutoSyncBackend {
  if (isLaunchAgentInstalled()) return "launchagent";
  if (isSystemdTimerInstalled()) return "systemd";
  if (isCronInstalled()) return "cron";
  if (isTaskSchedulerInstalled()) return "taskscheduler";
  return "none";
}

/** The systemd timer, or cron when systemd cannot enable it (no user session). Never both. */
async function installSystemdOrCron(): Promise<void> {
  if (await installSystemdTimer()) {
    if (isCronInstalled()) await uninstallCron();
    return;
  }
  if (!hasCrontab()) return;
  if (!stopSystemdTimer()) {
    console.error(chalk.yellow("An older systemd timer may still run, so no cron job was installed."));
    console.log("  In a login session: systemctl --user disable --now agentbrew-check.timer");
    console.log("  Then: agentbrew auto-sync install");
    return;
  }
  if (await installCron()) removeSystemdUnits();
}

/** Install the best available auto-sync backend for the current platform. */
export async function installAutoSync(): Promise<void> {
  if (autoRepairOptedOut()) {
    console.error(chalk.yellow("Auto-repair is off (autoRepair: off), so no job was installed."));
    console.error(chalk.dim("  Turn it on first: agentbrew config set autoRepair on"));
    process.exitCode = 1;
    return;
  }
  const backend = detectBackend();
  switch (backend) {
    case "launchagent":
      await installLaunchAgent();
      break;
    case "systemd":
      await installSystemdOrCron();
      break;
    case "cron":
      await installCron();
      break;
    case "taskscheduler":
      await installTaskScheduler();
      break;
    case "none":
      console.error(chalk.yellow("Auto-sync is not supported on this platform."));
      break;
  }
}

/** Uninstall whichever auto-sync backend is currently active. */
export async function uninstallAutoSync(): Promise<void> {
  const backend = activeBackend();
  switch (backend) {
    case "launchagent":
      await uninstallLaunchAgent();
      break;
    case "systemd":
      await uninstallSystemdTimer();
      break;
    case "cron":
      await uninstallCron();
      break;
    case "taskscheduler":
      await uninstallTaskScheduler();
      break;
    case "none":
      console.error(chalk.yellow("No auto-sync backend is installed."));
      break;
  }
}

/** Returns true when any auto-sync backend is currently installed. */
export function isAutoSyncInstalled(): boolean {
  return activeBackend() !== "none";
}

/** What to do about a missing job: install it, or nothing when the user turned auto-repair off. */
function installHint(): string {
  return autoRepairOptedOut()
    ? "Off by your choice (autoRepair: off); turn on: agentbrew config set autoRepair on"
    : "Install: agentbrew auto-sync install";
}

function showLaunchAgentStatus(): void {
  if (process.platform !== "darwin" && !isLaunchAgentInstalled()) return;
  const plistPath = getLaunchAgentPlistPath();
  const missingProgram = missingLaunchAgentProgram();
  if (missingProgram) {
    console.error(
      `  ${chalk.red("✗")} LaunchAgent runs ${missingProgram}, which no longer exists, so auto-repair stopped — ${autoRepairOptedOut() ? "auto-repair is off; remove it: agentbrew auto-sync uninstall" : "fix: agentbrew auto-sync install"}`,
    );
  } else if (existsSync(plistPath)) {
    console.log(`  ${ICON_SUCCESS} LaunchAgent installed (30-min auto-repair)`);
  } else if (process.platform === "darwin") {
    console.error(`  ${chalk.dim("○")} LaunchAgent not installed`);
    console.log(chalk.dim(`    ${installHint()}`));
  }

  const legacyFound = getLegacyPlistsOnDisk();
  if (legacyFound.length > 0) {
    console.log(chalk.yellow(`  ⚠ ${legacyFound.length} legacy LaunchAgent(s) detected`));
    console.log(chalk.dim("    Run: agentbrew auto-sync cleanup"));
  }
}

function showSystemdStatus(): void {
  if (process.platform !== "linux" && !isSystemdTimerInstalled()) return;
  if (isSystemdTimerInstalled()) {
    if (!userSchedulersTargetThisHome()) {
      console.log(`  ${chalk.yellow("○")} systemd units written, not enabled: HOME is not your home folder`);
      return;
    }
    // The unit file alone proves nothing: ask systemd whether the timer runs.
    const probe = probeSystemctlUser(["is-active", "agentbrew-check.timer"], PROBE_TIMEOUT_MS);
    if (probe?.stdout?.trim() === "active") {
      console.log(`  ${ICON_SUCCESS} systemd timer installed (30-min auto-repair)`);
      return;
    }
    console.error(`  ${chalk.yellow("○")} systemd timer not running`);
    console.log(chalk.dim("    Start it: systemctl --user enable --now agentbrew-check.timer"));
    if (hasCrontab())
      console.log(chalk.dim("    No systemd user session? agentbrew auto-sync install uses cron instead"));
  } else if (process.platform === "linux" && hasSystemctl() && !isCronInstalled()) {
    console.error(`  ${chalk.dim("○")} systemd timer not installed`);
    console.log(chalk.dim(`    ${installHint()}`));
  }
}

function showCronStatus(): void {
  if (process.platform !== "linux" && !isCronInstalled()) return;
  if (isCronInstalled()) {
    console.log(`  ${ICON_SUCCESS} cron job installed (30-min auto-repair)`);
  } else if (process.platform === "linux" && !hasSystemctl()) {
    if (!hasCrontab()) {
      console.error(`  ${chalk.dim("○")} no scheduler: neither systemctl nor crontab is installed`);
      return;
    }
    console.error(`  ${chalk.dim("○")} cron job not installed`);
    console.log(chalk.dim(`    ${installHint()}`));
  }
}

function showTaskSchedulerStatus(): void {
  if (process.platform !== "win32" && !isTaskSchedulerInstalled()) return;
  if (isTaskSchedulerInstalled()) {
    console.log(`  ${ICON_SUCCESS} Windows Task Scheduler task installed (30-min auto-repair)`);
  } else if (process.platform === "win32") {
    console.error(`  ${chalk.dim("○")} Windows Task Scheduler task not installed`);
    console.log(chalk.dim("    Install: agentbrew auto-sync install"));
  }
}

function showLastLogActivity(logDir: string): void {
  const logFiles = [join(logDir, "auto-sync.log"), join(logDir, "cron.log")];
  let lastLine: string | undefined;
  for (const lf of logFiles) {
    if (existsSync(lf)) {
      const lines = readFileSync(lf, "utf-8").trim().split("\n");
      lastLine = lines[lines.length - 1];
    }
  }
  if (lastLine) {
    console.log(`  Last activity: ${lastLine}`);
  } else {
    console.error(chalk.dim("  No log file yet."));
  }
}

/** Print a detailed status of all auto-sync backends and recent log activity. */
export async function autoSyncStatus(): Promise<void> {
  console.log(chalk.bold("\nAuto-sync status\n"));

  showLaunchAgentStatus();
  showSystemdStatus();
  showCronStatus();

  // Unsupported platform
  if (
    process.platform !== "darwin" &&
    process.platform !== "linux" &&
    process.platform !== "win32" &&
    !isAutoSyncInstalled()
  ) {
    console.error(chalk.yellow("  Auto-sync is not supported on this platform."));
  }

  showTaskSchedulerStatus();
  showLastLogActivity(getLogDir());

  console.log();
}

import { type ExecFileSyncOptions, execFileSync, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { basename } from "node:path";
import chalk from "chalk";
import { homeIsUsersHome } from "./home-guard.js";
import { logSkipped } from "./logger.js";

/** launchctl verbs that only read launchd state. Every other verb changes it. */
const READ_ONLY_VERBS = new Set(["print", "print-disabled", "list", "blame", "version", "help", "getenv"]);

/** True when HOME is the real user's home folder (see homeIsUsersHome). */
export function launchdTargetsThisHome(): boolean {
  return homeIsUsersHome();
}

/** Module scope, process lifetime: print the skip notice once per process. */
let skipNoticePrinted = false;

/**
 * The one owner of `launchctl` calls. Read-only verbs always run. A verb that
 * changes launchd (load, unload, bootstrap, enable, kickstart, ...) is skipped
 * and returns "" when HOME is not the user's home folder, so a test or a
 * scratch-HOME run can write plists under that HOME but never touches the
 * user's real jobs.
 */
export function runLaunchctl(args: string[], options: ExecFileSyncOptions = {}): string {
  const verb = args[0] ?? "";
  if (!READ_ONLY_VERBS.has(verb) && !launchdTargetsThisHome()) {
    if (!skipNoticePrinted) {
      skipNoticePrinted = true;
      // stderr, so JSON output on stdout stays valid.
      console.error(chalk.dim("  Skipped launchd: HOME is not your home folder, and launchd jobs are per user."));
    }
    return "";
  }
  const output = execFileSync("launchctl", args, { stdio: "pipe", ...options, encoding: "utf-8" });
  return String(output ?? "");
}

/** A read-only probe that timed out on its first try and on its longer retry. */
export class ProbeTimeoutError extends Error {
  constructor(command: string, timeoutMs: number) {
    super(`${command} timed out after ${timeoutMs / 1000} s`);
    this.name = "ProbeTimeoutError";
  }
}

/** The retry limit is this many times the first limit, so one slow call under load does not block. */
const PROBE_RETRY_FACTOR = 3;

function timedOut(result: SpawnSyncReturns<string>): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
}

/**
 * Run a read-only probe command and report its exit status. A timeout retries
 * once with a longer limit; a second timeout throws ProbeTimeoutError, which
 * names the command and the limit. Returns undefined when the command could
 * not run for another reason (for example, a missing binary).
 */
export function spawnProbe(
  command: string,
  args: string[],
  timeoutMs: number,
): { status: number; stdout: string } | undefined {
  const retryMs = timeoutMs * PROBE_RETRY_FACTOR;
  let result = spawnSync(command, args, { encoding: "utf-8", timeout: timeoutMs });
  if (timedOut(result)) result = spawnSync(command, args, { encoding: "utf-8", timeout: retryMs });
  if (timedOut(result)) throw new ProbeTimeoutError(basename(command), retryMs);
  if (result.error || result.status === null) {
    logSkipped("core/launchctl/probe", result.error);
    return undefined;
  }
  return { status: result.status, stdout: result.stdout };
}

/**
 * A read-only launchctl query that reports its exit status (see spawnProbe for
 * the timeout retry). Returns undefined when launchctl could not run. Refuses
 * verbs that change launchd, so a probe never needs the HOME guard.
 */
export function probeLaunchctl(args: string[], timeoutMs: number): { status: number; stdout: string } | undefined {
  if (!READ_ONLY_VERBS.has(args[0] ?? "")) throw new Error(`probeLaunchctl is read-only; got "${args[0] ?? ""}"`);
  return spawnProbe("launchctl", args, timeoutMs);
}

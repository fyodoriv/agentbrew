import { userInfo } from "node:os";
import { basename } from "node:path";
import { launchdTargetsThisHome, probeLaunchctl } from "../core/launchctl.js";
import { logSkipped } from "../core/logger.js";
import { isLabelDisabledInLaunchctlOutput } from "../memory/launchagent.js";
import type { DriftItem } from "./types.js";

/** One limit for all probes of one check, so a hung launchd cannot stall `agentbrew fix`. */
const TOTAL_PROBE_MS = 5_000;

export interface WrittenJob {
  path: string;
  content: string;
}

/** How to load a job again. `agentbrew fix` loads only the auto-repair job itself. */
function loadHint(path: string): string {
  const name = basename(path);
  if (name === "com.agentbrew.check.plist") return "run agentbrew fix";
  if (name.startsWith("com.agentbrew.mcp-memory")) return "run agentbrew memory fix";
  return `run launchctl load "${path}"`;
}

function jobLabel({ path, content }: WrittenJob): string {
  return /<key>Label<\/key>\s*<string>([^<]*)<\/string>/u.exec(content)?.[1] ?? basename(path, ".plist");
}

/** One probe within the time that is left. Undefined means launchctl gave no answer. */
function ask(args: string[], deadline: number) {
  const left = deadline - Date.now();
  if (left <= 0) return undefined;
  try {
    // A timed-out probe retries once at three times its limit, so pass a quarter.
    return probeLaunchctl(args, Math.ceil(left / 4));
  } catch (e) {
    logSkipped("drift-checks/launchagent-loaded", e);
    return undefined;
  }
}

/**
 * Written agentbrew jobs that launchd did not load, except those the user
 * disabled (#3081). A healthy Mac costs one `launchctl list` for all jobs.
 * A job about which launchctl gave no answer goes to `unknown`: it is neither
 * loaded nor missing.
 */
export function checkUnloadedJobs(written: WrittenJob[], unknown: string[] = []): DriftItem[] {
  // Under a scratch HOME agentbrew loads nothing, so nothing can be missing.
  if (written.length === 0 || !launchdTargetsThisHome()) return [];
  const jobs = written
    .filter((job) => !/<key>Disabled<\/key>\s*<true\/>/u.test(job.content))
    .map((job) => ({ ...job, label: jobLabel(job) }));
  const deadline = Date.now() + TOTAL_PROBE_MS;
  const domain = `gui/${userInfo().uid}`;
  const list = ask(["list"], deadline);
  if (list?.status !== 0) {
    unknown.push(...jobs.map((job) => job.path));
    return [];
  }
  const listed = new Set(list.stdout.split("\n").map((line) => line.trim().split(/\s+/).at(-1)));
  // `list` reads the caller's own domain, which over SSH is not the desktop one, so ask that one by name.
  const missing = jobs
    .filter((job) => !listed.has(job.label))
    .filter((job) => {
      const status = ask(["print", `${domain}/${job.label}`], deadline)?.status;
      if (status !== 0 && status !== 113) unknown.push(job.path);
      return status === 113;
    });
  if (missing.length === 0) return [];
  const disabled = ask(["print-disabled", domain], deadline);
  if (disabled?.status !== 0) {
    unknown.push(...missing.map((job) => job.path));
    return [];
  }
  return missing
    .filter((job) => !isLabelDisabledInLaunchctlOutput(disabled.stdout, job.label))
    .map((job) => ({
      agent: "launchagent",
      type: basename(job.path).startsWith("com.agentbrew.mcp-memory") ? "memory-launchagent" : "launchagent",
      detail: `${job.path}: the job is not loaded — ${loadHint(job.path)}`,
    }));
}

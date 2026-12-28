import { userInfo } from "node:os";
import { basename } from "node:path";
import { launchdTargetsThisHome, probeLaunchctl } from "../core/launchctl.js";
import { logSkipped } from "../core/logger.js";
import { isLabelDisabledInLaunchctlOutput } from "../memory/launchagent.js";
import type { DriftItem } from "./types.js";

const PROBE_TIMEOUT_MS = 5_000;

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

/** Labels that `launchctl list` does not show. Undefined when launchctl gave no answer. */
function unlistedJobs(jobs: (WrittenJob & { label: string })[]) {
  const list = probeLaunchctl(["list"], PROBE_TIMEOUT_MS);
  if (list?.status !== 0) return undefined;
  const listed = new Set(list.stdout.split("\n").map((line) => line.trim().split(/\s+/).at(-1)));
  return jobs.filter((job) => !listed.has(job.label));
}

/**
 * Written agentbrew jobs that launchd did not load, except those the user
 * disabled (#3081). A healthy Mac costs one `launchctl list` for all jobs.
 */
export function checkUnloadedJobs(written: WrittenJob[]): DriftItem[] {
  // Under a scratch HOME agentbrew loads nothing, so nothing can be missing.
  if (written.length === 0 || !launchdTargetsThisHome()) return [];
  const jobs = written
    .filter((job) => !/<key>Disabled<\/key>\s*<true\/>/u.test(job.content))
    .map((job) => ({ ...job, label: basename(job.path, ".plist") }));
  try {
    const domain = `gui/${userInfo().uid}`;
    // `list` reads the caller's own domain, which over SSH is not the desktop one, so ask that one by name.
    const missing = (unlistedJobs(jobs) ?? []).filter(
      (job) => probeLaunchctl(["print", `${domain}/${job.label}`], PROBE_TIMEOUT_MS)?.status === 113,
    );
    if (missing.length === 0) return [];
    const disabled = probeLaunchctl(["print-disabled", domain], PROBE_TIMEOUT_MS)?.stdout ?? "";
    return missing
      .filter((job) => !isLabelDisabledInLaunchctlOutput(disabled, job.label))
      .map((job) => ({
        agent: "launchagent",
        type: basename(job.path).startsWith("com.agentbrew.mcp-memory") ? "memory-launchagent" : "launchagent",
        detail: `${job.path}: the job is not loaded — ${loadHint(job.path)}`,
      }));
  } catch (e) {
    // A slow launchd is not a fault of the job.
    logSkipped("drift-checks/launchagent-loaded", e);
    return [];
  }
}

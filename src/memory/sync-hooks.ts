import type { AgentBrewState } from "../types.js";
import { bootstrapFailureDetail, lastBootstrapServerError } from "./bootstrap-failure.js";
import { isMemoryEnabled } from "./enable.js";
import {
  installMemoryLaunchAgents,
  kickstartMemoryDaemon,
  memoryLaunchAgentSupported,
  rollbackMemoryDaemonUpgrade,
} from "./launchagent.js";
import {
  createFetchMemoryMcpClient,
  type MemoryBootstrapProbe,
  type MemoryConnection,
  mcpInitializeHealthy,
  probeMemoryBootstrapProfile,
  probeMemoryConnection,
  probeMemoryToolsList,
  waitForMemoryMcpHealthy,
} from "./mcp-client.js";
import { reconcileAllInstalledPacks } from "./pack-reconcile.js";
import { type MemoryRoundTrip, probeMemoryRoundTrip } from "./round-trip.js";

/** One bounded ask: the client default is 120 s per request, which would stall sync. */
const BOOTSTRAP_PROBE_TIMEOUT_MS = 15_000;
/** With the probes around it, keeps an unreachable daemon under 15 s of sync. */
const SYNC_HEALTH_WAIT_MS = 8_000;
const SYNC_PROBE_TIMEOUT_MS = 5_000;

export interface PrepareMemoryDeps {
  launchAgentSupported?: () => boolean;
  installLaunchAgents?: () => {
    installed: boolean;
    changed?: boolean;
    daemonRestarted?: boolean;
    upgradeBlocked?: boolean;
    upgradeBackup?: string;
    upgradeDbBackup?: string;
    reason?: string;
  };
  initializeHealthy?: () => Promise<boolean>;
  toolsListHealthy?: () => Promise<boolean>;
  readinessHealthy?: () => Promise<boolean>;
  waitUntilHealthy?: () => Promise<boolean>;
  /** Asked before a restart: is the connection refused, or only slow? */
  recheck?: () => Promise<MemoryConnection>;
  kickstart?: () => boolean | undefined;
  /** Run after an upgrade restart: store, recall and delete one synthetic record. */
  roundTrip?: () => Promise<MemoryRoundTrip>;
  /** Asked once after an upgrade restart: does `get_bootstrap_profile` serve a profile? */
  bootstrapProbe?: (options: { timeoutMs: number }) => Promise<MemoryBootstrapProbe>;
  bootstrapServerError?: () => string | undefined;
}

type UpgradeBackups = { upgradeBackup?: string; upgradeDbBackup?: string };

/** After an upgrade the old plist is restored first; the message says what happened. */
function unhealthyMessage({ upgradeBackup, upgradeDbBackup }: UpgradeBackups): string {
  if (!upgradeBackup) {
    return "shared memory MCP unavailable after LaunchAgent reconciliation. A starting job can need longer. Next: run `agentbrew memory doctor`.";
  }
  const failure = "the upgraded memory job did not answer tools/list";
  return rollbackMemoryDaemonUpgrade(upgradeBackup, failure, upgradeDbBackup);
}

/**
 * An upgraded job can answer `tools/list` while saving fails, so it must also
 * store, recall and delete one synthetic record. If not, restore the old job.
 */
async function verifyUpgradedJob(
  { upgradeBackup, upgradeDbBackup }: UpgradeBackups,
  deps: PrepareMemoryDeps,
): Promise<void> {
  if (!upgradeBackup) return;
  const trip = await (deps.roundTrip ?? probeMemoryRoundTrip)();
  if (trip.ok) return;
  const failure = `the upgraded memory job failed the ${trip.step} check (${trip.detail})`;
  throw new Error(rollbackMemoryDaemonUpgrade(upgradeBackup, failure, upgradeDbBackup));
}

/**
 * After an upgrade restart, ask once for a bootstrap profile, which `tools/list`
 * does not show. A failure is a warning, not a sync error and not a rollback:
 * the cause is a stored record, so the old job would fail the same way.
 */
async function bootstrapProfileWarning(
  upgradeBackup: string | undefined,
  deps: PrepareMemoryDeps,
): Promise<string | undefined> {
  if (!upgradeBackup) return undefined;
  const probe = await (deps.bootstrapProbe ?? probeMemoryBootstrapProfile)({ timeoutMs: BOOTSTRAP_PROBE_TIMEOUT_MS });
  if (probe.ok) return undefined;
  const serverError =
    probe.reason === "profile-failed" ? (deps.bootstrapServerError ?? lastBootstrapServerError)() : undefined;
  const detail = bootstrapFailureDetail(probe, serverError);
  const next = detail.includes("Next:") ? "" : " Next: run `agentbrew memory doctor`.";
  return `The upgraded memory job serves no bootstrap profile: ${detail}.${next} The job stays upgraded.`;
}

/**
 * The job was left as it is, so the block is only a failure when the job it
 * left does not answer. A running job gives a warning (sync exits 0); a dead
 * one throws with the block reason (sync exits 1). It never restarts the job:
 * a block means the job may not be changed, and a restart changes it.
 */
async function blockedUpgradeWarning(
  reason: string | undefined,
  readinessHealthy: () => Promise<boolean>,
): Promise<string> {
  const why = reason ?? "memory upgrade is blocked pending a protected backup";
  if (!(await readinessHealthy())) throw new Error(why);
  return `${why.replace(/[.\s]+$/, "")}. The memory job was not changed and still answers.`;
}

/**
 * Sync waits a few seconds only. An upgraded job keeps the full wait, because
 * a failure there rolls the job back. A job that sync has just started is not
 * restarted (that drops the start in progress), even when launchd failed to
 * load it: the next sync sees an unchanged job and tries again.
 *
 * Any other job is restarted only when it refuses the connection. A timeout can
 * be a busy daemon, and `kickstart -k` would cut off its write.
 */
async function reachDaemon(
  job: { changed?: boolean; daemonRestarted?: boolean; upgradeBackup?: string },
  supported: boolean,
  readinessHealthy: () => Promise<boolean>,
  deps: PrepareMemoryDeps,
): Promise<boolean> {
  const upgraded = job.upgradeBackup !== undefined;
  const waitUntilHealthy =
    deps.waitUntilHealthy ?? (() => waitForMemoryMcpHealthy(upgraded ? {} : { timeoutMs: SYNC_HEALTH_WAIT_MS }));
  const justStarted = job.daemonRestarted ?? job.changed ?? false;
  if (await (justStarted ? waitUntilHealthy() : readinessHealthy())) return true;
  if (!supported || (justStarted && !upgraded)) return false;
  if (!upgraded) {
    const recheck = deps.recheck ?? (() => probeMemoryConnection({ timeoutMs: SYNC_PROBE_TIMEOUT_MS }));
    const connection = await recheck();
    if (connection !== "refused") return connection === "ok";
  }
  // `false` means no restart happened, so there is nothing to wait for.
  if ((deps.kickstart ?? kickstartMemoryDaemon)() === false && !upgraded) return false;
  return waitUntilHealthy();
}

/**
 * Ensure loopback memory daemon is reachable before MCP fanout when memory is enabled.
 * Returns a warning when the job was not upgraded (blocked, but still answering)
 * or when the upgraded job serves no bootstrap profile.
 */
export async function prepareMemoryForMcpSync(
  state: AgentBrewState,
  deps: PrepareMemoryDeps = {},
): Promise<string | undefined> {
  if (!isMemoryEnabled(state)) return undefined;
  const supported = (deps.launchAgentSupported ?? memoryLaunchAgentSupported)();
  const install = deps.installLaunchAgents ?? (() => installMemoryLaunchAgents({ upgradeOlderShape: true }));
  const initializeHealthy =
    deps.initializeHealthy ?? (() => mcpInitializeHealthy({ timeoutMs: SYNC_PROBE_TIMEOUT_MS }));
  // Retries, so one slow tools/list does not fail a busy but healthy daemon.
  const toolsListHealthy = deps.toolsListHealthy ?? (async () => (await probeMemoryToolsList()).ok);
  const readinessHealthy =
    deps.readinessHealthy ??
    (async () => {
      const initialized = await initializeHealthy();
      return initialized && (await toolsListHealthy());
    });

  const launchAgent: ReturnType<typeof install> = supported
    ? install()
    : { installed: false, changed: false, upgradeBlocked: false };
  if (launchAgent.upgradeBlocked) return blockedUpgradeWarning(launchAgent.reason, readinessHealthy);
  const healthy = await reachDaemon(launchAgent, supported, readinessHealthy, deps);
  if (!healthy) throw new Error(unhealthyMessage(launchAgent));
  await verifyUpgradedJob(launchAgent, deps);
  return bootstrapProfileWarning(launchAgent.upgradeBackup, deps);
}

/** Reconcile only installed pack ledgers — never auto-installs discovered packs. */
export async function syncInstalledMemoryPacks(state: AgentBrewState): Promise<number> {
  if (!isMemoryEnabled(state)) return 0;
  await prepareMemoryForMcpSync(state);
  const client = createFetchMemoryMcpClient();
  const results = await reconcileAllInstalledPacks(client);
  return results.length;
}

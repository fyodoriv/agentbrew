import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import type { CatalogMcpProbeSuppression } from "../catalog/types.js";
import { logSkipped } from "../core/logger.js";
import type { DriftItem } from "../drift-checks/types.js";
import { MCP_HEALTH_PATH } from "../paths.js";
import { expandHome } from "../utils.js";
import type { ProbeStatusCategory } from "./heal-actions.js";
import { MCPM_PREFIX } from "./mcpm-hygiene.js";
import type { ProbeResult, ProbeStatus } from "./probe.js";

export interface McpHealAttempt {
  name: string;
  agent: string;
  status: ProbeStatus;
  category: ProbeStatusCategory;
  action: string;
  healed: boolean;
  attemptedAt: string;
  followupTask?: string;
  error?: string;
}

/**
 * Attempts kept per pair. 20 ticks at 30 minutes is 10 hours of heal context,
 * more than any operator or `lastHealed` check reads, and bounds the file near
 * 1 KB per pair instead of growing without limit.
 */
export const MAX_HEAL_HISTORY = 20;

export interface McpHealthSuppression {
  reason: string;
  retryPolicy: string;
}

/** Why the heal cycle left a failure alone this tick (for example, high load). */
export interface McpHealDeferral {
  at: string;
  reason: string;
}

/** A probe result as the heal cycle hands it to the snapshot writer. */
export type SnapshotProbeResult = ProbeResult & { healDeferred?: McpHealDeferral };

export interface McpHealthEntry {
  name: string;
  agent: string;
  status: ProbeStatus;
  lastCheckedAt: string;
  lastOkAt?: string;
  /** Start of the current failure streak; persisted in the on-disk snapshot file and cleared on the next ok probe. */
  firstFailedAt?: string;
  lastError?: string;
  latencyMs?: number;
  /** The most recent attempts only, capped at MAX_HEAL_HISTORY. */
  healHistory: McpHealAttempt[];
  /** Every attempt ever recorded for this pair, including trimmed ones. Absent in snapshots written before the cap. */
  healAttemptCount?: number;
  suppression?: McpHealthSuppression;
  /** Set only when the latest tick deferred healing this failure. A timeout without it was not deferred. */
  healDeferred?: McpHealDeferral;
}

export interface McpHealthSnapshot {
  generatedAt: string;
  servers: McpHealthEntry[];
}

const PROBE_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "needs_auth",
  "ok_deep_failed",
  "launch_failed",
  "init_timeout",
  "init_error",
  "tools_list_failed",
  "tools_list_empty",
  "tools_list_timeout",
  "smoke_call_failed",
  "skipped_no_command",
  "skipped_local_app_offline",
]);

function keyOf(value: { agent: string; name: string }): string {
  return `${value.agent}:${value.name}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProbeStatus(value: unknown): value is ProbeStatus {
  return typeof value === "string" && PROBE_STATUSES.has(value);
}

function isMcpHealthEntry(value: unknown): value is McpHealthEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.name === "string" &&
    typeof value.agent === "string" &&
    isProbeStatus(value.status) &&
    typeof value.lastCheckedAt === "string" &&
    Array.isArray(value.healHistory)
  );
}

function isMcpHealthSnapshot(value: unknown): value is McpHealthSnapshot {
  return (
    isRecord(value) &&
    typeof value.generatedAt === "string" &&
    Array.isArray(value.servers) &&
    value.servers.every(isMcpHealthEntry)
  );
}

/** A deferral marks only a failure, and only on the tick that deferred it. */
function healDeferredField(result: SnapshotProbeResult): { healDeferred?: McpHealDeferral } {
  return result.status !== "ok" && result.status !== "needs_auth" && result.healDeferred
    ? { healDeferred: result.healDeferred }
    : {};
}

export function buildMcpHealthSnapshot(
  previous: McpHealthSnapshot | undefined,
  results: SnapshotProbeResult[],
  attempts: McpHealAttempt[],
  generatedAt: string,
  suppressions: ReadonlyMap<string, McpHealthSuppression> = new Map(),
): McpHealthSnapshot {
  const previousByKey = new Map((previous?.servers ?? []).map((entry) => [keyOf(entry), entry]));
  const attemptsByKey = new Map<string, McpHealAttempt[]>();
  for (const attempt of attempts) {
    const current = attemptsByKey.get(keyOf(attempt)) ?? [];
    current.push(attempt);
    attemptsByKey.set(keyOf(attempt), current);
  }

  return {
    generatedAt,
    servers: results.map((result) => {
      const previousEntry = previousByKey.get(keyOf(result));
      const isOk = result.status === "ok";
      const suppression = isOk ? undefined : suppressions.get(keyOf(result));
      const newAttempts = attemptsByKey.get(keyOf(result)) ?? [];
      const priorCount = previousEntry?.healAttemptCount ?? previousEntry?.healHistory.length ?? 0;
      const healHistory = [...(previousEntry?.healHistory ?? []), ...newAttempts].slice(-MAX_HEAL_HISTORY);
      return {
        name: result.name,
        agent: result.agent,
        status: result.status,
        lastCheckedAt: generatedAt,
        lastOkAt: isOk ? generatedAt : previousEntry?.lastOkAt,
        firstFailedAt:
          isOk || result.status === "needs_auth" ? undefined : (previousEntry?.firstFailedAt ?? generatedAt),
        lastError: isOk ? undefined : result.error,
        latencyMs: result.latencyMs,
        healHistory,
        healAttemptCount: priorCount + newAttempts.length,
        ...(suppression ? { suppression } : {}),
        ...healDeferredField(result),
      };
    }),
  };
}

export function loadMcpHealthSnapshot(): McpHealthSnapshot | undefined {
  const path = expandHome(MCP_HEALTH_PATH);
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return isMcpHealthSnapshot(parsed) ? parsed : undefined;
  } catch (error) {
    logSkipped("mcp-health/load", error);
    return undefined;
  }
}

export function saveMcpHealthSnapshot(
  results: SnapshotProbeResult[],
  attempts: McpHealAttempt[],
  generatedAt = new Date().toISOString(),
  suppressions: ReadonlyMap<string, McpHealthSuppression> = new Map(),
): McpHealthSnapshot {
  const snapshot = buildMcpHealthSnapshot(loadMcpHealthSnapshot(), results, attempts, generatedAt, suppressions);
  const path = expandHome(MCP_HEALTH_PATH);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomicSync(path, JSON.stringify(snapshot, null, 2), "utf-8");
  } catch (error) {
    logSkipped("mcp-health/write", error);
  }
  return snapshot;
}

/**
 * Failures an operator can act on.
 *
 * A suppressed entry is excluded: the catalog already states that this status
 * is expected and unfixable from here (Figma's per-client OAuth, for example,
 * puts the token in each agent's own credential store where the probe cannot
 * see it). Counting those as errors trains people to ignore the number, which
 * costs more than the entry is worth.
 */
export function unhealthyMcpEntries(snapshot: McpHealthSnapshot | undefined): McpHealthEntry[] {
  return actionableFailures(snapshot).filter((entry) => !isAuthErrorText(entry.lastError));
}

function actionableFailures(snapshot: McpHealthSnapshot | undefined): McpHealthEntry[] {
  return (snapshot?.servers ?? []).filter(
    (entry) =>
      entry.status !== "ok" &&
      entry.status !== "needs_auth" &&
      !entry.status.startsWith("skipped_") &&
      !entry.suppression,
  );
}

const AUTH_ERROR_PATTERN = /\b(401|403)\b|Unauthorized|Forbidden|not logged in|login required/i;

/** A rejected or missing credential. A sync or restart cannot fix it; only a login can. */
export function isAuthErrorText(text: string | undefined): boolean {
  return AUTH_ERROR_PATTERN.test(text ?? "");
}

/** Pairs that require a login in the agent. */
export function needsLoginMcpEntries(snapshot: McpHealthSnapshot | undefined): McpHealthEntry[] {
  const pendingSignIn = (snapshot?.servers ?? []).filter(
    (entry) => entry.status === "needs_auth" && !entry.suppression,
  );
  return [...pendingSignIn, ...actionableFailures(snapshot).filter((entry) => isAuthErrorText(entry.lastError))];
}

export function mcpLoginCommand(name: string): string {
  return catalogServerName(name).includes("github")
    ? "gh auth login"
    : `agentbrew mcp setup ${catalogServerName(name)}`;
}

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Failing pairs with no ok probe for more than a day.
 *
 * Probes time out for a while when the machine is busy and then recover on
 * their own. A day without one ok probe is a real outage, not load noise.
 */
export function staleMcpEntries(snapshot: McpHealthSnapshot | undefined, now: Date = new Date()): McpHealthEntry[] {
  return unhealthyMcpEntries(snapshot).filter((entry) => {
    const since = entry.lastOkAt ?? entry.firstFailedAt;
    return since !== undefined && now.getTime() - new Date(since).getTime() > STALE_AFTER_MS;
  });
}

export function checkMcpStaleDrift(
  snapshot: McpHealthSnapshot | undefined = loadMcpHealthSnapshot(),
  now: Date = new Date(),
  isDeployed: (agent: string, server: string) => boolean = () => true,
): DriftItem[] {
  const entries = staleMcpEntries(snapshot, now).filter((entry) => isDeployed(entry.agent, entry.name));
  return entries.map((entry) => {
    const since = entry.lastOkAt ?? entry.firstFailedAt ?? now.toISOString();
    const days = Math.floor((now.getTime() - new Date(since).getTime()) / STALE_AFTER_MS);
    return {
      agent: entry.agent,
      type: "mcp-stale",
      detail: `${entry.name} has had no ok probe for ${days}d (${entry.status}) — run \`agentbrew mcp probe ${entry.name} --deep\``,
    };
  });
}

/** Failing pairs whose heal the latest tick deferred, for example under high load. */
export function healDeferredMcpEntries(snapshot: McpHealthSnapshot | undefined): McpHealthEntry[] {
  return (snapshot?.servers ?? []).filter((entry) => entry.status !== "ok" && Boolean(entry.healDeferred));
}

/** Entries held back by a catalog suppression, for `--verbose` style reporting. */
export function suppressedMcpEntries(snapshot: McpHealthSnapshot | undefined): McpHealthEntry[] {
  return (snapshot?.servers ?? []).filter((entry) => Boolean(entry.suppression));
}

/**
 * Catalog name behind a deployed entry.
 *
 * mcpm-managed clients get the server as `mcpm_<name>`, so a lookup by the
 * deployed name alone misses every suppression on those agents.
 */
export function catalogServerName(deployedName: string): string {
  return deployedName.startsWith(MCPM_PREFIX) ? deployedName.slice(MCPM_PREFIX.length) : deployedName;
}

function matchesSuppression(result: ProbeResult, suppression: CatalogMcpProbeSuppression): boolean {
  return !suppression.statuses?.length || suppression.statuses.includes(result.status);
}

/**
 * True when the catalog declares this failure expected, so the heal loop should
 * leave it alone instead of burning a repair attempt every tick.
 */
export function isSuppressedFailure(
  result: ProbeResult,
  suppressionByServer: ReadonlyMap<string, CatalogMcpProbeSuppression>,
): boolean {
  const suppression = suppressionByServer.get(catalogServerName(result.name));
  return Boolean(suppression && matchesSuppression(result, suppression));
}

/**
 * Turn the catalog's name-keyed suppression map into the `agent:name` keying
 * `buildMcpHealthSnapshot` looks up, keeping only failures whose status the
 * catalog actually declared.
 */
export function resolveProbeSuppressions(
  results: ProbeResult[],
  suppressionByServer: ReadonlyMap<string, CatalogMcpProbeSuppression>,
): Map<string, McpHealthSuppression> {
  const resolved = new Map<string, McpHealthSuppression>();
  for (const result of results) {
    if (result.status === "ok") continue;
    const suppression = suppressionByServer.get(catalogServerName(result.name));
    if (!suppression || !matchesSuppression(result, suppression)) continue;
    resolved.set(keyOf(result), { reason: suppression.reason, retryPolicy: suppression.retryPolicy });
  }
  return resolved;
}

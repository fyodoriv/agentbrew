import { existsSync } from "node:fs";
import { loadState } from "../state.js";
import { backupIsFresh, newestBackupInDir, verifySqliteBackup } from "./backup.js";
import { describeBootstrapFailure } from "./bootstrap-failure.js";
import {
  MEMORY_BACKUP_MAX_AGE_SEC,
  MEMORY_MCP_URL,
  MEMORY_OLDER_PINNED_SPECS,
  MEMORY_PINNED_SPEC,
} from "./constants.js";
import { installedMemoryJobPin } from "./db-guard.js";
import { memoryEnabledSince } from "./enable.js";
import { invokeMemory } from "./invoke.js";
import {
  memoryLaunchAgentSupported,
  memoryMaintenanceLaunchAgentStatus,
  newestPreUpgradeRestore,
} from "./launchagent.js";
import {
  type MemoryBootstrapProbe,
  type MemoryToolsListProbe,
  mcpInitializeHealthy,
  probeMemoryBootstrapProfile,
  probeMemoryToolsList,
} from "./mcp-client.js";
import { memoryMaintainMarkerPath, resolveMemoryBackupsDir, resolveMemoryDbPath } from "./paths.js";
import { checkProjectMemorySync, type ProjectMemorySyncCheck } from "./project-sync.js";
import { readProjectMemorySyncLedger } from "./project-sync-ledger.js";
import { missingFoldersAdvice, waitingCleanupLine } from "./project-sync-rows.js";
import { readProjectMemorySyncSchedulerReceipt } from "./project-sync-scheduler-receipt.js";
import type { MemoryRoundTrip } from "./round-trip.js";

export interface MemoryDoctorCheck {
  name: string;
  ok: boolean;
  detail?: string;
  severity?: "advisory";
}

export interface MemoryDoctorReport {
  ok: boolean;
  checks: MemoryDoctorCheck[];
}

export interface MemoryDoctorDeps {
  mcpHealthy?: () => Promise<boolean>;
  /** A boolean, or the retrying probe's result so the doctor can say why tools/list failed. */
  toolsListHealthy?: () => Promise<boolean | MemoryToolsListProbe>;
  /** A boolean, or the probe's result so the doctor can say why no profile came. */
  bootstrapHealthy?: () => Promise<boolean | MemoryBootstrapProbe>;
  /** The newest bootstrap error in the memory job's log. */
  bootstrapServerError?: () => string | undefined;
  checkDb?: () => boolean;
  newestBackup?: () => string | undefined;
  backupFresh?: (path: string) => boolean;
  verifyBackup?: (path: string) => boolean;
  projectSyncCheck?: () => ProjectMemorySyncCheck;
  now?: () => Date;
  launchAgentSupported?: () => boolean;
  maintainLaunchAgentStatus?: () => { installed: boolean; loaded: boolean; disabled: boolean };
  maintainMarkerPath?: () => string;
  memoryEnabledSince?: () => number | undefined;
  /** The pin of the installed daemon job: undefined without a job, null when unreadable. */
  installedPin?: () => string | null | undefined;
  /** Opt-in: the doctor writes one synthetic record only when this is set. */
  roundTrip?: () => Promise<MemoryRoundTrip>;
  preUpgradeRestore?: () => { dbBackup: string; command: string } | undefined;
}

const PROJECT_MEMORY_SYNC_MAX_AGE_MS = 26 * 60 * 60 * 1_000;
const MAINTAIN_MARKER_GRACE_MS = 24 * 60 * 60 * 1_000;

function projectMemorySyncDoctorCheck(check: ProjectMemorySyncCheck, now: Date): MemoryDoctorCheck {
  if (check.status === "none") {
    return { name: "project_memory_sync", ok: true, severity: "advisory", detail: "no project-memory stores" };
  }
  if (check.status === "drifted") {
    return {
      name: "project_memory_sync",
      ok: false,
      severity: "advisory",
      detail: `${check.stale}/${check.stores} stores need sync`,
    };
  }
  const lastSuccessful = check.lastSuccessfulAt ? Date.parse(check.lastSuccessfulAt) : Number.NaN;
  const fresh = Number.isFinite(lastSuccessful) && now.getTime() - lastSuccessful <= PROJECT_MEMORY_SYNC_MAX_AGE_MS;
  return {
    name: "project_memory_sync",
    ok: fresh,
    severity: "advisory",
    detail: fresh
      ? `${check.stores} stores up to date`
      : `${check.stores} stores up to date but no successful sync within 26 hours`,
  };
}

function addPackagePinCheck(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): void {
  const pin = (deps.installedPin ?? installedMemoryJobPin)();
  if (pin === undefined) return;
  if (pin === MEMORY_PINNED_SPEC) {
    checks.push({ name: "package_pin", ok: true, detail: pin });
    return;
  }
  const next = MEMORY_OLDER_PINNED_SPECS.includes(pin ?? "")
    ? "run `agentbrew memory upgrade`"
    : "update agentbrew if the installed pin is newer, else run `agentbrew report`";
  checks.push({
    name: "package_pin",
    ok: false,
    detail: `installed ${pin ?? "pin cannot be read"}, expected ${MEMORY_PINNED_SPEC}. Next: ${next}`,
  });
}

async function addRoundTripCheck(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): Promise<void> {
  if (!deps.roundTrip) return;
  const trip = await deps.roundTrip();
  checks.push({
    name: "round_trip",
    ok: trip.ok,
    detail: trip.ok ? "stored, recalled and deleted one synthetic record" : `${trip.step} failed: ${trip.detail}`,
  });
}

/** Shown after any upgrade, so a crash during one still leaves the way back in view. */
function addPreUpgradeBackupCheck(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): void {
  const restore = (deps.preUpgradeRestore ?? newestPreUpgradeRestore)();
  if (!restore) return;
  checks.push({
    name: "pre_upgrade_backup",
    ok: true,
    severity: "advisory",
    detail: `${restore.dbBackup}. Restore only if an upgrade broke memory (drops records saved after the backup): ${restore.command}`,
  });
}

function addSchemaCheck(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): void {
  let blocked: string | undefined;
  const checkDb =
    deps.checkDb ??
    (() => {
      const result = invokeMemory(["check-db"]);
      if (result.blocked) blocked = result.stderr;
      return result.ok;
    });
  const healthy = checkDb();
  checks.push({ name: "schema", ok: healthy, detail: healthy ? "healthy" : (blocked ?? "check-db failed") });
}

function addBackupCheck(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): void {
  const backupPath = (
    deps.newestBackup ?? (() => newestBackupInDir(resolveMemoryBackupsDir(), resolveMemoryDbPath()))
  )();
  if (!backupPath) {
    checks.push({ name: "backup", ok: false, detail: "newest backup missing" });
    return;
  }
  const fresh = (deps.backupFresh ?? ((path) => backupIsFresh(path, MEMORY_BACKUP_MAX_AGE_SEC)))(backupPath);
  const verified = (deps.verifyBackup ?? ((path) => verifySqliteBackup(path).ok))(backupPath);
  checks.push({
    name: "backup",
    ok: fresh && verified,
    detail: `${backupPath.split("/").pop()} fresh=${fresh} verified=${verified}`,
  });
}

function addMissingMaintainMarkerCheck(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): void {
  const now = (deps.now ?? (() => new Date()))();
  const enabledSince = (deps.memoryEnabledSince ?? (() => memoryEnabledSince(loadState())))();
  if (enabledSince === undefined || now.getTime() - enabledSince <= MAINTAIN_MARKER_GRACE_MS) return;
  checks.push({
    name: "maintain_marker",
    ok: false,
    detail: "maintenance never succeeded — run agentbrew memory maintain",
  });
}

function addMaintenanceChecks(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): void {
  const marker = (deps.maintainMarkerPath ?? memoryMaintainMarkerPath)();
  if (existsSync(marker)) {
    const fresh = backupIsFresh(marker, MEMORY_BACKUP_MAX_AGE_SEC);
    checks.push({ name: "maintain_marker", ok: fresh, detail: marker });
  } else {
    addMissingMaintainMarkerCheck(checks, deps);
  }
  if (!(deps.launchAgentSupported ?? memoryLaunchAgentSupported)()) return;
  const maintain = (deps.maintainLaunchAgentStatus ?? memoryMaintenanceLaunchAgentStatus)();
  if (!maintain.installed) return;
  checks.push({
    name: "maintain_launchagent",
    ok: maintain.loaded || maintain.disabled,
    detail: maintain.disabled
      ? "explicitly disabled"
      : maintain.loaded
        ? "registered"
        : "plist present but unloaded — run agentbrew memory fix",
  });
}

function addProjectMemorySyncAdvisory(checks: MemoryDoctorCheck[], deps: MemoryDoctorDeps): void {
  const projectSync = (deps.projectSyncCheck ?? (() => checkProjectMemorySync()))();
  const now = (deps.now ?? (() => new Date()))();
  checks.push(projectMemorySyncDoctorCheck(projectSync, now));
  const { cleanupWaiting, missingFolders = [] } = projectSync;
  const details = [];
  if (cleanupWaiting) details.push(waitingCleanupLine(cleanupWaiting, missingFolders.length));
  if (missingFolders.length) details.push(missingFoldersAdvice(missingFolders));
  if (details.length) {
    checks.push({ name: "project_memory_cleanup", ok: true, severity: "advisory", detail: details.join(" ") });
  }
}

function toolsListFailureDetail(probe: boolean | MemoryToolsListProbe): string {
  if (typeof probe === "boolean") return "empty or unavailable";
  const tries = `${probe.attempts} ${probe.attempts === 1 ? "try" : "tries"}`;
  if (probe.failure === "timeout") return `timed out after ${tries}: ${probe.detail}`;
  if (probe.failure === "empty") return `empty tool set after ${tries}`;
  return `unavailable after ${tries}: ${probe.detail}`;
}

export async function runMemoryReadinessDoctor(deps: MemoryDoctorDeps = {}): Promise<MemoryDoctorReport> {
  const checks: MemoryDoctorCheck[] = [];
  const mcpOk = await (deps.mcpHealthy ?? (() => mcpInitializeHealthy()))();
  checks.push({
    name: "mcp_initialize",
    ok: mcpOk,
    detail: mcpOk ? MEMORY_MCP_URL : "unavailable",
  });

  const toolsList = mcpOk ? await (deps.toolsListHealthy ?? (() => probeMemoryToolsList()))() : false;
  const toolsListOk = typeof toolsList === "boolean" ? toolsList : toolsList.ok;
  checks.push({
    name: "mcp_tools_list",
    ok: toolsListOk,
    detail: toolsListOk ? "non-empty tools/list" : toolsListFailureDetail(toolsList),
  });

  const bootstrap =
    mcpOk && toolsListOk ? await (deps.bootstrapHealthy ?? (() => probeMemoryBootstrapProfile()))() : false;
  const bootstrapOk = typeof bootstrap === "boolean" ? bootstrap : bootstrap.ok;
  checks.push({
    name: "bootstrap_profile",
    ok: bootstrapOk,
    detail: bootstrapOk ? "enabled" : describeBootstrapFailure(bootstrap, deps.bootstrapServerError),
  });
  return { ok: checks.every((check) => check.ok), checks };
}

export async function runMemoryDoctor(deps: MemoryDoctorDeps = {}): Promise<MemoryDoctorReport> {
  const readiness = await runMemoryReadinessDoctor(deps);
  const checks: MemoryDoctorCheck[] = [...readiness.checks];
  addPackagePinCheck(checks, deps);
  await addRoundTripCheck(checks, deps);
  addSchemaCheck(checks, deps);
  addBackupCheck(checks, deps);
  addPreUpgradeBackupCheck(checks, deps);
  addMaintenanceChecks(checks, deps);
  addProjectMemorySyncAdvisory(checks, deps);

  const ok = checks.filter((check) => check.severity !== "advisory").every((check) => check.ok);
  return { ok, checks };
}

export function buildMemoryStatusJson(): Record<string, unknown> {
  const dbPath = resolveMemoryDbPath();
  const backupsDir = resolveMemoryBackupsDir();
  const newest = newestBackupInDir(backupsDir, dbPath);
  const projectSync = readProjectMemorySyncLedger();
  const schedulerReceipt = readProjectMemorySyncSchedulerReceipt();
  return {
    mcpUrl: MEMORY_MCP_URL,
    dbPath,
    backupsDir,
    newestBackup: newest ?? null,
    dbExists: existsSync(dbPath),
    projectMemorySync: projectSync
      ? {
          status: projectSync.status,
          stores: Object.keys(projectSync.stores).length,
          lastAttemptedAt: projectSync.lastAttemptedAt,
          lastSuccessfulAt: projectSync.lastSuccessfulAt ?? null,
        }
      : null,
    projectMemoryScheduler: schedulerReceipt
      ? {
          outcome: schedulerReceipt.outcome,
          scheduledAt: schedulerReceipt.scheduledAt,
          completedAt: schedulerReceipt.completedAt,
          elapsedMs: schedulerReceipt.elapsedMs,
          stores: schedulerReceipt.stores,
          synced: schedulerReceipt.synced,
          skipped: schedulerReceipt.skipped,
          unchanged: schedulerReceipt.unchanged,
        }
      : null,
  };
}

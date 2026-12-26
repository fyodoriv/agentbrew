import { mkdirSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Command, Option } from "commander";
import { reportFinding } from "../core/events.js";
import { newestBackupInDir, rotateMemoryBackup, verifySqliteBackup, writeMemoryBackup } from "../memory/backup.js";
import { type ConfidenceRepairResult, repairTextConfidence } from "../memory/confidence-repair.js";
import { MEMORY_BACKUP_KEEP, MEMORY_MAINTENANCE_TRACE_ENV, MEMORY_MCP_URL } from "../memory/constants.js";
import { acquireMemoryDbLock, MEMORY_DB_BUSY, memoryDbBlockReason } from "../memory/db-guard.js";
import {
  disableMemory,
  enableMemory,
  enableMemoryInState,
  getMemoryPackSearchPaths,
  isMemoryEnabled,
  type MemoryEnableResult,
} from "../memory/enable.js";
import { buildMemoryStatusJson, runMemoryDoctor, runMemoryReadinessDoctor } from "../memory/health.js";
import { invokeMemory, invokeMemoryMaintenance } from "../memory/invoke.js";
import {
  installMemoryLaunchAgents,
  isMemoryLaunchAgentInstalled,
  kickstartMemoryDaemon,
  memoryLaunchAgentIdentity,
  memoryLaunchAgentSupported,
  memoryMaintenanceLaunchAgentStatus,
  newestPreUpgradeRestore,
  rollbackMemoryDaemonUpgrade,
  serveManagedMemory,
  upgradeMemoryLaunchAgents,
} from "../memory/launchagent.js";
import {
  buildMemoryTransportReport,
  createFetchMemoryMcpClient,
  mcpBootstrapProfileHealthy,
  probeMemoryToolsList,
  waitForMemoryMcpHealthy,
} from "../memory/mcp-client.js";
import {
  discoverPacks,
  type PackReconcileResult,
  reconcileAllInstalledPacks,
  reconcileInstalledPack,
  resolvePackDir,
  uninstallPack,
} from "../memory/pack-reconcile.js";
import { memoryMaintainMarkerPath, resolveMemoryBackupsDir, resolveMemoryDbPath } from "../memory/paths.js";
import {
  checkProjectMemorySync,
  type ForgottenProjectMemoryStores,
  forgetAllMissingProjectMemoryStores,
  forgetMissingProjectMemoryStore,
  type ProjectMemorySyncCheck,
  type ProjectMemorySyncResult,
  type ProjectMemorySyncStoreResult,
  syncClaudeProjectMemories,
} from "../memory/project-sync.js";
import {
  FORGET_MISSING_WARNING,
  FORGET_OTHER_ROOTS_WARNING,
  forgetMissingCommand,
  missingFoldersAdvice,
} from "../memory/project-sync-rows.js";
import {
  writeProjectMemorySyncErrorReceipt,
  writeProjectMemorySyncResultReceipt,
} from "../memory/project-sync-scheduler-receipt.js";
import { probeMemoryRoundTrip } from "../memory/round-trip.js";
import { loadState, requireState, saveState } from "../state.js";

const builtinFixturePack = join(fileURLToPath(new URL(".", import.meta.url)), "../memory/fixtures/example-pack");

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

const REPAIR_IDS_SHOWN = 20;

function idList(ids: string[]): string {
  const shown = ids.slice(0, REPAIR_IDS_SHOWN).join(", ");
  return ids.length > REPAIR_IDS_SHOWN ? `${shown} (+${ids.length - REPAIR_IDS_SHOWN} more)` : shown;
}

/** Prints ids, counts and single-word confidence values, never record content. */
export function presentConfidenceRepair(result: ConfidenceRepairResult, apply: boolean): void {
  const deleted = result.deletedText
    ? `Deleted records with a text value: ${result.deletedText}. The profile does not read them, so they are left.`
    : undefined;
  if (result.total === 0) {
    console.log("No memory record has a text confidence value.");
    if (deleted) console.log(deleted);
    return;
  }
  console.log(
    `Memory records with a text confidence value: ${result.total} (${result.convertibleIds.length} can be converted, ${result.total - result.convertibleIds.length} cannot)`,
  );
  if (result.convertibleIds.length > 0) console.log(`  can be converted: ${idList(result.convertibleIds)}`);
  if (result.otherIds.length > 0) {
    console.log(`  left as they are: ${idList(result.otherIds)}`);
    const values = result.otherLabels.map(({ label, count }) => `${JSON.stringify(label)} (${count})`);
    console.log(`  their values: ${idList(values)}. The profile can still fail on them.`);
  }
  if (deleted) console.log(deleted);
  if (!apply) {
    if (result.convertibleIds.length > 0) {
      console.log("Dry run, nothing changed. Next: run `agentbrew memory repair-confidence --apply`.");
    }
    return;
  }
  if (result.backup) {
    console.log(`Backup written and verified: ${result.backup}`);
    console.log(`Daily backup rotation keeps the newest ${MEMORY_BACKUP_KEEP}. Copy this one if you want to keep it.`);
  }
  console.log(`Converted ${result.converted} record${result.converted === 1 ? "" : "s"} to a number.`);
}

function defaultPackSearchPaths(): string[] {
  const state = loadState();
  if (!state) return [builtinFixturePack];
  return getMemoryPackSearchPaths(state, [builtinFixturePack]);
}

interface ProjectMemorySyncCommandOptions {
  dryRun?: boolean;
  force?: boolean;
  quiet?: boolean;
  json?: boolean;
  check?: boolean;
  forgetMissing?: string;
  forgetAllMissing?: boolean;
  includeOtherRoots?: boolean;
}

function presentProjectMemoryCheck(result: ProjectMemorySyncCheck, options: ProjectMemorySyncCommandOptions): void {
  if (result.status === "drifted") reportFinding();
  if (options.json) {
    printJson({ ...result, daemonHealth: "unchecked" });
    return;
  }
  if (result.status === "none") {
    console.log("memory-sync: no project memory stores with content");
  } else if (result.status === "drifted") {
    console.log(`memory-sync: ${result.stale}/${result.stores} stores need sync`);
  } else {
    console.log(`memory-sync: ${result.stores} stores up to date`);
  }
  if (result.missingFolders) console.log(`memory-sync: ${missingFoldersAdvice(result.missingFolders)}`);
  console.log("memory-sync: offline freshness check (daemon health unchecked)");
}

function presentProjectMemoryPreview(store: ProjectMemorySyncStoreResult): void {
  const unread = store.detail ? " — rows not read, delete preview unavailable" : "";
  console.log(`memory-sync: would sync ${store.slug} (${store.files} files)${unread}`);
  for (const row of store.wouldDelete ?? []) console.log(`memory-sync:   likely delete ${row}`);
}

function projectMemoryForgetHint(store: ProjectMemorySyncStoreResult) {
  if (store.missingProjectFolder === undefined) return undefined;
  return {
    forgetCommand: forgetMissingCommand(store.missingProjectFolder),
    forgetWarning: FORGET_MISSING_WARNING,
  };
}

function presentProjectMemoryStore(store: ProjectMemorySyncStoreResult): void {
  if (store.detail === "directory-missing") {
    console.log(`memory-sync: ${store.slug} — memory folder missing, rows kept`);
    const hint = projectMemoryForgetHint(store);
    if (hint) console.log(`  If the folder is gone for good, run ${hint.forgetCommand}\n  ${hint.forgetWarning}`);
    return;
  }
  if (store.status === "would-sync") {
    presentProjectMemoryPreview(store);
  } else if (store.status === "unchanged") {
    console.log(`memory-sync: ${store.slug} — up to date`);
  } else if (store.detail === "tool-error") {
    console.log(`memory-sync: ${store.slug} — failed: ${store.error ?? "tool error"}`);
  } else if (store.detail === "not-saved") {
    const files = store.unsaved?.join(", ") ?? "";
    console.log(`memory-sync: ${store.slug} — could not confirm sync (${files}), will retry`);
  } else if (store.detail === "busy") {
    console.log(`memory-sync: ${store.slug} — another sync is running, skipped`);
  } else if (store.status === "skipped") {
    console.log(`memory-sync: ${store.slug} — daemon unavailable, skipped`);
  } else {
    console.log(`memory-sync: ${store.slug} — ${store.files} files, ${store.chunksStored ?? 0} new chunks`);
  }
}

function presentOldRowCounts(result: ProjectMemorySyncResult, dryRun: boolean | undefined): void {
  const total = (count: (store: ProjectMemorySyncStoreResult) => number | undefined) =>
    result.results.reduce((sum, store) => sum + (count(store) ?? 0), 0);
  const removed = dryRun
    ? `likely to delete ${total((store) => store.wouldDelete?.length)}`
    : `deleted ${total((store) => store.deleted)}`;
  console.log(`memory-sync: ${removed} old rows, skipped ${total((store) => store.notSure)} rows or files (not sure)`);
}

/** A quiet run skips the per-store lines, but must still say why cleanup is paused. */
function presentProjectMemoryStores(result: ProjectMemorySyncResult, quiet: boolean | undefined): void {
  if (!quiet) {
    for (const store of result.results) presentProjectMemoryStore(store);
    return;
  }
  const folders = result.results.flatMap((store) => store.missingProjectFolder ?? []);
  if (folders.length > 0) console.log(`memory-sync: ${missingFoldersAdvice(folders)}`);
}

function presentProjectMemorySync(result: ProjectMemorySyncResult, options: ProjectMemorySyncCommandOptions): void {
  // An unavailable daemon exits zero (best effort); a tool that answered with
  // an error is a real failure and must not look like a sync.
  const toolErrors = result.results.filter((store) => store.detail === "tool-error");
  if (toolErrors.length > 0) process.exitCode = 1;
  if (options.json) {
    printJson({ ...result, results: result.results.map((store) => ({ ...store, ...projectMemoryForgetHint(store) })) });
    return;
  }
  presentProjectMemoryStores(result, options.quiet);
  if (result.status === "none") {
    console.log("memory-sync: no project memory stores with content");
    return;
  }
  const action = options.dryRun ? "would sync" : "synced";
  const unchanged = result.unchanged > 0 ? ` (${result.unchanged} up to date)` : "";
  const unavailable = result.results.filter(
    (store) => store.status === "skipped" && store.detail === "daemon-unavailable",
  ).length;
  const waiting = result.skipped - unavailable - toolErrors.length;
  const pending = waiting > 0 ? ` (${waiting} not confirmed or busy, will retry)` : "";
  const skipped = unavailable > 0 ? ` (${unavailable} skipped — daemon unavailable)` : "";
  const failed = toolErrors.length > 0 ? ` (${toolErrors.length} failed)` : "";
  console.log(
    `memory-sync: ${result.synced}/${result.stores} stores ${action}${unchanged}${skipped}${pending}${failed}`,
  );
  presentOldRowCounts(result, options.dryRun);
  for (const store of toolErrors) {
    if (options.quiet) console.error(`memory-sync: ${store.slug} — failed: ${store.error ?? "tool error"}`);
  }
}

/** Printed before the removal, so the list is on screen while the ledger is still whole. */
function printForgetList(result: ForgottenProjectMemoryStores, verb: string): void {
  console.log(`memory-sync: ${verb} ${result.missing.length} missing project folders`);
  for (const folder of result.missing) console.log(`memory-sync:   ${folder}`);
  if (result.otherRoots.length > 0) {
    console.log(`memory-sync: ${verb} ${result.otherRoots.length} entries of other projects roots`);
    for (const { folder, root } of result.otherRoots) {
      console.log(`memory-sync:   ${folder} (root: ${root ?? "unknown"})`);
    }
    console.log(`memory-sync: ${FORGET_OTHER_ROOTS_WARNING}`);
  }
  for (const folder of result.busy) console.log(`memory-sync:   busy, kept: ${folder}`);
  if (result.missing.length > 0) console.log(`memory-sync: ${FORGET_MISSING_WARNING}`);
}

function runForgetAllMissing(options: ProjectMemorySyncCommandOptions): void {
  const { dryRun, includeOtherRoots, forgetAllMissing, json } = options;
  if (!forgetAllMissing) throw new Error("--include-other-roots works only with --forget-all-missing.");
  forgetAllMissingProjectMemoryStores({
    dryRun,
    includeOtherRoots,
    beforeRemove: (list) => {
      if (json) printJson({ ...list, dryRun: dryRun ?? false });
      else printForgetList(list, dryRun ? "would forget" : "forgetting");
    },
  });
}

/** The options that only edit the sync ledger. Returns false when none was asked for. */
function runLedgerEdit(options: ProjectMemorySyncCommandOptions): boolean {
  if (options.forgetAllMissing || options.includeOtherRoots) {
    runForgetAllMissing(options);
    return true;
  }
  if (options.forgetMissing === undefined) return false;
  forgetMissingProjectMemoryStore(options.forgetMissing);
  if (options.json) printJson({ forgotten: true });
  else console.log("memory-sync: removed the missing store from the ledger. Run sync-projects to resume cleanup.");
  return true;
}

async function runProjectMemorySyncCommand(options: ProjectMemorySyncCommandOptions): Promise<void> {
  if (runLedgerEdit(options)) return;
  if (options.check) {
    presentProjectMemoryCheck(checkProjectMemorySync({ force: options.force }), options);
    return;
  }
  const receiptOptions = {
    path: process.env.AGENTBREW_MEMORY_SYNC_RECEIPT_PATH,
    scheduledAt: process.env.AGENTBREW_MEMORY_SYNC_SCHEDULED_AT,
    startedAt: process.env.AGENTBREW_MEMORY_SYNC_STARTED_AT,
  };
  try {
    const result = await syncClaudeProjectMemories({ dryRun: options.dryRun, force: options.force });
    if (receiptOptions.path) {
      try {
        writeProjectMemorySyncResultReceipt(result, receiptOptions);
      } catch {
        // The SessionEnd hook is non-blocking. A receipt failure must not
        // turn a completed sync into a Claude shutdown failure.
      }
    }
    presentProjectMemorySync(result, options);
  } catch (error) {
    if (receiptOptions.path) {
      try {
        writeProjectMemorySyncErrorReceipt(receiptOptions);
      } catch {
        // Preserve the original command error if receipt persistence fails.
      }
    }
    throw error;
  }
}

function maintenanceLaunchAgentFailure(launchAgent: { maintainLoaded?: boolean; maintainDisabled?: boolean }): string {
  return launchAgent.maintainLoaded === false && !launchAgent.maintainDisabled
    ? "memory maintenance LaunchAgent unavailable"
    : "";
}

type MaintenanceStage = "upstream" | "upstream-failed" | "backup" | "backup-failed" | "success-marker" | "complete";

function logMaintenanceStage(stage: MaintenanceStage): void {
  if (process.env[MEMORY_MAINTENANCE_TRACE_ENV] !== "1") return;
  try {
    // Write before synchronous work so a process kill cannot lose a buffered marker.
    writeSync(2, `agentbrew memory maintain pid=${process.pid} stage=${stage}\n`);
  } catch {
    // A diagnostic output error must not interrupt the backup.
  }
}

/** One lock over the schema check and the backup, so an upgrade cannot start between them. */
function performMemoryMaintenance() {
  const release = acquireMemoryDbLock();
  if (!release) {
    const result = { ok: false, status: null, stdout: "", stderr: MEMORY_DB_BUSY, command: "", blocked: true };
    return { result, backup: null };
  }
  try {
    return runMemoryMaintenance();
  } finally {
    release();
  }
}

function runMemoryMaintenance() {
  logMaintenanceStage("upstream");
  const result = invokeMemoryMaintenance();
  logMaintenanceStage(result.ok ? "backup" : "upstream-failed");
  // Upstream maintain checks the schema only; write the daily backup here.
  const backup = result.ok ? rotateMemoryBackup(resolveMemoryDbPath(), resolveMemoryBackupsDir()) : null;
  if (backup && !backup.ok) {
    logMaintenanceStage("backup-failed");
    result.ok = false;
    result.stderr = `${result.stderr}\nmemory backup failed: ${backup.error}`.trim();
  }
  if (result.ok) {
    logMaintenanceStage("success-marker");
    recordMemoryMaintenanceSuccess();
    logMaintenanceStage("complete");
  }
  return { result, backup };
}

function recordMemoryMaintenanceSuccess(): void {
  const marker = memoryMaintainMarkerPath();
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, `${new Date().toISOString()}\n`, "utf-8");
}

function daemonLaunchAgentFailure(launchAgent: { daemonLoaded?: boolean }): string {
  return launchAgent.daemonLoaded === false ? "memory daemon LaunchAgent unavailable" : "";
}

async function repairMemoryRuntime(): Promise<{
  ok: boolean;
  mcpHealthy: boolean;
  bootstrapHealthy: boolean;
  launchAgent: {
    installed: boolean;
    upgradeBlocked?: boolean;
    changed?: boolean;
    daemonRestarted?: boolean;
    daemonLoaded?: boolean;
    maintainLoaded?: boolean;
    maintainDisabled?: boolean;
    reason?: string;
  };
  maintainOk: boolean;
  command: string;
  stderr?: string;
  failureMessage?: string;
}> {
  const supported = memoryLaunchAgentSupported();
  const launchAgent = supported
    ? installMemoryLaunchAgents()
    : { installed: false, changed: false, upgradeBlocked: false, reason: "no boot persistence on non-macOS" };
  if (launchAgent.upgradeBlocked) {
    return {
      ok: false,
      mcpHealthy: false,
      bootstrapHealthy: false,
      launchAgent,
      maintainOk: false,
      command: "",
      failureMessage: launchAgent.reason,
    };
  }
  // Retries before the kickstart below: `kickstart -k` kills a busy but healthy daemon.
  let mcpHealthy = launchAgent.changed ? await waitForMemoryMcpHealthy() : (await probeMemoryToolsList()).ok;
  if (!mcpHealthy && supported) {
    kickstartMemoryDaemon();
    mcpHealthy = await waitForMemoryMcpHealthy();
  }
  const bootstrapHealthy = mcpHealthy && (await mcpBootstrapProfileHealthy());
  const { result: maintenance } = performMemoryMaintenance();
  const failures = [
    !mcpHealthy ? "memory MCP unavailable" : "",
    !bootstrapHealthy ? "behavioral bootstrap unavailable" : "",
    daemonLaunchAgentFailure(launchAgent),
    maintenanceLaunchAgentFailure(launchAgent),
    !maintenance.ok ? maintenance.stderr || "memory maintain failed" : "",
  ].filter(Boolean);
  return {
    ok: failures.length === 0,
    mcpHealthy,
    bootstrapHealthy,
    launchAgent,
    maintainOk: maintenance.ok,
    command: maintenance.command,
    stderr: maintenance.stderr || undefined,
    failureMessage: failures.join("; ") || undefined,
  };
}

function presentMemoryDoctorReport(
  report: Awaited<ReturnType<typeof runMemoryDoctor>>,
  options: { json?: boolean },
): void {
  if (options.json) {
    printJson(report);
  } else {
    for (const check of report.checks) {
      const marker = check.ok ? "✓" : check.severity === "advisory" ? "!" : "✗";
      console.log(`${marker} ${check.name}${check.detail ? `: ${check.detail}` : ""}`);
    }
  }
  if (!report.ok) reportFinding();
}

function presentMemoryTransportReport(
  report: Awaited<ReturnType<typeof buildMemoryTransportReport>>,
  options: { json?: boolean },
): void {
  if (options.json) {
    printJson(report);
  } else {
    console.log(`Endpoint: ${report.endpoint.url}`);
    console.log(`Loopback-only: ${report.endpoint.loopbackOnly}`);
    console.log(`Discovery: ${report.availability.ok ? "available" : report.availability.detail}`);
    console.log(`Legacy session: ${report.session.detail}`);
    console.log(`Invalid Origin policy: ${report.origin.policy}`);
    console.log(`Unauthenticated discovery: ${report.unauthenticatedAccess.accepted ? "accepted" : "unavailable"}`);
    for (const agent of report.primaryAgents) {
      console.log(
        `${agent.agent}: ${agent.detected ? "detected" : "not detected"}, ${agent.delivery}, ${
          agent.currentEndpointSupported ? "state-managed endpoint" : "missing managed endpoint"
        }`,
      );
    }
    console.log("Hardening gate: not ready until every primary client has current-spec/auth compatibility evidence.");
  }
  if (!report.availability.ok) process.exitCode = 1;
}

function presentMemoryEnabled(launchAgent: MemoryEnableResult["launchAgent"], daemonNotLoaded: boolean): void {
  console.log("Memory enabled — shared MCP URL wired into agentbrew state.");
  if (daemonNotLoaded) printDaemonNotLoaded(launchAgent);
  else if (launchAgent.installed) console.log("LaunchAgent installed (macOS).");
  else if (launchAgent.reason) console.log(launchAgent.reason);
}

function printDaemonNotLoaded(launchAgent: MemoryEnableResult["launchAgent"]): void {
  console.error("LaunchAgent written (macOS), but the memory daemon did not load.");
  console.error(`launchctl: ${launchAgent.daemonLoadError ?? "unknown error"}`);
  console.error(`State is saved as enabled; agents point at ${MEMORY_MCP_URL}, which nothing serves yet.`);
  if (launchAgent.daemonEnableCommand) {
    console.error(`If the label is disabled, clear it: ${launchAgent.daemonEnableCommand}`);
  }
  console.error("Then run: agentbrew memory fix");
}

export function registerMemoryCommands(program: Command): void {
  const memory = program.command("memory").description("Shared semantic memory runtime and pack manager");

  memory.command("serve-managed <uvx> [args...]", { hidden: true }).action((uvx: string, args: string[]) => {
    process.exitCode = serveManagedMemory(uvx, args);
  });

  memory
    .command("upgrade")
    .description("Verify a new snapshot and upgrade the managed memory service")
    .action(() => {
      const state = requireState();
      if (!state) return;
      const result = upgradeMemoryLaunchAgents();
      if (!result.installed || result.daemonLoaded === false) {
        process.exitCode = 1;
        console.error(result.reason ?? result.daemonLoadError ?? "The memory service did not start.");
        return;
      }
      enableMemoryInState(state);
      saveState(state);
      console.log("Memory service started. Run `agentbrew memory doctor --round-trip` to check it.");
    });

  memory
    .command("rollback")
    .description("Restore the last matched database and job snapshot")
    .requiredOption("--confirm", "Discard memory changes made after the snapshot")
    .action(() => {
      const backup = newestPreUpgradeRestore();
      if (!memoryLaunchAgentSupported() || !backup) {
        process.exitCode = 1;
        console.error("No managed memory upgrade snapshot is available to restore.");
        return;
      }
      const message = rollbackMemoryDaemonUpgrade(
        `${backup.dbBackup}.plist`,
        "Memory rollback",
        backup.dbBackup,
        undefined,
        {
          preserveCurrent: false,
        },
      );
      if (!message.endsWith("the memory job stays stopped.") && !message.endsWith("and memory job were restored.")) {
        process.exitCode = 1;
      }
      console.log(message);
    });

  memory
    .command("enable")
    .description("Install shared HTTP memory MCP wiring and optional macOS LaunchAgent")
    .option("--adopt-existing", "Legacy option. Use memory upgrade for an existing store")
    .option("--json", "Output result as JSON")
    .action((options: { adoptExisting?: boolean; json?: boolean }) => {
      const state = requireState();
      if (!state) return;
      const result = enableMemory(state, { adoptExisting: options.adoptExisting === true });
      if (result.launchAgent.upgradeBlocked) {
        process.exitCode = 1;
        if (options.json) printJson({ ...result });
        else console.error(result.launchAgent.reason);
        return;
      }
      saveState(state);
      // The plist is written but launchd did not load the daemon: nothing serves the wired URL (#2015).
      const daemonNotLoaded = result.launchAgent.installed && result.launchAgent.daemonLoaded === false;
      if (daemonNotLoaded) process.exitCode = 1;
      if (options.json) printJson({ ...result });
      else presentMemoryEnabled(result.launchAgent, daemonNotLoaded);
    });

  memory
    .command("disable")
    .description("Remove managed memory wiring; preserves SQLite data and pack ledgers")
    .option("--json", "Output result as JSON")
    .action((options: { json?: boolean }) => {
      const state = requireState();
      if (!state) return;
      disableMemory(state);
      saveState(state);
      if (options.json) printJson({ enabled: false });
      else console.log("Memory disabled — local data preserved.");
    });

  memory
    .command("status")
    .description("Report memory daemon paths and backup state")
    .option("--json", "Output as JSON")
    .action((options: { json?: boolean }) => {
      const state = loadState();
      const statusJson = buildMemoryStatusJson();
      const launchAgentSupported = memoryLaunchAgentSupported();
      const payload = {
        enabled: state ? isMemoryEnabled(state) : false,
        launchAgentSupported,
        launchAgentInstalled: isMemoryLaunchAgentInstalled(),
        maintenanceLaunchAgent: launchAgentSupported ? memoryMaintenanceLaunchAgentStatus() : null,
        launchAgentIdentity: launchAgentSupported ? memoryLaunchAgentIdentity() : null,
        mcpUrl: statusJson.mcpUrl,
        dbPath: statusJson.dbPath,
        backupsDir: statusJson.backupsDir,
        newestBackup: statusJson.newestBackup,
        dbExists: statusJson.dbExists,
        projectMemorySync: statusJson.projectMemorySync,
        projectMemoryScheduler: statusJson.projectMemoryScheduler,
      };
      if (options.json) printJson(payload);
      else {
        console.log(`Memory enabled: ${payload.enabled}`);
        console.log(`MCP URL: ${payload.mcpUrl}`);
        console.log(`DB: ${payload.dbPath}`);
        if (payload.newestBackup) console.log(`Newest backup: ${payload.newestBackup}`);
      }
    });

  memory
    .command("doctor")
    .description("Health checks for MCP initialize, tools/list discovery, schema, and backups")
    .option("--ready", "Check only the MCP discovery contract and behavioral bootstrap")
    .addOption(new Option("--round-trip", "Also store, recall and delete one synthetic record").conflicts("ready"))
    .option("--json", "Output as JSON")
    .action(async (options: { ready?: boolean; roundTrip?: boolean; json?: boolean }) => {
      const report = options.ready
        ? await runMemoryReadinessDoctor()
        : await runMemoryDoctor(options.roundTrip ? { roundTrip: () => probeMemoryRoundTrip() } : {});
      presentMemoryDoctorReport(report, options);
    });

  memory
    .command("transport-report")
    .description("Read-only compatibility evidence for a future memory transport security migration")
    .option("--json", "Output as JSON")
    .action(async (options: { json?: boolean }) => {
      presentMemoryTransportReport(await buildMemoryTransportReport({ state: loadState() ?? undefined }), options);
    });

  memory
    .command("fix")
    .description("Reconcile memory daemon, verify bootstrap, and run maintenance")
    .option("--json", "Output as JSON")
    .action(async (options: { json?: boolean }) => {
      const payload = await repairMemoryRuntime();
      if (options.json) printJson(payload);
      if (!payload.ok) {
        if (!options.json) console.error(payload.failureMessage);
        process.exitCode = 1;
      } else if (!options.json) {
        console.log("Memory fix complete — MCP and behavioral bootstrap are healthy.");
      }
    });

  memory
    .command("backup")
    .description("Create a safe SQLite backup of the memory database")
    .option("--json", "Output as JSON")
    .action((options: { json?: boolean }) => {
      const source = resolveMemoryDbPath();
      const dest = writeMemoryBackup(source, resolveMemoryBackupsDir());
      const verified = verifySqliteBackup(dest);
      const payload = { ok: verified.ok, source, dest, activeCount: verified.activeCount };
      if (options.json) printJson(payload);
      else if (verified.ok) console.log(`Backup written: ${dest} (${verified.activeCount} active rows)`);
      if (!verified.ok) {
        console.error(`Backup verification failed: ${dest}`);
        process.exitCode = 1;
      }
    });

  memory
    .command("verify-backup")
    .description("Verify backup integrity and active row count")
    .argument("[path]", "Backup file path (defaults to newest)")
    .option("--json", "Output as JSON")
    .action((path: string | undefined, options: { json?: boolean }) => {
      const backupPath = path ?? newestBackupInDir(resolveMemoryBackupsDir());
      if (!backupPath) {
        console.error("No backup found");
        process.exitCode = 1;
        return;
      }
      const verified = verifySqliteBackup(backupPath);
      const payload = { path: backupPath, ...verified };
      if (options.json) printJson(payload);
      else console.log(verified.ok ? `OK (${verified.activeCount} rows)` : "FAILED");
      if (!verified.ok) process.exitCode = 1;
    });

  memory
    .command("repair-confidence")
    .description("Find memory records whose confidence is text and store it as a number (dry run unless --apply)")
    .option("--apply", "Write a verified backup, then convert numeric text to a number")
    .option("--json", "Output as JSON")
    .action((options: { apply?: boolean; json?: boolean }) => {
      const apply = options.apply === true;
      const blocked = memoryDbBlockReason();
      const release = blocked ? undefined : acquireMemoryDbLock();
      if (!release) {
        console.error(`Confidence repair did not run: ${blocked ?? MEMORY_DB_BUSY}`);
        process.exitCode = 1;
        return;
      }
      const result = repairTextConfidence(resolveMemoryDbPath(), resolveMemoryBackupsDir(), { apply });
      release();
      if (options.json) printJson(result);
      else if (result.ok) presentConfidenceRepair(result, apply);
      if (!result.ok) {
        console.error(`Confidence repair failed: ${result.error}`);
        if (!options.json && result.backup && !result.error?.includes(result.backup)) {
          console.error(`Backup kept at: ${result.backup}`);
        }
        process.exitCode = 1;
      }
    });

  memory
    .command("maintain")
    .description("Run upstream memory maintenance (schema check, backup rotation)")
    .option("--deep", "Run deep maintenance when supported")
    .option("--json", "Output as JSON")
    .action((options: { deep?: boolean; json?: boolean }) => {
      const { result, backup } = performMemoryMaintenance();
      // The scheduled job did the safe thing by not opening the database: log it and end cleanly.
      if (result.blocked && process.env[MEMORY_MAINTENANCE_TRACE_ENV] === "1") {
        console.error(`memory maintain skipped: ${result.stderr}`);
        return;
      }
      if (options.json) {
        printJson({
          ok: result.ok,
          command: result.command,
          backup: backup?.path ?? null,
          stdout: result.stdout,
          stderr: result.stderr,
        });
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (!result.ok) {
        console.error(result.stderr || "maintain failed");
        process.exitCode = 1;
        return;
      }
      console.log(result.stdout.trim() || "maintain complete");
    });

  memory
    .command("sync-projects")
    .description("Ingest Claude project-memory files into the managed shared memory store")
    .option("--dry-run", "Show what a sync would ingest and delete, without writing")
    .option("--force", "Re-ingest every populated store regardless of metadata freshness")
    .option("--quiet", "Print only the summary")
    .option("--json", "Output result as JSON")
    .option("--check", "Check project-memory freshness offline without testing daemon health")
    .addOption(
      new Option(
        "--forget-missing <project-folder>",
        `Remove a missing store from the sync ledger. ${FORGET_MISSING_WARNING}`,
      ).conflicts(["check", "dryRun", "force", "forgetAllMissing"]),
    )
    .addOption(
      new Option(
        "--forget-all-missing",
        `Forget every missing store of this projects root and list them. ${FORGET_MISSING_WARNING}`,
      ).conflicts(["check", "force"]),
    )
    .option(
      "--include-other-roots",
      `With --forget-all-missing: also forget other projects roots' entries. ${FORGET_OTHER_ROOTS_WARNING}`,
    )
    .action(runProjectMemorySyncCommand);

  memory
    .command("dashboard")
    .description("Open the memory dashboard (delegates to upstream memory CLI)")
    .action(() => {
      const result = invokeMemory(["dashboard"]);
      if (!result.ok) {
        console.error(result.stderr || "dashboard failed");
        process.exitCode = 1;
      }
    });

  memory
    .command("stop-dashboard")
    .description("Stop the memory dashboard")
    .action(() => {
      const result = invokeMemory(["stop-dashboard"]);
      if (!result.ok) {
        console.error(result.stderr || "stop-dashboard failed");
        process.exitCode = 1;
      }
    });

  const pack = memory.command("pack").description("Memory pack install and reconciliation");

  pack
    .command("list")
    .description("List discovered memory packs")
    .option("--json", "Output as JSON")
    .action((options: { json?: boolean }) => {
      const packs = discoverPacks(defaultPackSearchPaths());
      if (options.json) printJson({ packs });
      else {
        for (const p of packs) {
          console.log(`${p.installed ? "*" : " "} ${p.id}@${p.version} — ${p.title} (${p.privacy})`);
        }
      }
    });

  pack
    .command("install <id>")
    .description("Explicitly install a memory pack into the semantic store")
    .option("--json", "Output as JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const packDir = resolvePackDir(id, defaultPackSearchPaths());
      if (!packDir) {
        console.error(`Pack not found: ${id}`);
        process.exitCode = 1;
        return;
      }
      const client = createFetchMemoryMcpClient();
      const result = await reconcileInstalledPack(client, packDir);
      if (options.json) printJson(result);
      else {
        for (const action of result.actions) {
          console.log(
            action.action === "skip"
              ? `not stored ${action.key} (similar to ${action.similarTo})`
              : `${action.action} ${action.key}`,
          );
        }
      }
    });

  pack
    .command("update [id]")
    .description("Reconcile installed pack(s) against manifest fingerprint")
    .option("--json", "Output as JSON")
    .action(async (id: string | undefined, options: { json?: boolean }) => {
      const client = createFetchMemoryMcpClient();
      let results: PackReconcileResult[];
      if (id) {
        const packDir = resolvePackDir(id, defaultPackSearchPaths());
        if (!packDir) {
          console.error(`Pack not found: ${id}`);
          process.exitCode = 1;
          return;
        }
        results = [await reconcileInstalledPack(client, packDir)];
      } else {
        results = await reconcileAllInstalledPacks(client);
      }
      if (options.json) printJson({ results });
      else {
        for (const result of results) {
          console.log(`${result.packId}: ${result.actions.map((a) => a.action).join(", ")}`);
        }
      }
    });

  pack
    .command("verify <id>")
    .description("Dry-run pack reconciliation diff")
    .option("--json", "Output as JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const packDir = resolvePackDir(id, defaultPackSearchPaths());
      if (!packDir) {
        console.error(`Pack not found: ${id}`);
        process.exitCode = 1;
        return;
      }
      const client = createFetchMemoryMcpClient();
      const result = await reconcileInstalledPack(client, packDir, { dryRun: true });
      if (options.json) printJson(result);
      else {
        for (const action of result.actions) {
          console.log(`${action.action} ${action.key}`);
        }
      }
    });

  pack
    .command("uninstall <id>")
    .description("Remove pack-tagged memories (requires --confirm after dry-run)")
    .option("--confirm", "Execute deletion")
    .option("--json", "Output as JSON")
    .action(async (id: string, options: { confirm?: boolean; json?: boolean }) => {
      const client = createFetchMemoryMcpClient();
      const result = await uninstallPack(client, id, {
        confirm: options.confirm,
        dryRun: !options.confirm,
      });
      if (options.json) printJson(result);
      else if (result.dryRun) {
        console.log(`Dry-run: would delete ${result.deleted} pack-tagged row(s). Re-run with --confirm.`);
      } else {
        console.log(`Deleted ${result.deleted} pack-tagged row(s).`);
      }
    });
}

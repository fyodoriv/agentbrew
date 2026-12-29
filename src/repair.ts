import { join } from "node:path";
import chalk from "chalk";
import { checkCliBuildDrift } from "./cli-build-health.js";
import {
  AgentBrewError,
  errorMessage,
  hideHomeFolder,
  loadSyncErrors,
  SyncError,
  SyncErrorCollector,
  saveSyncErrors,
} from "./core/errors.js";
import { recordEvent } from "./core/events.js";
import { repairGain } from "./core/gains.js";
import type { DriftItem } from "./drift.js";
import { collectDrift, formatDriftSummary } from "./drift.js";
import { classifyEnvHygiene } from "./drift-checks/env.js";
import { checkLaunchAgentPathDrift } from "./drift-checks/launchagent-path.js";
import { AUTO_FIXABLE_TYPES, driftFix, USER_ADDITION_TYPES } from "./drift-fixes.js";
import { runMcpHealCycle } from "./mcp/heal-cycle.js";
import { maybeScheduledShare } from "./metrics/weekly.js";
import { snapshotAgentConfigs } from "./ops.js";
import type { RepairAction } from "./repair-log.js";
import { saveRepairLog } from "./repair-log.js";
import { autoRepairOptedOut } from "./settings.js";
import { requireState } from "./state.js";
import { syncAgentDefs } from "./sync/agents-sync.js";
import { getLogDir, trimLogIfNeeded } from "./sync/auto-sync.js";
import { syncCommands } from "./sync/command-sync.js";
import { syncHooks } from "./sync/hooks-sync.js";
import { syncInstructions } from "./sync/instructions-sync.js";
import { installLaunchAgent, repairAgentbrewLaunchAgentPaths } from "./sync/launchagent.js";
import { syncMcpServers } from "./sync/mcp-sync.js";
import { syncModels } from "./sync/model-sync.js";
import { syncRules } from "./sync/rules-sync.js";
import { cleanBrokenSymlinksGlobally, syncSkills } from "./sync/skills-sync.js";
import { ICON_ERROR, ICON_SUCCESS } from "./ui/output.js";
import { maybeWorkMachinePickup } from "./work-machine-pickup.js";

/** Drift types whose only remediation is user action (sync can't help). */
const USER_ACTION_TYPES: ReadonlySet<DriftItem["type"]> = new Set(["mcp-env-vars", "skill-validity", "commands-merge"]);

/** Return true when the drift item can only be resolved by user action,
 *  not by running sync. Used to (a) phrase the summary accurately and
 *  (b) avoid suggesting `agentbrew sync --only X` when sync was the thing
 *  that just ran and couldn't fix the issue. */
function isUserActionOnly(item: DriftItem): boolean {
  if (item.sourceRead || USER_ACTION_TYPES.has(item.type)) return true;
  // A missing commands directory can only be created by the user opening
  // the agent — sync has no way to materialize that directory.
  if (item.type === "commands" && item.detail.includes("commands directory missing")) return true;
  return false;
}

const driftKey = (d: DriftItem): string => `${d.agent}:${d.type}:${d.detail}`;

/**
 * Drift that one full pass did not change. Another pass would not change it
 * either, so `status --fix` reports it with its fix hint and stops (#279).
 */
function reportUnfixableDrift(remainingItems: DriftItem[], driftBefore: DriftItem[]): void {
  const before = new Set(driftBefore.map(driftKey));
  const stuck = remainingItems.filter((d) => !d.sourceRead && before.has(driftKey(d)));
  if (stuck.length === 0) return;
  console.log(chalk.yellow(`\n${stuck.length} issue(s) did not change after a full sync; cannot fix automatically:\n`));
  for (const item of stuck) {
    console.error(`  ${ICON_ERROR} ${item.agent} [${item.type}] ${item.detail} — fix: ${driftFix(item)}`);
  }
}

/**
 * The drift that is gone after the repair. A job that did not load is not fixed,
 * although its rewritten plist passes the drift check. A job whose state launchd
 * cannot tell is not verified: say so and count it in `unverified`.
 */
function verifiedRepairs(
  driftBefore: DriftItem[],
  remainingKeys: Set<string>,
  unloaded: string[],
  unknownJobs: string[],
): { repairedDrift: DriftItem[]; unverified: number } {
  for (const plist of unknownJobs) {
    console.log(chalk.yellow(`${plist}: launchd gave no answer, so the job's state is unknown.`));
  }
  const isOf = (plists: string[], d: DriftItem): boolean => plists.some((plist) => d.detail.startsWith(`${plist}:`));
  return {
    repairedDrift: driftBefore.filter(
      (d) => !remainingKeys.has(driftKey(d)) && !isOf(unknownJobs, d) && !isOf(unloaded, d),
    ),
    unverified: driftBefore.filter((d) => isOf(unknownJobs, d)).length,
  };
}

/** Findings no repair step handles. `status --ci` fails on them, so the last lines name them. */
function reportManualDrift(items: DriftItem[]): void {
  if (items.length === 0) return;
  const verb = items.length === 1 ? "needs" : "need";
  console.log(chalk.yellow(`\n${items.length} more issue(s) ${verb} your attention:\n`));
  for (const item of items) {
    console.error(`  ${ICON_ERROR} ${item.agent} [${item.type}] — ${item.detail} — fix: ${driftFix(item)}`);
  }
  console.log();
}

function reportStepErrors(errors: SyncErrorCollector): void {
  for (const error of errors.errors) console.error(chalk.red(`✗ ${hideHomeFolder(error.message)}`));
}

function reportRemainingDrift(remainingItems: DriftItem[], driftBefore: DriftItem[] = [], open = false): void {
  if (remainingItems.length === 0) {
    if (!open) console.log(ICON_SUCCESS + chalk.bold(" All drift resolved.\n"));
    return;
  }
  reportUnfixableDrift(remainingItems, driftBefore);

  const userActionItems = remainingItems.filter(isUserActionOnly);
  const syncFailedItems = remainingItems.filter((d) => !isUserActionOnly(d));

  // Split the message: items fix() couldn't touch (user action only) vs
  // items that should have been repaired but weren't (a real agentbrew
  // bug when this happens). "N issue(s) remain after fix" lumped both
  // together and felt alarming when everything was just waiting on the
  // user.
  if (syncFailedItems.length > 0) {
    console.log(chalk.yellow(`${syncFailedItems.length} issue(s) remain after fix.\n`));
    for (const item of syncFailedItems) {
      console.error(`  ${ICON_ERROR} ${item.agent} [${item.type}] — ${item.detail}`);
    }
  }
  if (userActionItems.length > 0) {
    const verb = userActionItems.length === 1 ? "needs" : "need";
    console.log(chalk.yellow(`\n${userActionItems.length} issue(s) ${verb} your attention:\n`));
    for (const item of userActionItems) {
      console.error(`  ${ICON_ERROR} ${item.agent} [${item.type}] — ${item.detail}`);
    }
  }

  // Only suggest `agentbrew sync --only X` for drift types that sync can
  // actually fix. Suggesting sync for commands-dir-missing or env-var drift
  // just leads users in circles (fix() already ran sync).
  const syncFixableTypes = new Set(syncFailedItems.map((d) => d.type));
  const hasEnvVar = remainingItems.some((d) => d.type === "mcp-env-vars" || d.type === "mcp");
  console.log(chalk.dim("\n  Next steps:"));
  if (hasEnvVar) console.log(chalk.dim("    agentbrew setup      — configure MCP server env vars"));
  for (const [type, hint] of SYNC_NEXT_STEPS) {
    if (syncFixableTypes.has(type)) console.log(chalk.dim(`    ${hint}`));
  }
  console.log();
}

/** Next-step hint for each drift type that a targeted sync can fix, in print order. */
const SYNC_NEXT_STEPS: ReadonlyArray<readonly [DriftItem["type"], string]> = [
  ["rules-source", "agentbrew rules dedupe — remove duplicate shared-rules blocks"],
  ["rules", "agentbrew sync --only rules — redeploy shared rules"],
  ["skills", "agentbrew sync --only skills  — redeploy skills"],
  ["commands", "agentbrew sync --only commands — redeploy commands"],
  ["instructions", "agentbrew sync --only instructions — redeploy instructions"],
  ["models", "agentbrew sync --only models — reapply default models"],
];

export async function fix(): Promise<void> {
  const started = Date.now();
  try {
    await runFix(started);
  } catch (e) {
    const code = e instanceof AgentBrewError ? e.code : "UNEXPECTED";
    recordEvent({ event: "error", story: "US06", ok: false, code, ms: Date.now() - started });
    throw e;
  }
}

async function repairSkills(errors: SyncErrorCollector): Promise<void> {
  try {
    const result = await syncSkills({ quiet: true });
    for (const dest of result?.failedDestinations ?? []) {
      errors.add(
        new SyncError(
          "skills",
          `Cannot deploy to ${dest}. Check for a conflicting file or missing write access, then retry agentbrew status --fix.`,
        ),
      );
    }
    // Also clean up when syncSkills returns early because it detected no agents.
    cleanBrokenSymlinksGlobally();
  } catch (e) {
    errors.add(new SyncError("skills", errorMessage(e)));
  }
}

/** The drift after the repair: what a repair step owns, and what else `status --ci` fails on. */
function recheckDrift(unknownJobs: string[]): { remainingItems: DriftItem[]; manualItems: DriftItem[] } {
  const found = collectDrift({ unknownJobs, envHygiene: classifyEnvHygiene().drift });
  const remainingItems = found.filter(
    // Not repairable by sync, but the person must still hear of these two.
    (d) => AUTO_FIXABLE_TYPES.has(d.type) || d.type === "commands-merge" || d.type === "memory-launchagent",
  );
  // No repair count includes these, but they are not "resolved".
  const manualItems = [
    ...found.filter((d) => !remainingItems.includes(d) && !USER_ADDITION_TYPES.has(d.type)),
    ...checkCliBuildDrift(),
  ];
  return { remainingItems, manualItems };
}

async function runFix(started: number): Promise<void> {
  const state = requireState();
  if (!state) return;
  try {
    snapshotAgentConfigs();
  } catch (e) {
    throw new Error(
      `Repair stopped. Cannot save the pre-repair snapshot. ${errorMessage(e)}. Check permissions and free space, then retry agentbrew status --fix.`,
      { cause: e },
    );
  }

  // Trim cron.log to prevent unbounded growth — it has no rotation unlike auto-sync.log
  trimLogIfNeeded(join(getLogDir(), "cron.log"));
  // Trim launchagent logs — they accumulate every 30 minutes with no built-in rotation
  trimLogIfNeeded(join(getLogDir(), "launchagent.log"));
  trimLogIfNeeded(join(getLogDir(), "launchagent.err"));

  // Snapshot drift before repair so we can log what was fixed.
  // Only auto-fixable types count toward the repair delta — user-added skills,
  // skill-validity, env vars, and organization-overlay mismatches are not things
  // fix() changes, so they must not appear in the "Fixed N issue(s)" breakdown.
  const driftBefore = collectDrift().filter((d) => AUTO_FIXABLE_TYPES.has(d.type));

  console.log(chalk.bold("\nFixing sync drift...\n"));

  // One pass only: `status --fix` never loops sync. Each step prints its time
  // so a slow step is visible (#279). A step that fails is recorded and the
  // next steps still run: one bad file must not stop the other repairs (#3112).
  const repairErrors = new SyncErrorCollector();
  const steps: string[] = [];
  const step = async (name: string, run: () => unknown): Promise<void> => {
    const stepStarted = Date.now();
    steps.push(name);
    try {
      await run();
    } catch (e) {
      repairErrors.add(new SyncError(name, errorMessage(e)));
    } finally {
      console.log(chalk.dim(`  ${name.padEnd(12)} ${Date.now() - stepStarted} ms`));
    }
  };

  await step("mcp", () => syncMcpServers());
  // syncRules dedupes shared-rules.md before it deploys the rules.
  await step("rules", () => syncRules());
  // Rules before instructions, as in `agentbrew sync` (runSequentialFileShareModules):
  // instructions sync drops template sections whose headings the fresh rules
  // block repeats. In the other order the drift check sees a stale block (#1426).
  await step("instructions", () => syncInstructions({ quiet: true }));
  await step("commands", () => syncCommands());
  await step("skills", () => repairSkills(repairErrors));
  await step("agents", () => syncAgentDefs({ quiet: true }));
  // syncHooks is the only path that materializes hooks drift fixes — without
  // this call, hooks items in `driftBefore` would be falsely classified as
  // "fixed" by the diff below. See sync-idempotent-and-complete issue 4.
  await step("hooks", () => syncHooks({ quiet: true }));
  await step("models", () => syncModels({ quiet: true }));
  let unloaded: string[] = [];
  if (process.platform === "darwin" && checkLaunchAgentPathDrift().length > 0) {
    await step("launchagent", async () => {
      // The check job itself only when the user wants it; the other agentbrew jobs always.
      if (!autoRepairOptedOut(state)) await installLaunchAgent();
      const { failed } = await repairAgentbrewLaunchAgentPaths();
      unloaded = failed.map((f) => f.plist);
      for (const { plist, reason } of failed) {
        repairErrors.add(new SyncError("launchagent", `${plist}: ${reason}`));
      }
    });
  }
  await step("mcp-heal", () => runMcpHealCycle());
  // Replace the saved errors only for the modules this run repaired.
  if (repairErrors.hasErrors || loadSyncErrors()?.errors?.some((e) => e.module && steps.includes(e.module))) {
    saveSyncErrors(repairErrors, steps);
  }

  // Re-check with the same list as `driftBefore`. A second list here once called
  // the drift it left out "fixed" on every run.
  const unknownJobs: string[] = [];
  const { remainingItems, manualItems } = recheckDrift(unknownJobs);

  // Log what was repaired (drift that existed before but not after)
  const remainingKeys = new Set(remainingItems.map((d) => `${d.agent}:${d.type}:${d.detail}`));
  // A job that did not load is not fixed, although its rewritten plist passes the drift check.
  unloaded.push(
    ...remainingItems.filter((d) => d.detail.includes(": the job is not loaded")).map((d) => d.detail.split(": ")[0]),
  );
  const { repairedDrift, unverified } = verifiedRepairs(driftBefore, remainingKeys, unloaded, unknownJobs);
  const repaired: RepairAction[] = repairedDrift.map((d) => ({ type: d.type, agent: d.agent, detail: d.detail }));
  saveRepairLog(repaired);
  recordEvent({
    event: "repair",
    story: "US06",
    ok: remainingItems.length === 0 && !repairErrors.hasErrors && unverified === 0,
    ms: Date.now() - started,
    driftBefore: driftBefore.length,
    repaired: repaired.length,
    remaining: remainingItems.length,
    ...repairGain(repaired.length),
    types: remainingItems.map((d) => d.type),
  });

  // Report what was fixed
  if (repaired.length > 0) {
    const breakdown = formatDriftSummary(repairedDrift);
    console.log(chalk.green(`✓ Fixed ${repaired.length} issue(s) ${breakdown}\n`));
    for (const action of repaired) {
      console.log(`  ${ICON_SUCCESS} ${action.agent} [${action.type}] — ${action.detail}`);
    }
    console.log();
  }

  const open = unknownJobs.length > 0 || manualItems.length > 0;
  // The step error already names blocked sources. Keep them in the counts above.
  const unreported = remainingItems.filter(
    (item) => !item.sourceRead || !repairErrors.errors.some((error) => error.message.includes(item.detail)),
  );
  if (unreported.length > 0 || !repairErrors.hasErrors) reportRemainingDrift(unreported, driftBefore, open);
  reportManualDrift(manualItems);
  reportStepErrors(repairErrors);
  if (remainingItems.length > 0 || repairErrors.hasErrors || unverified > 0) process.exitCode = 1;

  // Opt-in weekly metrics share (#346). Off unless `metrics share --schedule weekly`.
  maybeScheduledShare();

  // Opt-in (#2682): off unless `config set workMachinePickup on`.
  maybeWorkMachinePickup(state);
}

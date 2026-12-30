import chalk from "chalk";
import type { ApplyAgentfileResult } from "./agentfile.js";
import { applyAgentfile } from "./agentfile.js";
import { clearSyncErrors, errorMessage, SyncError, SyncErrorCollector, saveSyncErrors } from "./core/errors.js";
import { logSkipped } from "./core/logger.js";
import { collectDrift, formatDriftSummary } from "./drift.js";
import { USER_ADDITION_TYPES } from "./drift-fixes.js";
import type { Manifest } from "./manifest.js";
import { loadManifest, saveManifest } from "./manifest.js";
import { maybeMeasureContextBudgetAfterSync } from "./measure/context-budget.js";
import { loadState, withStateOverride } from "./state.js";
import { syncAgentDefs } from "./sync/agents-sync.js";
import { syncCommands } from "./sync/command-sync.js";
import { syncHooks, syncRules, syncSkillsOrThrow } from "./sync/delivery-engines.js";
import { syncInstructions } from "./sync/instructions-sync.js";
import { linkedWorktreeToSkip, linkedWorktreeWarning } from "./sync/linked-worktree.js";
import { syncMcpServers } from "./sync/mcp-sync.js";
import { warnMissingSkills } from "./sync/missing-skills.js";
import { syncModels } from "./sync/model-sync.js";
import { warnChangedAgentfileRules } from "./sync/owned-agentfile-rules.js";
import {
  formatSoftUpdateSummary,
  isAgentbrewProvidedSkillSource,
  softUpdateStaleOverlaySources,
} from "./sync/soft-update.js";
import { snapshotBeforeSync } from "./sync-snapshot.js";
import type { AgentBrewState, SyncOptions } from "./types.js";
import { refreshInstalledSkills } from "./update.js";
import { expandHome } from "./utils.js";

export type SyncModule = {
  name: string;
  fn: (shared?: { manifest?: Manifest }, pins?: readonly string[]) => Promise<unknown>;
};

interface SyncRunnerOptions {
  snapshotHandled?: boolean;
  skipGlobalAgentfile?: boolean;
  compact?: boolean;
  installAgentfileItems?: boolean;
  /** True for the sync after a command: it changes only what the command named. */
  skipProjectAgentfile?: boolean;
  dryRun?: boolean;
  agentfilePath?: string;
  agentfileBaseDir?: string;
  workspaceInputs?: readonly string[];
  /** False when `--no-prune` is set, including previews. */
  prune?: boolean;
  syncModules?: readonly string[];
  /** Skills listed by an Agentfile the caller applied, to check after sync. */
  requestedSkills?: readonly string[];
  /** True for the sync that other commands run after their own change. */
  skipAgentfileRulesCheck?: boolean;
}

interface PreparedSync {
  virtualState?: AgentBrewState;
  requestedSkills: string[];
}

/** Install skills and recommended items requested by one or more Agentfile apply results. */
async function handleAgentfileInstalls(...results: Array<ApplyAgentfileResult | undefined>): Promise<void> {
  const skillsToInstall = new Set<string>();
  let recommendedRequested = false;
  for (const result of results) {
    if (!result) continue;
    for (const skillName of result.skillsToInstall) skillsToInstall.add(skillName);
    if (result.recommendedRequested) recommendedRequested = true;
  }
  if (skillsToInstall.size === 0 && !recommendedRequested) return;

  const { install, flushInstallSummary, installSkills } = await import("./catalog/install.js");
  if (recommendedRequested) {
    await install(undefined, { recommended: true });
  }
  await installSkills([...skillsToInstall]);
  flushInstallSummary();
}

/** A live sync that installs Agentfile items also checks that they arrived. */
function checksSkillsAfterSync(options: SyncRunnerOptions | undefined): boolean {
  return (options?.installAgentfileItems ?? true) && !options?.dryRun;
}

function requestedSkillsOf(
  checks: boolean,
  ...results: Array<{ requestedSkills?: readonly string[] } | undefined>
): string[] {
  return checks ? results.flatMap((result) => result?.requestedSkills ?? []) : [];
}

function softUpdateOverlaySourcesBeforeSync(dryRun: boolean): void {
  if (dryRun) return;
  try {
    const softUpdate = softUpdateStaleOverlaySources();
    const summary = formatSoftUpdateSummary(softUpdate);
    if (summary) console.log(chalk.dim(`  ${summary}`));
  } catch (e) {
    logSkipped("sync-runner/softUpdateStaleOverlaySources", e);
    /* non-fatal — offline or auth failures must never abort sync */
  }
}

/**
 * Re-copy installed skill files from refreshed caches for agentbrew-provided
 * sources, and from local source folders, which need no network (#1494).
 */
function refreshManagedInstalledSkillsBeforeSync(dryRun: boolean): void {
  if (dryRun) return;
  try {
    const sources = loadState()?.sources ?? [];
    const managedSources = sources.filter(
      (source) => isAgentbrewProvidedSkillSource(source) || source.type === "local",
    );
    if (managedSources.length === 0) return;
    refreshInstalledSkills(managedSources, undefined, [], sources);
  } catch (e) {
    logSkipped("sync-runner/refreshManagedInstalledSkills", e);
    /* non-fatal — stale installed copies must never abort sync */
  }
}

/**
 * Soft-update stale agentbrew-provided skill sources (catalog, team overlay,
 * global Agentfile) so managed skills stay current without `sync --pull`.
 * Within the cache TTL (30 min) this is a cheap state scan + no network.
 * See `src/sync/soft-update.ts` for the TTL and origin filter.
 * Only the skills module reads these caches: a selection without it leaves them alone.
 */
function prepareSkillContentBeforeSync(syncModules: readonly string[] | undefined, dryRun: boolean): void {
  if (syncModules && !syncModules.includes("skills")) return;
  softUpdateOverlaySourcesBeforeSync(dryRun);
  refreshManagedInstalledSkillsBeforeSync(dryRun);
}

function cloneStateForDryRun(state: AgentBrewState | undefined): AgentBrewState | undefined {
  if (!state) return undefined;
  return JSON.parse(JSON.stringify(state)) as AgentBrewState;
}

/**
 * Apply the project Agentfile from cwd. It is additive, except that it prunes
 * the commands:/agents: dirs it owns and no longer declares (not under --no-prune).
 */
function applyProjectAgentfile(
  options: SyncRunnerOptions | undefined,
  installAgentfileItems: boolean,
  dryRun: boolean,
  virtualState: AgentBrewState | undefined,
): ApplyAgentfileResult | undefined {
  const main = linkedWorktreeToSkip(process.cwd(), () => virtualState ?? loadState());
  if (main) {
    console.log(chalk.yellow(`  ${linkedWorktreeWarning(main)}`));
    return undefined;
  }
  try {
    return applyAgentfile(process.cwd(), {
      quiet: false,
      pruneOwnedDirs: options?.prune ?? true,
      includeSkillInstallReport: installAgentfileItems,
      dryRun,
      stateOverride: virtualState,
      checksSkillsAfterSync: checksSkillsAfterSync(options),
      ...(options?.syncModules && { syncModules: options.syncModules, scopeAgentfileContent: true }),
    });
  } catch (e) {
    logSkipped("sync-runner/applyAgentfile", e);
    /* non-fatal — Agentfile is optional */
    return undefined;
  }
}

function warnOtherAgentfileRules(options: SyncRunnerOptions | undefined, state: AgentBrewState | undefined): void {
  if (options?.skipAgentfileRulesCheck || options?.syncModules?.includes("rules") === false) return;
  warnChangedAgentfileRules(state ?? loadState());
}

/** Save the rollback point before applying Agentfiles and installing requested skills. */
async function prepareSync(options?: SyncRunnerOptions): Promise<PreparedSync> {
  snapshotBeforeSync(options);
  const installAgentfileItems = options?.installAgentfileItems ?? true;
  const dryRun = options?.dryRun ?? false;
  const checksSkills = checksSkillsAfterSync(options);
  const virtualState = dryRun ? cloneStateForDryRun(loadState()) : undefined;
  const selection = options?.syncModules && { syncModules: options.syncModules, scopeAgentfileContent: true };
  const prune = options?.prune !== false;
  // Apply global Agentfile (~/.config/agentbrew/Agentfile) — authoritative
  // Skipped when --agentfile was used (the explicit path already applied as the source of truth)
  const globalDir = expandHome("~/.config/agentbrew");
  let globalResult: ApplyAgentfileResult | undefined;
  if (dryRun && options?.agentfilePath) {
    try {
      globalResult = applyAgentfile(options.agentfilePath, {
        quiet: true,
        authoritative: prune,
        includeSkillInstallReport: installAgentfileItems,
        dryRun,
        stateOverride: virtualState,
        agentfileBaseDir: options.agentfileBaseDir,
        workspaceInputs: options.workspaceInputs,
        ...selection,
      });
    } catch (e) {
      logSkipped("sync-runner/applyAgentfile", e);
      /* non-fatal */
    }
  } else if (!options?.skipGlobalAgentfile) {
    try {
      globalResult = applyAgentfile(globalDir, {
        // A preview prints what the global Agentfile would change.
        quiet: !dryRun,
        authoritative: true,
        pruneOwnedDirs: prune,
        includeSkillInstallReport: installAgentfileItems,
        dryRun,
        stateOverride: virtualState,
        checksSkillsAfterSync: checksSkills,
        ...selection,
      });
    } catch (e) {
      logSkipped("sync-runner/applyAgentfile", e);
      /* non-fatal */
    }
  }

  const projectResult = options?.skipProjectAgentfile
    ? undefined
    : applyProjectAgentfile(options, installAgentfileItems, dryRun, virtualState);

  warnOtherAgentfileRules(options, virtualState);

  // Install skills/recommended requested by Agentfiles
  try {
    if (installAgentfileItems && !dryRun) {
      await handleAgentfileInstalls(globalResult, projectResult);
    }
  } catch (e) {
    logSkipped("sync-runner/handleAgentfileInstalls", e);
    /* non-fatal */
  }

  prepareSkillContentBeforeSync(options?.syncModules, dryRun);

  const applied = [globalResult, projectResult, { requestedSkills: options?.requestedSkills }];
  return { virtualState, requestedSkills: requestedSkillsOf(checksSkills, ...applied) };
}

async function runWithPreparedState<T>(
  options: SyncRunnerOptions | undefined,
  fn: (pins: readonly string[]) => Promise<T>,
): Promise<T> {
  const { virtualState, requestedSkills } = await prepareSync(options);
  const result = await withStateOverride(virtualState, () => fn(requestedSkills));
  warnMissingSkills(requestedSkills);
  return result;
}

async function collectParallelResults(modules: SyncModule[], sharedManifest: Manifest): Promise<SyncErrorCollector> {
  const collector = new SyncErrorCollector();
  // Skills and models share target files with parallel modules (~/.claude/settings.json
  // with hooks, ~/.codex/config.toml with mcp carve-outs), so they run in
  // the sequential phase where no concurrent read-modify-write can interleave.
  const fileShareNames = new Set(["instructions", "rules", "models", "skills"]);
  const parallelModules = modules.filter((m) => !fileShareNames.has(m.name));

  const parallelResults = await Promise.allSettled(parallelModules.map((m) => m.fn({ manifest: sharedManifest })));
  for (const [i, result] of parallelResults.entries()) {
    if (result.status === "rejected") {
      collector.add(new SyncError(parallelModules[i].name, errorMessage(result.reason), { cause: result.reason }));
    }
  }

  return collector;
}

async function runSequentialFileShareModules(
  modules: SyncModule[],
  sharedManifest: Manifest,
  collector: SyncErrorCollector,
  pins: readonly string[],
): Promise<void> {
  const sequentialModules = [
    modules.find((m) => m.name === "skills"),
    modules.find((m) => m.name === "rules"),
    modules.find((m) => m.name === "instructions"),
    modules.find((m) => m.name === "models"),
  ].filter((m) => m !== undefined);

  for (const mod of sequentialModules) {
    try {
      await mod.fn({ manifest: sharedManifest }, pins);
    } catch (err) {
      collector.add(new SyncError(mod.name, errorMessage(err), { cause: err }));
    }
  }
}

/**
 * Drift item types that are NOT actionable by `agentbrew sync` and must be
 * filtered out of the post-sync drift report. These show under their own
 * `User additions` section in `agentbrew status` (informational, not drift)
 * — including them in the post-sync "drift issue(s) remain" line is the bug
 * referenced by sync-idempotent-and-complete issue 4 + criterion (c).
 *
 * Mirrors the split in `health.ts` where `userAddedDrift` is reported in a
 * separate section from `syncDrift` and never feeds the auto-repair loop.
 */

/** Report any remaining drift after a successful sync. */
function reportPostSyncDrift(): void {
  try {
    // Filter out user-additions before counting — those are informational and
    // belong in `agentbrew status`'s `User additions` section, not in the
    // post-sync drift footer that prompts users to run `agentbrew status --fix`.
    const drift = collectDrift().filter((d) => !USER_ADDITION_TYPES.has(d.type));
    if (drift.length > 0) {
      const breakdown = formatDriftSummary(drift);
      console.log(chalk.yellow(`\n  ⚠ ${drift.length} drift issue(s) remain after sync ${breakdown}`));
      console.log(chalk.dim(`  Run ${chalk.white("agentbrew status --fix")} for details.\n`));
    }
  } catch (e) {
    logSkipped("sync-runner/log", e);
    // drift check is non-fatal
  }
}

/**
 * Emit the single consolidated summary line that replaces all per-module
 * output in compact mode. Modules ran with `compact: true` so they emitted
 * no headers or per-target detail; the runner is the sole producer of
 * positive sync output.
 *
 * Format: `✓ Synced (Xs) — N agents` (or `Synced in Ys` for slow runs).
 *
 * Counts come from state.yaml's `agents` array — that's the durable answer
 * to "what did sync touch?" without having to plumb per-module SyncSummary
 * objects through the full sync pipeline. Per-module breakdown stays available via
 * `agentbrew sync --verbose` and `agentbrew status`. The user-facing
 * contract: ≤5 lines on a fully-converged no-op sync.
 */
function reportPostSyncCompactSummary(elapsedMs: number): void {
  try {
    const state = loadState();
    const detected = state?.agents.filter((a) => a.detected).length ?? 0;
    const elapsedSeconds = (elapsedMs / 1000).toFixed(1);
    const agentsLabel = detected === 1 ? "1 agent" : `${detected} agents`;
    console.log(chalk.green(`  ✓ Synced (${elapsedSeconds}s) — ${agentsLabel}`));
  } catch (e) {
    logSkipped("sync-runner/reportPostSyncCompactSummary", e);
    // best-effort summary — never block sync on it
  }
}

function reportSyncPreview(collector: SyncErrorCollector): void {
  if (collector.hasErrors) {
    console.error(chalk.yellow(`  ⚠ Sync preview found ${collector.count} error(s):`));
    console.error(collector.summary());
    process.exitCode = 1;
    return;
  }
  console.log(chalk.green("  ✓ Sync preview complete"));
}

/**
 * Runs a list of sync modules sequentially, collecting errors so one failure
 * does not abort the rest. Real sync saves errors for `agentbrew status`.
 */
export async function runSyncWithErrorCollection(
  modules: SyncModule[],
  options?: SyncRunnerOptions,
): Promise<SyncErrorCollector> {
  const startedAt = Date.now();
  return runWithPreparedState(options, async (pins) => {
    const collector = new SyncErrorCollector();
    for (const { name, fn } of modules) {
      try {
        if (name === "skills" && pins.length) await fn(undefined, pins);
        else await fn();
      } catch (error) {
        collector.add(new SyncError(name, errorMessage(error), { cause: error }));
      }
    }
    if (options?.dryRun) {
      reportSyncPreview(collector);
      return collector;
    }
    saveSyncErrors(collector, options?.syncModules);
    if (collector.hasErrors) {
      console.error(chalk.yellow(`  ⚠ ${collector.count} sync error(s) — run \`agentbrew status\` for details`));
      console.error(collector.summary());
      process.exitCode = 1;
    }

    if (!collector.hasErrors) {
      if (options?.compact) reportPostSyncCompactSummary(Date.now() - startedAt);
      reportPostSyncDrift();
      maybeMeasureContextBudgetAfterSync();
    }
    return collector;
  });
}

/**
 * Runs parallel sync across all categories, collecting errors without aborting.
 * Loads a shared manifest once before all modules run and saves it once after
 * they complete — prevents parallel modules from overwriting each other's hashes.
 */
export async function runSyncParallel(modules: SyncModule[], options?: SyncRunnerOptions): Promise<void> {
  const startedAt = Date.now();
  await runWithPreparedState(options, async (pins) => {
    // Load manifest once — all modules share this in-memory object.
    // Since Node.js is single-threaded, synchronous mutations to the object
    // from concurrent async modules are safe (no torn reads/writes).
    const sharedManifest = loadManifest();

    // Issue 3 of `sync-idempotent-and-complete` (TASKS.md): rules MUST run
    // before instructions. instructions-sync uses `deduplicateByHeading` to
    // strip template sections whose headings also appear in the managed
    // rules block. If instructions runs first the managed section isn't yet
    // in the file, dedup can't fire, and the deployed instructions stay
    // un-deduped. Then rules appends managed and `checkInstructionsDrift`
    // (which dedupes the EXPECTED content against the now-present managed)
    // reports false-positive drift after a successful single sync. Running
    // rules first lets instructions see the managed section and dedup
    // consistently — a single `agentbrew sync` reaches drift=0 instead of
    // requiring the user to run sync twice. Mirrors the sequential-mode
    // ordering already used by `runSyncWithErrorCollection` (which iterates
    // `buildSyncModules` output where rules sits at index 1 and
    // instructions at index 6).
    const collector = await collectParallelResults(modules, sharedManifest);

    // Run rules before instructions so instructions-sync's `deduplicateByHeading`
    // can fire against the managed section rules-sync just wrote.
    await runSequentialFileShareModules(modules, sharedManifest, collector, pins);

    if (options?.dryRun) {
      reportSyncPreview(collector);
      return;
    }

    // Save manifest once after all modules complete
    saveManifest(sharedManifest);

    saveSyncErrors(collector, options?.syncModules);
    if (collector.hasErrors) {
      console.error(chalk.yellow(`\n  ⚠ ${collector.count} sync error(s):`));
      console.log(collector.summary());
      process.exitCode = 1;
    } else if (!options?.syncModules) {
      clearSyncErrors();
    }

    if (!collector.hasErrors) {
      if (options?.compact) reportPostSyncCompactSummary(Date.now() - startedAt);
      reportPostSyncDrift();
      maybeMeasureContextBudgetAfterSync();
    }
  });
}

/**
 * Builds the full list of sync modules for a given set of options.
 * Shared between `sync` command and `autoSync`.
 */
export function buildSyncModules(
  options: {
    dryRun?: boolean;
    prune?: boolean;
    quiet?: boolean;
    reportHeldBack?: boolean;
    discover?: boolean;
    verbose?: boolean;
    compact?: boolean;
  },
  skillOptions?: Pick<SyncOptions, "warnOnSkillNameClashes">,
): SyncModule[] {
  // Each module fn receives an optional shared context from the parallel runner.
  // When running in parallel, the runner pre-loads a shared manifest and passes it
  // so all modules read/write the same in-memory object instead of each loading
  // from disk (which causes last-write-wins data loss).
  return [
    { name: "mcp", fn: (shared) => syncMcpServers(options, shared) },
    { name: "rules", fn: (shared) => syncRules(options, shared) },
    { name: "commands", fn: (shared) => syncCommands(options, shared) },
    { name: "agents", fn: (shared) => syncAgentDefs(options, shared) },
    {
      name: "skills",
      fn: (shared, pins) =>
        syncSkillsOrThrow({ ...options, ...skillOptions, ...(pins?.length ? { requestedSkills: pins } : {}) }, shared),
    },
    { name: "hooks", fn: (shared) => syncHooks(options, shared) },
    { name: "models", fn: (shared) => syncModels(options, shared) },
    { name: "instructions", fn: (shared) => syncInstructions(options, shared) },
  ];
}

/**
 * Post-mutation auto-sync: runs all sync categories quietly after state changes
 * (e.g. install, add, remove) so all agents stay in sync automatically.
 * It does not apply the Agentfile of the current folder unless `projectAgentfile`
 * asks: `install one-thing` must not add what a project declares.
 */
export async function autoSync(options?: {
  installAgentfileItems?: boolean;
  projectAgentfile?: boolean;
  reportHeldBack?: boolean;
}): Promise<boolean> {
  console.log(chalk.dim("\n  Syncing to all agents..."));
  const collector = await runSyncWithErrorCollection(
    buildSyncModules(
      { quiet: true, ...(options?.reportHeldBack && { reportHeldBack: true }) },
      { warnOnSkillNameClashes: true },
    ),
    {
      installAgentfileItems: options?.installAgentfileItems ?? true,
      skipAgentfileRulesCheck: true,
      skipProjectAgentfile: !options?.projectAgentfile,
    },
  );
  if (collector.hasErrors) {
    console.error(chalk.yellow("  ⚠ Sync incomplete."));
    return false;
  }
  if (!process.exitCode) console.log(chalk.dim("  ✓ Synced."));
  return true;
}

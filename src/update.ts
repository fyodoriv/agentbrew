import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import chalk from "chalk";
import { getStateSources, loadAgentfile } from "./agentfile.js";
import {
  findSkillDirInCache,
  getSourceCacheDir,
  getSourceCachePath,
  indexAllSources,
  type SourcePullOutcome,
} from "./catalog/index-source.js";
import { refreshRecommendedCatalogRules } from "./catalog/install-other.js";
import { copySkillFromCache, isInstalledSkillCurrent } from "./catalog/install-skill.js";
import { recordedSkillConversion } from "./catalog/skill-conversions.js";
import { installedSkillOwners } from "./catalog/skill-owners.js";
import { SOURCE_LEASE_RECOVERY_URL, withSourceCheckoutLeases } from "./catalog/source-checkout-lease.js";
import { loadCatalog } from "./catalog/types.js";
import { filterSyncModules } from "./cli-helpers.js";
import { clearSyncErrors, errorMessage, SyncError, SyncErrorCollector, saveSyncErrors } from "./core/errors.js";
import { redactUrlCredentials } from "./core/redact-url.js";
import { readLock, updateLock } from "./lock.js";
import { loadManifest, saveManifest } from "./manifest.js";
import { pruneDroppedAgentfileSkills, removeInstalledSkillStaging } from "./source-skill-prune.js";
import { requireState, saveState } from "./state.js";
import { syncAgentDefs } from "./sync/agents-sync.js";
import { syncCommands } from "./sync/command-sync.js";
import { syncHooks, syncRules, syncSkillsOrThrow } from "./sync/delivery-engines.js";
import { syncInstructions } from "./sync/instructions-sync.js";
import { syncMcpServers } from "./sync/mcp-sync.js";
import { syncModels } from "./sync/model-sync.js";
import { pullReadCheckouts } from "./sync/pull-source-caches.js";
import { snapshotBeforeSync } from "./sync-snapshot.js";
import type { AgentBrewState, Source } from "./types.js";
import { ICON_ERROR, ICON_SUCCESS } from "./ui/output.js";
import { hasProtectedSkillOwner } from "./update-owner-preservation.js";
import { readUpdateSkillRequests } from "./update-skill-policy.js";
import { expandHome } from "./utils.js";

interface UpdateOptions {
  snapshotHandled?: boolean;
  prune?: boolean;
  dryRun?: boolean;
  only?: string;
  skillName?: string;
  requestedSkills?: readonly string[];
  pruneGlobalAgentfileSkills?: boolean;
}

type RefreshStatus = "refreshed" | "unchanged" | "skipped" | "failed" | "unverified";
type RefreshResult = { source: string; skill: string } & (
  | { status: RefreshStatus }
  | { status: "migrated"; plugin: string; instructions: string }
);

function refreshSkillResult(
  source: Source,
  skillName: string,
  cachePath: string,
  dryRun: boolean,
  checkout?: SourcePullOutcome,
): RefreshResult {
  const conversion = recordedSkillConversion(source, skillName);
  if (conversion && !findSkillDirInCache(cachePath, skillName)) {
    if (!checkout?.sha || checkout.path !== cachePath || !["refreshed", "unchanged"].includes(checkout.status)) {
      return { source: source.url, skill: skillName, status: "skipped" };
    }
    return {
      source: source.url,
      skill: skillName,
      status: "migrated",
      plugin: conversion.plugin,
      instructions: conversion.instructions,
    };
  }
  // Re-copying an unchanged skill rewrites every file for nothing.
  if (isInstalledSkillCurrent(cachePath, skillName))
    return { source: source.url, skill: skillName, status: "unchanged" };
  if (dryRun) {
    return { source: source.url, skill: skillName, status: "refreshed" };
  }
  const destination = copySkillFromCache(cachePath, skillName);
  return { source: source.url, skill: skillName, status: destination ? "refreshed" : "failed" };
}

/**
 * Sources whose skills this run must not copy: a checkout held by a lease, or a
 * remote checkout with no verified revision, such as one with local edits. A
 * local folder is the owner's to edit, so it is never held back.
 */
function unreadableSources(sources: Source[], outcomes: readonly SourcePullOutcome[]): Set<string> {
  const local = new Set(sources.filter((source) => source.type === "local").map((source) => source.url));
  return new Set(
    outcomes
      .filter((outcome) => outcome.checkoutId || (outcome.path && !outcome.sha && !local.has(outcome.source)))
      .map((outcome) => outcome.source),
  );
}

/**
 * Where to read a source's installed skills from. A local source's folder is
 * its cache, read in place on a dry run too (#1494); undefined once it is gone.
 * A dry run never fetches a remote source: it reads an existing cache or none.
 */
function refreshCachePath(source: Source, dryRun: boolean): string | undefined {
  if (source.type === "local" || !dryRun) return getSourceCachePath(source);
  const cacheDir = getSourceCacheDir(source);
  return existsSync(cacheDir) ? cacheDir : undefined;
}

/**
 * Cache path of each source with installed skills, plus the one owner of every
 * installed name (see installedSkillOwners). A source whose cache no longer
 * ships the skill can yield ownership, except for a recorded conversion.
 */
function refreshPlan(
  sources: Source[],
  dryRun: boolean,
  ownershipSources: Source[],
  unavailableSources: ReadonlySet<string>,
): { cachePaths: Map<Source, string>; owners: Map<string, string> } {
  const cachePaths = new Map<Source, string>();
  for (const source of sources) {
    if (source.skillsInstalled.length === 0 || unavailableSources.has(source.url)) continue;
    const cachePath = refreshCachePath(source, dryRun);
    if (cachePath) cachePaths.set(source, cachePath);
  }
  // An omitted remote has no cache evidence that it dropped an installed skill.
  const selected = new Set(sources.map((source) => source.url));
  const owners = installedSkillOwners(ownershipSources, (source, name) => {
    const cachePath = cachePaths.get(source);
    return (
      !selected.has(source.url) ||
      unavailableSources.has(source.url) ||
      recordedSkillConversion(source, name) !== undefined ||
      (cachePath !== undefined && findSkillDirInCache(cachePath, name) !== undefined)
    );
  });
  return { cachePaths, owners };
}

/**
 * True when another source's copy of this name must not be overwritten: the
 * owner is another source, or (for a local source) any remote source lists the
 * name as installed, even one this run did not read (#1494).
 */
function yieldsInstalledName(
  source: Source,
  skillName: string,
  owners: Map<string, string>,
  remoteInstalled: Set<string>,
): boolean {
  const owner = owners.get(skillName);
  if (owner !== undefined && owner !== source.url) return true;
  return source.type === "local" && remoteInstalled.has(skillName);
}

/**
 * Refreshes installed skill files from their source caches when the source SHA
 * has changed since the last install. This is the missing step between "pull latest
 * source" and "sync to agents" — without it, installed-skills/ contains stale copies.
 */
export function refreshInstalledSkills(
  sources: Source[],
  options?: UpdateOptions,
  outcomes: readonly SourcePullOutcome[] = [],
  ownershipSources: Source[] = sources,
): RefreshResult[] {
  const results: RefreshResult[] = [];
  const unavailableSources = unreadableSources(ownershipSources, outcomes);
  const { cachePaths, owners } = refreshPlan(sources, options?.dryRun ?? false, ownershipSources, unavailableSources);
  const reported = new Set<string>();
  const checkouts = new Map(outcomes.map((outcome) => [outcome.source, outcome]));
  const remoteInstalled = new Set(
    ownershipSources.filter((source) => source.type !== "local").flatMap((source) => source.skillsInstalled),
  );

  for (const [source, cachePath] of cachePaths) {
    const skillsToRefresh = options?.skillName
      ? source.skillsInstalled.filter((name) => name === options.skillName)
      : source.skillsInstalled;

    for (const skillName of skillsToRefresh) {
      // Another source owns this name; copying here would overwrite its copy.
      if (yieldsInstalledName(source, skillName, owners, remoteInstalled)) {
        const owner = owners.get(skillName);
        if (source.type !== "local" && owner && !reported.has(skillName) && !sources.some((s) => s.url === owner)) {
          console.log(`${skillName} kept from the later source.`);
          reported.add(skillName);
        }
        results.push({ source: source.url, skill: skillName, status: "skipped" });
        continue;
      }
      results.push(
        refreshSkillResult(source, skillName, cachePath, options?.dryRun ?? false, checkouts.get(source.url)),
      );
    }
  }

  return [...results, ...unverifiedResults(sources, unavailableSources, checkouts, options)];
}

/** One row for each skill held back for an unverified revision. A held lease is reported with its source. */
function unverifiedResults(
  sources: Source[],
  unavailableSources: ReadonlySet<string>,
  checkouts: ReadonlyMap<string, SourcePullOutcome>,
  options?: UpdateOptions,
): RefreshResult[] {
  return sources
    .filter((source) => unavailableSources.has(source.url) && !checkouts.get(source.url)?.checkoutId)
    .flatMap((source) =>
      source.skillsInstalled
        .filter((skill) => !options?.skillName || options.skillName === skill)
        .map((skill) => ({ source: source.url, skill, status: "unverified" as const })),
    );
}

function isCliNotInstalled(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("code" in error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  return error.message.includes("not found") || error.message.includes("cannot find");
}

type ExternalSkills = "withheld" | "check timed out" | "check failed" | "update failed" | undefined;

function updateBuiltinSkills(): ExternalSkills {
  let updating = false;
  try {
    const output = execFileSync("npx", ["skills", "check"], {
      stdio: "pipe",
      timeout: 60_000,
      encoding: "utf-8",
    });
    const trimmed = output.trim();
    if (trimmed === "" || trimmed.includes("up to date")) {
      console.log(`  ${ICON_SUCCESS} All skills up to date`);
    } else if (trimmed.includes("outdated") || trimmed.includes("update available")) {
      console.log(output);
      console.log(chalk.dim("  Updating..."));
      updating = true;
      execFileSync("npx", ["skills", "update"], { stdio: "inherit", timeout: 120_000 });
      console.log(`  ${ICON_SUCCESS} Skills updated`);
    } else {
      // Unrecognized output — print verbatim so the user can verify manually
      console.log(chalk.dim("  npx skills check output (unrecognized format):"));
      console.log(chalk.dim(trimmed));
    }
  } catch (error) {
    if (updating) {
      console.error(chalk.yellow("  External skill update failed. Run npx skills update to inspect the error."));
      return "update failed";
    }
    if (isCliNotInstalled(error)) {
      console.log(chalk.dim("  skills CLI not found — skipping skill updates"));
      console.log(chalk.dim("  Install: npm i -g skills"));
      return;
    }
    if ((error as NodeJS.ErrnoException)?.code === "ETIMEDOUT") {
      console.error(chalk.yellow("  External skill check timed out. Retry with npx skills check."));
      return "check timed out";
    }
    console.error(
      chalk.yellow(`  skills check failed: ${errorMessage(error)}. Run npx skills check to inspect the error.`),
    );
    return "check failed";
  }
  return undefined;
}

interface PullResult {
  shas: Map<string, string>;
  outcomes: SourcePullOutcome[];
}

async function reindexSourcesAndRecord(sources: Source[], state: AgentBrewState): Promise<PullResult> {
  console.log(chalk.bold("\nSources"));
  const outcomes = (await indexAllSources(sources, { explicitPull: true })) ?? [];
  const shas = new Map(outcomes.flatMap((outcome) => (outcome.sha ? [[outcome.source, outcome.sha] as const] : [])));
  if (outcomes.some((outcome) => outcome.status === "failed")) process.exitCode = 1;
  saveState(state);
  return { shas, outcomes };
}

/**
 * Reset the bridge's "attempted but mcpm couldn't resolve" cache so the
 * next `agentbrew sync` retries every state server. Called from
 * `agentbrew sync --pull` because that's the user's explicit signal that
 * external sources (including mcpm's registry) may have moved on.
 *
 * Without this clear, a server that wasn't in mcpm's registry at the
 * time it was added would stay perma-cached as "missing" — the user
 * couldn't retry without manually editing the manifest. See
 * `bridgeStateMcpToMcpm` in src/sync/mcp-sync.ts and the
 * `mcpmBridgeAttemptedMissing` field in src/manifest.ts.
 */
export function clearMcpmBridgeAttemptedMissing(): void {
  const manifest = loadManifest();
  if (!manifest.mcpmBridgeAttemptedMissing || manifest.mcpmBridgeAttemptedMissing.length === 0) return;
  manifest.mcpmBridgeAttemptedMissing = [];
  saveManifest(manifest);
}

function printRefreshResults(refreshResults: RefreshResult[]): void {
  let refreshedCount = 0;
  let migratedCount = 0;
  let notUpdated = 0;
  for (const result of refreshResults) {
    if (result.status === "refreshed") {
      refreshedCount++;
      console.log(`  ${chalk.yellow("↑")} ${result.skill} ${chalk.dim(`from ${result.source}`)}`);
    } else if (result.status === "migrated") {
      migratedCount++;
      console.log(
        `  ${result.skill} moved to the ${result.plugin} plugin. Existing copies stay in place. Setup: ${result.instructions}`,
      );
    } else if (result.status === "failed") {
      // The source no longer ships an installed skill, so the pull did not succeed.
      notUpdated++;
      process.exitCode = 1;
      console.error(`  ${ICON_ERROR} ${result.skill} ${chalk.dim(`not found in ${result.source}`)}`);
    } else if (result.status === "unverified") {
      notUpdated++;
      console.log(
        `  ${chalk.yellow("?")} ${result.skill} not copied from ${redactUrlCredentials(result.source)}: its checkout revision is unverified`,
      );
    }
  }
  if (refreshedCount === 0 && migratedCount === 0 && notUpdated === 0 && refreshResults.length > 0) {
    console.log(`  ${ICON_SUCCESS} All installed skills up to date`);
  } else if (refreshResults.length === 0) {
    console.log(chalk.dim("  No installed skills from remote sources"));
  }
}

/** Name why a source kept its old pin, and say when that pin still stops a plain sync. */
function printUnlockedSource(source: string, sources: Source[], outcomes: readonly SourcePullOutcome[]): void {
  const outcome = outcomes.find((candidate) => candidate.source === source);
  const reason = outcome && !outcome.sha ? outcome.reason : "could not resolve SHA";
  console.log(`  ${chalk.yellow("?")} ${redactUrlCredentials(source)} — lock not updated: ${reason}`);
  const locked = readLock().locked.find((entry) => entry.source === source)?.sha;
  const current = sources.find((candidate) => candidate.url === source)?.commitSha;
  if (!locked || !current || locked === current) return;
  const recovery = outcome?.checkoutId ? ` Release checkout ${outcome.checkoutId}: ${SOURCE_LEASE_RECOVERY_URL}` : "";
  console.log(
    chalk.yellow(`    It still differs from agentbrew.lock, so \`agentbrew sync\` stays stopped.${recovery}`),
  );
}

function printLockResults(
  sources: Source[],
  knownShas: ReadonlyMap<string, string>,
  outcomes: readonly SourcePullOutcome[],
): void {
  const lock = readLock();
  if (lock.locked.length > 0) {
    console.log(chalk.bold("\nLock file"));
    const results = updateLock(sources, undefined, knownShas);
    for (const result of results) {
      if (result.status === "updated") {
        console.log(
          `  ${chalk.yellow("↑")} ${result.source} — ${chalk.dim(`${result.oldSha?.slice(0, 8)} → ${result.sha?.slice(0, 8)}`)}`,
        );
      } else if (result.status === "up-to-date") {
        console.log(`  ${ICON_SUCCESS} ${result.source} — ${chalk.dim("up to date")}`);
      } else if (result.status === "pruned") {
        console.log(`  ${chalk.dim("−")} ${result.source} — ${chalk.dim("source removed, entry pruned")}`);
      } else if (result.status === "error") {
        printUnlockedSource(result.source, sources, outcomes);
      }
    }
  }
}

const SYNC_ENGINES: ReadonlyArray<{
  name: string;
  label: string;
  run: (requests: readonly string[], prune: boolean) => Promise<unknown>;
}> = [
  { name: "mcp", label: "\nMCP Servers", run: () => syncMcpServers() },
  { name: "rules", label: "Rules", run: () => syncRules() },
  {
    name: "skills",
    label: "Skills",
    run: (requests) => (requests.length ? syncSkillsOrThrow({ requestedSkills: requests }) : syncSkillsOrThrow()),
  },
  { name: "commands", label: "Commands", run: (_, prune) => syncCommands({ prune }) },
  { name: "agents", label: "Agents", run: () => syncAgentDefs() },
  // Keep in step with buildSyncModules (src/sync-runner.ts): a module left out
  // here is skipped by `sync --pull` (hook scripts once stayed stale this way).
  { name: "hooks", label: "Hooks", run: () => syncHooks() },
  { name: "models", label: "Models", run: () => syncModels() },
  { name: "instructions", label: "Instructions", run: () => syncInstructions() },
];

/** Runs every engine even when one fails, and records the result for `agentbrew status`. */
async function syncAllEngines(
  requests: readonly string[],
  engines: typeof SYNC_ENGINES,
  prune: boolean,
): Promise<"deployed" | "partial"> {
  const collector = new SyncErrorCollector();
  const selected = engines.length < SYNC_ENGINES.length ? engines.map((engine) => engine.name) : undefined;
  for (const engine of engines) {
    console.log(chalk.bold(engine.label));
    try {
      await engine.run(requests, prune);
    } catch (error) {
      collector.add(new SyncError(engine.name, errorMessage(error), { cause: error }));
    }
  }
  if (collector.hasErrors) {
    saveSyncErrors(collector, selected);
    console.error(chalk.yellow(`\n  ⚠ ${collector.count} sync error(s):`));
    console.log(collector.summary());
    process.exitCode = 1;
    return "partial";
  }
  if (selected) saveSyncErrors(collector, selected);
  else clearSyncErrors();
  return "deployed";
}

function updateBuiltinSkillsIfNeeded(
  state: AgentBrewState,
  options: UpdateOptions | undefined,
  isDryRun: boolean,
): ExternalSkills {
  if (!isDryRun && !options?.skillName) {
    let protectedOwner = true;
    try {
      protectedOwner = hasProtectedSkillOwner(state, options?.requestedSkills);
    } catch (error) {
      console.warn(chalk.yellow(`  Could not verify skill owner protection: ${errorMessage(error)}`));
    }
    if (protectedOwner) {
      console.log(
        chalk.yellow("  External skills updater withheld to preserve owner skill paths; managed sources continue."),
      );
      return "withheld";
    }
    console.log(chalk.bold("Skills"));
    return updateBuiltinSkills();
  }
  return undefined;
}

async function reindexSourcesIfNeeded(
  sources: Source[],
  state: AgentBrewState,
  isDryRun: boolean,
): Promise<PullResult> {
  if (sources.length > 0 && !isDryRun) return reindexSourcesAndRecord(sources, state);
  return { shas: new Map(), outcomes: [] };
}

function printSourcePullPlan(sources: Source[], prefix: string): void {
  const remote = sources.filter((source) => source.type !== "local");
  if (remote.length === 0) return;
  console.log(chalk.bold(`\n${prefix}Sources`));
  for (const source of remote) console.log(`  Would pull ${redactUrlCredentials(source.url)}`);
}

function printInstalledSkillUpdates(
  sources: Source[],
  options: UpdateOptions | undefined,
  prefix: string,
  isDryRun: boolean,
  outcomes: readonly SourcePullOutcome[],
): void {
  if (sources.length === 0) return;
  console.log(chalk.bold(`\n${prefix}Installed skills`));
  if (isDryRun) console.log(chalk.dim("  Skipped (dry-run)"));
  printRefreshResults(refreshInstalledSkills(sources, options, outcomes));
}

function refreshCatalogRulesIfNeeded(isDryRun: boolean): void {
  if (isDryRun) return;
  const { refreshed } = refreshRecommendedCatalogRules(loadCatalog().rules);
  if (refreshed.length > 0) {
    console.log(
      chalk.dim(`\n  Refreshed ${refreshed.length} catalog rule(s) from catalog.yaml: ${refreshed.join(", ")}\n`),
    );
  }
}

/** Apply the dropped-skill prune from the global Agentfile before skills are refreshed. */
function pruneDroppedGlobalAgentfileSkills(state: AgentBrewState, options?: UpdateOptions): void {
  if (options?.dryRun || options?.pruneGlobalAgentfileSkills === false) return;
  const agentfile = loadAgentfile(expandHome("~/.config/agentbrew"));
  if (!agentfile) return;
  const pruned = pruneDroppedAgentfileSkills(agentfile, state, {
    removeStaging: (name) => removeInstalledSkillStaging(name, false),
  });
  saveState(state);
  if (pruned.length > 0) {
    console.log(chalk.dim(`  Pruned skills the Agentfile no longer lists: ${pruned.join(", ")}`));
  }
}

function selectedSyncEngines(options: UpdateOptions | undefined): typeof SYNC_ENGINES | undefined {
  return options?.only === undefined ? SYNC_ENGINES : filterSyncModules(SYNC_ENGINES, options.only);
}

export type UpdateResult = "deployed" | "partial" | "preview" | "stopped";

export async function update(options?: UpdateOptions): Promise<UpdateResult> {
  const engines = selectedSyncEngines(options);
  if (!engines) return "stopped";
  const selectedModules = new Set(engines.map((engine) => engine.name));
  const state = requireState();
  if (!state) return "stopped";
  const liveRequests = options?.skillName ? [] : readUpdateSkillRequests();
  if (!liveRequests) return "stopped";
  snapshotBeforeSync(options);
  const requestedSkills = [...new Set([...liveRequests, ...(options?.requestedSkills ?? [])])];

  const isDryRun = options?.dryRun ?? false;
  const prefix = isDryRun ? chalk.dim("[dry-run] ") : "";

  console.log(chalk.bold(`\n${prefix}Checking for updates...\n`));

  // 1. Update skills via npx skills update (skip in dry-run and single-skill modes)
  const external = selectedModules.has("skills")
    ? updateBuiltinSkillsIfNeeded(state, { ...options, requestedSkills }, isDryRun)
    : undefined;

  // Clear the mcpm-bridge attempted-missing cache so the next sync
  // retries every state server. mcpm's registry may have grown since
  // last attempt; --pull is the user's explicit "refresh external
  // sources" signal so we treat the cache as stale.
  if (!isDryRun) {
    clearMcpmBridgeAttemptedMissing();
  }

  // 2. Prune skills the global Agentfile dropped, so step 3 does not copy them back
  if (selectedModules.has("skills")) pruneDroppedGlobalAgentfileSkills(state, options);

  // 3. Re-index all sources (pulls latest via git)
  const sources = getStateSources(state);
  const refresh = () => refreshSourceBytesAndReceipts(state, sources, options, prefix, { isDryRun, selectedModules });
  const targets = isDryRun
    ? []
    : sources
        .filter((source) => source.type !== "local")
        .map((source) => ({ path: getSourceCacheDir(source), source: source.url }));
  const refreshResult = isDryRun
    ? await refresh()
    : await withSourceCheckoutLeases(targets, refresh, { skipUnavailable: true });

  // 6. Refresh slimmed catalog rule bodies into shared-rules.md before deploy
  // (`sync --pull` exits before installRecommended; regular sync runs refresh there).
  if (selectedModules.has("rules")) refreshCatalogRulesIfNeeded(isDryRun);

  // 7. Re-sync all engines to all agents (skip in dry-run)
  const result = isDryRun ? "preview" : await syncAllEngines(requestedSkills, engines, options?.prune !== false);

  printUpdateCompletion(prefix, external, result !== "partial", refreshResult);
  return result;
}

async function refreshSourceBytesAndReceipts(
  state: AgentBrewState,
  sources: Source[],
  options: UpdateOptions | undefined,
  prefix: string,
  selection: { isDryRun: boolean; selectedModules: ReadonlySet<string> },
): Promise<{ skipped: number; checkoutIds: string[] }> {
  const { isDryRun, selectedModules } = selection;
  if (isDryRun) printSourcePullPlan(sources, prefix);
  if (isDryRun && selectedModules.has("commands") && options?.prune !== false) {
    console.log("Command removals are not shown. Use --no-prune to keep stale commands on pull.");
  }
  const { shas: knownShas, outcomes } = await reindexSourcesIfNeeded(sources, state, isDryRun);
  const unavailableSources = new Set(outcomes.filter((outcome) => outcome.checkoutId).map((outcome) => outcome.source));
  const unavailablePaths = sources
    .filter((source) => source.type !== "local" && unavailableSources.has(source.url))
    .map(getSourceCacheDir);
  const checkouts = await pullReadCheckouts(state, outcomes, {
    unavailablePaths,
    dryRun: isDryRun,
    includeMcpRuntimes: selectedModules.has("mcp"),
  });
  const skipped = checkouts.skipped + outcomes.filter((outcome) => outcome.status === "skipped").length;
  if (checkouts.failed) process.exitCode = 1;

  // 4. Refresh installed skill files from updated caches (skip writes in dry-run)
  if (selectedModules.has("skills")) printInstalledSkillUpdates(sources, options, prefix, isDryRun, outcomes);

  // 5. Update lock file with latest SHAs (skip in dry-run)
  if (!isDryRun) {
    printLockResults(sources, knownShas, outcomes);
  }

  const checkoutIds = [...new Set(outcomes.flatMap((outcome) => (outcome.checkoutId ? [outcome.checkoutId] : [])))];
  return { skipped, checkoutIds };
}

function printUpdateCompletion(
  prefix: string,
  external: ExternalSkills,
  synced: boolean,
  { skipped, checkoutIds }: { skipped: number; checkoutIds: string[] },
): void {
  if (!synced) {
    console.log(chalk.bold.yellow("\n⚠ Update finished with sync errors — run `agentbrew status` for details.\n"));
  } else if (process.exitCode) {
    console.log(chalk.bold("\nUpdate finished with refresh errors; review source outcomes above.\n"));
  } else if (skipped) {
    console.log(chalk.bold("\nUpdate finished with skipped sources or runtimes; review the reasons above.\n"));
  } else if (!external || external === "withheld") {
    const message = external ? "Managed updates complete; external skills updater withheld" : "Update complete";
    console.log(chalk.bold(`\n${prefix}✓ ${message}.\n`));
  }
  if (checkoutIds.length) {
    console.log(
      `Skipped source checkout IDs: ${checkoutIds.join(", ")}. For agentbrew catalog release-stale recovery steps, see ${SOURCE_LEASE_RECOVERY_URL}`,
    );
  }
  if (external && external !== "withheld") {
    const managed = synced && !process.exitCode && !skipped ? "Managed updates complete. The" : "The";
    console.log(chalk.bold.yellow(`${managed} external skill ${external}.\n`));
    // MCP publication checks the process exit code while deploying each runtime.
    if (external !== "check timed out") process.exitCode ||= 1;
  }
}

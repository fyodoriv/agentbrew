import {
  accessSync,
  constants,
  cpSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import yaml from "js-yaml";
import { LOCAL_SKILL_DIRECTORY_ORIGIN } from "../agentfile-skill-directories.js";
import { undetectedAgentNames } from "../agents.js";
import { getSourceCacheDir, sourceCacheRoot } from "../catalog/index-source.js";
import { ORCA_SKILL_SOURCE, orcaSkillPath, refreshOrcaSkills } from "../catalog/orca-skills.js";
import { conversionPluginFor, recordedSkillConversion } from "../catalog/skill-conversions.js";
import { installedSkillOwners } from "../catalog/skill-owners.js";
import { sourceCheckoutKey } from "../catalog/source-checkout-lease.js";
import { loadCatalog } from "../catalog/types.js";
import { filterReadsFromAgents } from "../core/agents.js";
import type { Context } from "../core/context.js";
import { createContext } from "../core/context.js";
import { errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { createLogger, logSkipped } from "../core/logger.js";
import { redactUrlCredentials } from "../core/redact-url.js";
import { findAgentbrewRepoRoot, isOwnTestFixture } from "../core/repo-root.js";
import { UnreadableFileError } from "../core/unreadable-file.js";
import { loadManifest, type Manifest, saveManifest } from "../manifest.js";
import { BACKUPS_DIR, INSTALLED_SKILLS_DIR } from "../paths.js";
import { pluginSkillDirs } from "../plugins/contributions.js";
import { replaceCachedSkill } from "../skills/copy-skill-directory.js";
import { sameSkillTree } from "../skills/same-skill-tree.js";
import { matchOffNames, offSkillKeys } from "../skills-off.js";
import { loadState } from "../state.js";
import type { AgentBrewState, AgentConfig, SkillFeature, SkillSourceDir, Source, SyncOptions } from "../types.js";
import { AGENT_DEFINITIONS, DEFAULT_SUPPORTED_SKILL_FEATURES, VENDOR_NEUTRAL_SKILLS_DIR } from "../types.js";
import { dormantCatalogOwnerPaths } from "../update-owner-preservation.js";
import { expandHome } from "../utils.js";
import { codexHome, syncCodexBudget } from "./codex-skill-inventory.js";
import { protectedLocalSkillPaths, reconcileLocalSkillLinks } from "./local-skill-links.js";
import { type NameClash, warnNameClashes } from "./name-clashes.js";
import { getOrcaCodexHomes } from "./orca-codex-homes.js";
import { ruleSkillNames } from "./rule-skill-names.js";
import { isMissingTarget, readSource, readSourceValue, reportSourceError, warnSourceGone } from "./source-read.js";

interface SkillSource {
  label: string;
  path: string;
  scanner: typeof scanSkillDirs;
  installedSkillNames?: Set<string>;
}

interface SourceSkillFilter {
  rootPath: string;
  installedSkillNames: Set<string>;
}

/** Carve-out: shared (per-entry skill predicate; isolating this keeps
 *  {@link scanSkillDirs} under biome's cognitive-complexity limit).
 *  Uses `statSync` (follows symlinks) so source layouts like
 *  trailofbits/skills — where `.codex/skills/<name>` is a relative symlink
 *  into `plugins/<plugin>/skills/<name>` — are recognized as skill entries.
 *  Missing link targets do not count as skills. */
function isSkillEntry(entryPath: string): boolean {
  return (
    !!statSync(entryPath, { throwIfNoEntry: false })?.isDirectory() &&
    !!statSync(join(entryPath, "SKILL.md"), { throwIfNoEntry: false })
  );
}

/** Carve-out: shared (per-entry filter for {@link deepScanSkillDirs}; isolating
 *  this keeps the outer scan under biome's cognitive-complexity limit). */
function isScanCandidate(entry: { isDirectory(): boolean; name: string }): boolean {
  if (!entry.isDirectory() || entry.name.startsWith(".")) return false;
  if (entry.name === "node_modules" || entry.name === "__pycache__") return false;
  return true;
}

/** Carve-out: shared (deep-scan fallback for non-standard skill layouts).
 *  Recursively find all directories containing SKILL.md anywhere in the tree.
 *  Skips node_modules, __pycache__, and hidden directories. Bounded by maxDepth
 *  (default 6) to avoid pathological deep trees. Mirrors the catalog code path
 *  in {@link "../catalog/index-source.ts" } `deepScanForSkills` — handles repo
 *  layouts where skills live at non-standard paths, e.g. team-skills' nested
 *  `teams/<team>/<skill>/SKILL.md` and `templates/<skill>/SKILL.md`. */
function deepScanSkillDirs(rootPath: string, onError?: (error: Error) => void, maxDepth = 6): string[] {
  const results: string[] = [];
  const seenNames = new Set<string>();
  const queue: { dir: string; depth: number }[] = [{ dir: rootPath, depth: 0 }];

  for (let current = queue.shift(); current; current = queue.shift()) {
    if (current.depth > maxDepth) continue;
    const dir = current.dir;
    for (const entry of readSource(`skill source ${dir}`, () => readdirSync(dir, { withFileTypes: true }), onError)) {
      if (!isScanCandidate(entry)) continue;
      const entryPath = join(current.dir, entry.name);
      // Skip before the name is recorded, so a fixture never hides a real skill.
      if (isOwnTestFixture(entryPath)) continue;
      if (
        readSourceValue(`skill source ${entryPath}`, () => isSkillEntry(entryPath), onError) &&
        !seenNames.has(entry.name)
      ) {
        seenNames.add(entry.name);
        results.push(entryPath);
      }
      queue.push({ dir: entryPath, depth: current.depth + 1 });
    }
  }
  return results;
}

/** Carve-out: shared (default scanner used for every local + remote skill source).
 *  Scan for skill directories (each containing SKILL.md) at root and in skills/ subdir.
 *  Falls back to a recursive deep scan when neither location yields anything — needed
 *  for nested layouts like team-skills (`teams/<team>/<skill>/`, `templates/<skill>/`)
 *  and obs-as-code (`src/scaffold/<agent>/skills/<skill>/`). The same deep-scan
 *  fallback exists in `catalog/index-source.ts` `scanDirectoryForSkills`; both code
 *  paths agree on which directories count as a skill. */
export function scanSkillDirs(
  sourcePath: string,
  onError?: (error: Error) => void,
  onGone?: (path: string) => void,
): string[] {
  return readSource(
    `skill source ${sourcePath}`,
    () => {
      if (statSync(sourcePath, { throwIfNoEntry: false })) return readSkillDirs(sourcePath, onError);
      onGone?.(sourcePath);
      return [];
    },
    onError,
  );
}

function readSkillDirs(sourcePath: string, onError?: (error: Error) => void): string[] {
  const seen = new Set<string>();
  const results: string[] = [];
  const dirs = [sourcePath];
  const skillsSubdir = join(sourcePath, "skills");
  if (readSourceValue(`skill source ${skillsSubdir}`, () => statSync(skillsSubdir, { throwIfNoEntry: false }), onError))
    dirs.push(skillsSubdir);
  for (const dir of dirs) {
    for (const entry of readSource(`skill source ${dir}`, () => readdirSync(dir), onError)) {
      if (seen.has(entry)) continue;
      const entryPath = join(dir, entry);
      if (readSourceValue(`skill source ${entryPath}`, () => isSkillEntry(entryPath), onError)) {
        seen.add(entry);
        results.push(entryPath);
      }
    }
  }
  // Deep-scan fallback: only when standard locations found nothing. This avoids
  // double-discovering skills for repos with the standard root/skills layout
  // while still finding skills in repos like team-skills (nested under teams/).
  if (results.length === 0) return deepScanSkillDirs(sourcePath, onError);
  return results.filter((dir) => !isOwnTestFixture(dir));
}

/** Carve-out: shared (legacy `format: tasks-md` source layout — read by every
 *  carve-out's deploy phase regardless of which agent owns the source dir). */
export function scanTasksMdSkills(
  commandsDir: string,
  onError?: (error: Error) => void,
  onGone?: (path: string) => void,
): string[] {
  return readSource(
    `skill source ${commandsDir}`,
    () => {
      if (statSync(commandsDir, { throwIfNoEntry: false })) return readTasksMdSkills(commandsDir, onError);
      onGone?.(commandsDir);
      return [];
    },
    onError,
  );
}

function readTasksMdSkills(commandsDir: string, onError?: (error: Error) => void): string[] {
  const skills: string[] = [];
  for (const agentDir of readdirSync(commandsDir)) {
    const skillsPath = join(commandsDir, agentDir, "skills");
    if (!readSourceValue(`skill source ${skillsPath}`, () => statSync(skillsPath, { throwIfNoEntry: false }), onError))
      continue;
    for (const skill of readSource(`skill source ${skillsPath}`, () => readdirSync(skillsPath), onError)) {
      const skillPath = join(skillsPath, skill);
      if (
        readSourceValue(
          `skill source ${skillPath}`,
          () => statSync(skillPath, { throwIfNoEntry: false })?.isDirectory(),
          onError,
        )
      )
        skills.push(skillPath);
    }
  }
  return skills;
}

function normalizedPath(path: string): string {
  return resolve(expandHome(path)).replace(/\/+$/, "");
}

function isWithinPath(path: string, rootPath: string): boolean {
  const normalized = normalizedPath(path);
  const root = normalizedPath(rootPath);
  return normalized === root || normalized.startsWith(`${root}/`);
}

function sourceRootPath(source: Source): string {
  return source.type === "local" ? expandHome(source.url) : getSourceCacheDir(source);
}

function checkoutPathKey(path: string): string | undefined {
  try {
    return sourceCheckoutKey(path);
  } catch {
    return undefined;
  }
}

/** Compare registered paths even when a skill leaf is temporarily missing. */
function unavailableSkillSourcePaths(
  state: AgentBrewState | undefined,
  failedRoots: string[] = [],
): (path: string) => boolean {
  const roots = (state?.sources ?? []).filter((source) => source.skippedCheckoutId).map(sourceRootPath);
  roots.push(...failedRoots);
  if (roots.length === 0) return () => false;
  const keys = roots.map(checkoutPathKey).filter((root) => root !== undefined);
  return (path) => {
    if (roots.some((root) => isWithinPath(path, root))) return true;
    const key = checkoutPathKey(path);
    return key !== undefined && keys.some((root) => isWithinPath(key, root));
  };
}

function buildSourceSkillFilters(sources: Source[]): SourceSkillFilter[] {
  return sources.map((source) => ({
    rootPath: sourceRootPath(source),
    installedSkillNames: new Set(source.skillsInstalled),
  }));
}

function filterForPath(path: string, filters: SourceSkillFilter[]): Set<string> | undefined {
  let matched: SourceSkillFilter | undefined;
  for (const filter of filters) {
    if (!isWithinPath(path, filter.rootPath)) continue;
    if (!matched || normalizedPath(filter.rootPath).length > normalizedPath(matched.rootPath).length) {
      matched = filter;
    }
  }
  return matched?.installedSkillNames;
}

export function selectedSkillPaths(skillPaths: string[], installedSkillNames: Set<string> | undefined): string[] {
  if (!installedSkillNames) return skillPaths;
  return skillPaths.filter((skillPath) => installedSkillNames.has(basename(skillPath)));
}

function allInstalledSkillNames(sources: Source[]): Set<string> {
  return new Set(sources.flatMap((source) => source.skillsInstalled));
}

function legacyInstalledSkillNames(
  path: string,
  filters: SourceSkillFilter[],
  sources: Source[],
): Set<string> | undefined {
  if (isWithinPath(path, INSTALLED_SKILLS_DIR)) return allInstalledSkillNames(sources);
  return filterForPath(path, filters);
}

/** Carve-out: shared (returns the same source list for every carve-out's
 *  deploy phase; per-agent filtering happens later in {@link buildDeployTargets}). */
export function getSkillSources(plugins = pluginSkillDirs()): SkillSource[] {
  const agentBrewDir =
    process.env.AGENTBREW_DIR ??
    findAgentbrewRepoRoot("skill-plugins/dev") ??
    resolve(join(import.meta.dirname, "..", ".."));
  const state = loadState();
  const stateSources = state?.sources ?? [];
  const sourceFilters = buildSourceSkillFilters(stateSources);
  const unavailable = unavailableSkillSourcePaths(state);
  const localSources: SkillSource[] = stateSources
    .filter((s) => s.type === "local")
    .map((s) => ({
      label: basename(s.url),
      path: expandHome(s.url),
      scanner: scanSkillDirs,
      installedSkillNames: new Set(s.skillsInstalled),
    }));
  const legacySources: SkillSource[] = (state?.skillSourceDirs ?? []).map((dir: SkillSourceDir) => ({
    label: dir.label,
    path: expandHome(dir.path),
    scanner: dir.format === "tasks-md" ? scanTasksMdSkills : scanSkillDirs,
    installedSkillNames: legacyInstalledSkillNames(dir.path, sourceFilters, stateSources),
  }));
  // Deduplicate by path — local sources take precedence over legacy
  const seenPaths = new Set(localSources.map((s) => s.path));
  const uniqueLegacy = legacySources.filter((s) => !seenPaths.has(s.path));
  const builtIn: SkillSource = {
    label: "agentbrew",
    path: join(agentBrewDir, "skill-plugins", "dev"),
    scanner: scanSkillDirs,
  };
  // v2 plugin skill dirs come from the lock on every sync, never from state (#208).
  const pluginSources: SkillSource[] = plugins.map((d) => ({ ...d, scanner: scanSkillDirs }));
  // A source entry for the built-in folder (this repo's Agentfile adds one) must
  // not filter it: a project Agentfile may add skills, never remove them (#2770).
  const builtInPath = resolve(builtIn.path);
  // User sources first (higher priority), then plugins, then built-in
  const allFolders = new Set(
    (state?.skillSourceDirs ?? [])
      .filter((dir) => dir.origin === LOCAL_SKILL_DIRECTORY_ORIGIN)
      .map((dir) => resolve(expandHome(dir.path))),
  );
  const seen = new Set<string>();
  return [...localSources, ...uniqueLegacy, ...pluginSources, builtIn].flatMap((source) => {
    const path = resolve(source.path);
    if (seen.has(path) || unavailable(path)) return [];
    seen.add(path);
    return [
      {
        ...source,
        scanner: allFolders.has(path) ? scanSkillDirs : source.scanner,
        installedSkillNames: allFolders.has(path) || path === builtInPath ? undefined : source.installedSkillNames,
      },
    ];
  });
}

/** Where a symlink in `directory` points. The OS resolves a relative target
 *  against the real folder, so when `directory` is itself a symlink (for
 *  example `~/.claude/skills` -> `~/dotfiles/claude/skills`), resolve it
 *  against `realpath(directory)`, not the link text (#1920). */
function symlinkTargetPath(entryPath: string, directory: string): string {
  const linkTarget = readlinkSync(entryPath);
  if (isAbsolute(linkTarget)) return resolve(linkTarget);
  let realDirectory = directory;
  try {
    realDirectory = realpathSync(directory);
  } catch (e) {
    logSkipped("sync/skills-sync/symlinkTargetPath/realpath", e);
  }
  return resolve(realDirectory, linkTarget);
}

function retireDanglingDeclaredSkillLink(
  dest: string,
  roots: readonly string[],
  unavailable: (path: string) => boolean,
  dryRun: boolean,
): boolean {
  if (roots.length === 0) return false;
  try {
    if (statSync(dest, { throwIfNoEntry: false })) return false;
    const target = symlinkTargetPath(dest, dirname(dest));
    if (basename(dest) !== basename(target)) return false;
    if (!roots.some((root) => isWithinPath(target, root)) || unavailable(target)) return false;
    if (!dryRun) unlinkSync(dest);
    return true;
  } catch (error) {
    logSkipped("sync/skills-sync/retireDanglingDeclaredSkillLink", error);
    return false;
  }
}

/**
 * Whether a broken link to `target` can be agentbrew's: the target is inside a
 * folder agentbrew deploys skills from. Any other broken link is the person's,
 * for example a folder on a drive that is not connected (#3075).
 */
function skillSourceTargets(sources = getSkillSources): (target: string) => boolean {
  // Read on the first broken link only: most folders hold none.
  let roots: string[] | undefined;
  return (target) => {
    roots ??= [
      ...sources().map((source) => source.path),
      ...(loadState()?.sources ?? []).map(sourceRootPath),
      expandHome(INSTALLED_SKILLS_DIR),
      // Another installer links through the shared folder. Such a link breaks
      // when agentbrew removes the entry there, for example for `skillsOff:`.
      expandHome(VENDOR_NEUTRAL_SKILLS_DIR),
      // Git sources, also removed ones (CACHE_DIR in catalog/index-source.ts).
      expandHome("~/.cache/agentbrew/sources"),
    ];
    return roots.some((root) => isWithinPath(target, root));
  };
}

/** Share sync's ownership rule with status. Cache source roots for one scan. */
export function managedSkillLinks(onLockError: (message: string) => void): (entryPath: string) => boolean {
  const isSourceTarget = skillSourceTargets(() => {
    try {
      return getSkillSources();
    } catch (error) {
      if (!(error instanceof UnreadableFileError)) throw error;
      onLockError(error.message);
      return getSkillSources([]);
    }
  });
  return (entryPath) => isSourceTarget(symlinkTargetPath(entryPath, dirname(entryPath)));
}

/** Carve-out: shared (per-entry user-data preserver; isolating this keeps
 *  {@link cleanSymlinks} under biome's cognitive-complexity limit).
 *  Removes agentbrew's symlinks (working or broken) and `.agentbrew-filtered`
 *  directories; preserves user-created symlinks pointing at non-source paths. */
function cleanEntry(
  entryPath: string,
  directory: string,
  knownSourcePaths: Set<string>,
  isSourceTarget: (target: string) => boolean,
): boolean {
  try {
    const stat = lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      // Dangling only when following the link fails, as the OS would.
      const target = symlinkTargetPath(entryPath, directory);
      if (knownSourcePaths.has(target) || (!existsSync(entryPath) && isSourceTarget(target))) {
        unlinkSync(entryPath);
        return true;
      }
    } else if (stat.isDirectory() && existsSync(join(entryPath, ".agentbrew-filtered"))) {
      rmSync(entryPath, { recursive: true });
      return true;
    }
  } catch (e) {
    logSkipped("sync/skills-sync/cleanEntry", e);
  }
  return false;
}

/** Carve-out: shared (every carve-out's skillsDir is swept by this before redeploy). */
function cleanSymlinks(directory: string, knownSourcePaths: Set<string>, protectedPaths: ReadonlySet<string>): number {
  if (!existsSync(directory)) return 0;
  const isSourceTarget = skillSourceTargets();
  let removed = 0;
  try {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);
      if (!protectedPaths.has(path) && cleanEntry(path, directory, knownSourcePaths, isSourceTarget)) removed++;
    }
  } catch (e) {
    logSkipped("sync/skills-sync/cleanSymlinks", e);
  }
  return removed;
}

/** Carve-out: shared (single-dir broken-symlink sweeper; used by both detected
 *  carve-outs at apply time and the global post-sync sweep below). */
function removeBrokenSymlinksFromDir(
  skillsDir: string,
  protectedPaths: ReadonlySet<string>,
  unavailable: (path: string) => boolean,
  isSourceTarget: (target: string) => boolean,
  kept: Set<string>,
): number {
  let removed = 0;
  try {
    for (const entry of readdirSync(skillsDir)) {
      const entryPath = join(skillsDir, entry);
      if (protectedPaths.has(entryPath)) continue;
      try {
        if (!lstatSync(entryPath).isSymbolicLink()) continue;
        // Follow the link itself, so a relative target resolves against the
        // real folder even when `skillsDir` is a symlink (#1920).
        if (existsSync(entryPath)) continue;
        const target = symlinkTargetPath(entryPath, skillsDir);
        if (unavailable(target)) continue;
        if (isSourceTarget(target)) {
          unlinkSync(entryPath);
          removed++;
        } else {
          kept.add(entryPath);
        }
      } catch (e) {
        logSkipped("sync/skills-sync/removeBrokenSymlinksFromDir/unlink", e);
      }
    }
  } catch (e) {
    logSkipped("sync/skills-sync/removeBrokenSymlinksFromDir/readdir", e);
  }
  return removed;
}

/**
 * Carve-out: shared (sweeps every detected + non-detected agent's skillsDir,
 * including former carve-outs the user has uninstalled). Exported for
 * `src/repair.ts` to share this implementation instead of duplicating it.
 *
 * Issue 3/4 of `sync-idempotent-and-complete`: a regular `sync` used to
 * ignore stale symlinks in dirs of uninstalled agents and hand them off
 * to `status --fix`. Calling this at the tail of `syncSkills` closes that
 * gap so `sync` converges to zero drift in one pass.
 */
export function cleanBrokenSymlinksGlobally(
  protectedPaths: ReadonlySet<string> = protectedLocalSkillPaths(loadManifest()),
  unavailable = unavailableSkillSourcePaths(loadState()),
  /** Collects the broken links that stay because agentbrew did not make them. */
  kept: Set<string> = new Set(),
): number {
  const targets = AGENT_DEFINITIONS.filter((a) => existsSync(expandHome(a.skillsDir))).map((a) =>
    expandHome(a.skillsDir),
  );
  const vendorNeutral = expandHome(VENDOR_NEUTRAL_SKILLS_DIR);
  if (existsSync(vendorNeutral)) targets.push(vendorNeutral);

  const isSourceTarget = skillSourceTargets();
  let removed = 0;
  for (const skillsDir of new Set(targets)) {
    removed += removeBrokenSymlinksFromDir(skillsDir, protectedPaths, unavailable, isSourceTarget, kept);
  }
  return removed;
}

// ── Pure types ──────────────────────────────────────────────────────────────

interface CollectedSkill {
  name: string;
  sourcePath: string;
  sourceLabel: string;
  /** Features declared in SKILL.md frontmatter. Empty for "basic" skills. */
  features: SkillFeature[];
}

interface SkillSkipped {
  name: string;
  /** Human-readable reason, e.g. `unsupported feature: hooks`. */
  reason: string;
  /** Machine-readable list of features this agent does not support. */
  missingFeatures: SkillFeature[];
}

interface SkillTargetDiff {
  label: string;
  skillsDir: string;
  symlinks: Array<{ name: string; sourcePath: string }>;
  /** Skills not deployed to this target because the agent does not support
   *  one or more features the skill declares. Surfaced in status output so
   *  users see why a skill is missing instead of treating it as a silent bug. */
  skipped: SkillSkipped[];
}

/** A real directory where sync puts a managed skill symlink. It holds a
 *  SKILL.md, so it is a copy of the skill, and agents load the copy instead
 *  of the source (#366). */
export interface SkillCopy {
  /** Deploy target: an agent name, or `.agents` for `~/.agents/skills`. */
  label: string;
  name: string;
  /** The copy: `<skillsDir>/<name>`. */
  path: string;
  sourcePath: string;
}

/** A skill copy that sync moved into the backups folder. */
export interface ReplacedSkillCopy extends SkillCopy {
  backupPath: string;
}

export interface SkillsSyncResult {
  agentCount: number;
  skillCount: number;
  failed: number;
  failedDestinations: string[];
  bySource: Record<string, number>;
  vendorNeutral: boolean;
  /** Per-target skip lists — mirrors SkillTargetDiff.skipped. Empty when no
   *  skill/agent pair triggers a compatibility miss. */
  skipped: Record<string, SkillSkipped[]>;
  /** Skill copies this run moved to the backups folder and replaced with the
   *  managed symlink. */
  replacedCopies: ReplacedSkillCopy[];
}

// ── Pure functions (no I/O, trivially testable) ─────────────────────────────

/** Carve-out: shared (frontmatter parser feeding {@link missingAgentFeatures}).
 *  Skills without explicit features deploy everywhere. */
export function extractFrontmatterFeatures(frontmatter: Record<string, unknown> | null | undefined): SkillFeature[] {
  if (!frontmatter || typeof frontmatter !== "object") return [];
  const features: SkillFeature[] = [];
  if (frontmatter["allowed-tools"] !== undefined) features.push("allowed-tools");
  const context = frontmatter.context;
  // Skills CLI matrix uses `context: fork` (string). Also accept an array
  // containing "fork" for forward-compat with richer context syntaxes.
  if (context === "fork" || (Array.isArray(context) && context.includes("fork"))) {
    features.push("context-fork");
  }
  if (frontmatter.hooks !== undefined) features.push("hooks");
  return features;
}

/** Carve-out: shared (compatibility-matrix lookup; `undefined` agent support
 *  treated as the {@link DEFAULT_SUPPORTED_SKILL_FEATURES} baseline). */
export function missingAgentFeatures(
  skillFeatures: readonly SkillFeature[],
  agentSupported: readonly SkillFeature[] | undefined,
): SkillFeature[] {
  const supported = new Set(agentSupported ?? DEFAULT_SUPPORTED_SKILL_FEATURES);
  return skillFeatures.filter((feat) => !supported.has(feat));
}

/** Carve-out: shared (deduplicates skills from pre-scanned sources;
 *  first source wins. `featuresByPath` absent → every skill is feature-free). */
export function collectSkills(
  scannedSources: Array<{ label: string; skillPaths: string[] }>,
  featuresByPath?: Map<string, SkillFeature[]>,
): {
  skills: Map<string, CollectedSkill>;
  bySource: Record<string, number>;
  clashes: NameClash[];
} {
  const winners = new Map<string, CollectedSkill>();
  const clashes = new Map<string, NameClash>();
  const bySource: Record<string, number> = {};

  for (const source of scannedSources) {
    for (const skillPath of source.skillPaths) {
      const name = basename(skillPath);
      const key = name.toLowerCase();
      const winner = winners.get(key);
      if (winner) {
        if (winner.name !== name) {
          const clash: NameClash = clashes.get(key) ?? { name: winner.name, owner: winner.sourceLabel, skipped: [] };
          clash.skipped = [...new Set([...clash.skipped, source.label])];
          clashes.set(key, clash);
        }
        continue;
      }
      winners.set(key, {
        name,
        sourcePath: skillPath,
        sourceLabel: source.label,
        features: featuresByPath?.get(skillPath) ?? [],
      });
      bySource[source.label] = (bySource[source.label] ?? 0) + 1;
    }
  }

  const skills = new Map([...winners.values()].map((skill) => [skill.name, skill]));
  return { skills, bySource, clashes: [...clashes.values()] };
}

/** Carve-out: shared (per-target symlink plan; skills declaring a feature
 *  the target agent doesn't support are routed to `skipped` not `symlinks`). */
export function computeSkillsDiff(
  filteredSkills: Map<string, CollectedSkill>,
  targets: DeployTarget[],
): SkillTargetDiff[] {
  return targets.map((target) => {
    const symlinks: Array<{ name: string; sourcePath: string }> = [];
    const skipped: SkillSkipped[] = [];
    for (const [name, skill] of filteredSkills.entries()) {
      const missing = missingAgentFeatures(skill.features, target.supportedSkillFeatures);
      if (missing.length === 0) {
        symlinks.push({ name, sourcePath: skill.sourcePath });
      } else {
        const suffix = missing.length === 1 ? "feature" : "features";
        skipped.push({
          name,
          reason: `unsupported ${suffix}: ${missing.join(", ")}`,
          missingFeatures: missing,
        });
      }
    }
    return { label: target.label, skillsDir: target.skillsDir, symlinks, skipped };
  });
}

/** Carve-out: shared (sync-options unpacker). */
function parseSyncConfig(
  options?: SyncOptions,
  ctx?: Partial<Context>,
): { quiet: boolean; verbose: boolean; dryRun: boolean; log: Logger } {
  const quiet = options?.quiet ?? false;
  const verbose = options?.verbose ?? false;
  const dryRun = options?.dryRun ?? false;
  const log = ctx?.logger ?? createContext({ quiet, compact: options?.compact }).logger;
  return { quiet, verbose, dryRun, log };
}

/** Carve-out: shared (copy predicate for sync and `status`). True when
 *  `dest` is a real directory with a SKILL.md and is not a skill source
 *  itself. A directory without SKILL.md is the user's own data and stays. */
function isSkillCopy(dest: string, sourcePath: string, knownSourcePaths: Set<string>): boolean {
  if (!existsSync(sourcePath) || !existsSync(join(dest, "SKILL.md"))) return false;
  try {
    const stat = lstatSync(dest);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    const realDest = realpathSync(dest);
    if (knownSourcePaths.has(resolve(dest)) || knownSourcePaths.has(realDest)) return false;
    const realSource = realpathSync(sourcePath);
    return !isWithinPath(realSource, realDest) && !isWithinPath(realDest, realSource);
  } catch (e) {
    logSkipped("sync/skills-sync/isSkillCopy", e);
    return false;
  }
}

/** Carve-out: shared (moves a skill copy into the backups folder so sync can
 *  link the source in its place; nothing is deleted). */
export function backUpSkillCopy(dest: string, backupPath: string): void {
  mkdirSync(dirname(backupPath), { recursive: true });
  try {
    renameSync(dest, backupPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    cpSync(dest, backupPath, { recursive: true, verbatimSymlinks: true });
    rmSync(dest, { recursive: true });
  }
}

/** Where one sync run moves skill copies: `<backups>/skill-copies/<stamp>`. */
interface CopyBackups {
  root: string;
  replaced: ReplacedSkillCopy[];
}

/** Carve-out: shared (collision resolver — protects user-created entries in
 *  every carve-out's skillsDir before we redeploy). */
function resolveExistingDest(
  dest: string,
  symlink: { name: string; sourcePath: string },
  skillsDir: string,
  knownSourcePaths: Set<string>,
  recordedSource?: string,
): "replace" | "copy" | "skip-symlink" | "skip-directory" | "none" {
  // lstat, not existsSync: a broken link is an entry too (#3075).
  const destStat = lstatSync(dest, { throwIfNoEntry: false });
  if (!destStat) return "none";
  if (destStat.isSymbolicLink()) {
    const resolvedTarget = symlinkTargetPath(dest, skillsDir);
    const builtInSuffix = join(sep, "skill-plugins", "dev", symlink.name);
    const previousBuiltIn = resolvedTarget.endsWith(builtInSuffix) && symlink.sourcePath.endsWith(builtInSuffix);
    if (knownSourcePaths.has(resolvedTarget) || resolvedTarget === recordedSource || previousBuiltIn) {
      return "replace";
    }
    return "skip-symlink";
  }
  if (destStat.isDirectory()) {
    return isSkillCopy(dest, symlink.sourcePath, knownSourcePaths) ? "copy" : "skip-directory";
  }
  return "none";
}

/** Carve-out: shared (per-symlink writer; called for every carve-out's diff entry). */
function deploySymlinkEntry(
  symlink: { name: string; sourcePath: string },
  diff: SkillTargetDiff,
  knownSourcePaths: Set<string>,
  backups: CopyBackups,
  options: { verbose: boolean; log: Logger; dryRun: boolean; recordedSource?: string },
): "deployed" | "failed" | "skipped" {
  const { verbose, log } = options;
  const dest = join(diff.skillsDir, symlink.name);
  if (!existsSync(symlink.sourcePath)) {
    if (verbose) {
      log.log(`  ${log.yellow("!")} ${diff.label}: skipping ${symlink.name} (source missing)`);
    }
    return "skipped";
  }
  try {
    const resolution = resolveExistingDest(dest, symlink, diff.skillsDir, knownSourcePaths, options.recordedSource);
    if (resolution === "skip-symlink" || resolution === "skip-directory") {
      if (verbose) {
        const reason = resolution === "skip-symlink" ? "user-created symlink" : "user-created directory";
        log.log(`  ⚠ ${diff.label}: skipping ${symlink.name} (${reason})`);
      }
      return "skipped";
    }
    if (options.dryRun) return "deployed";
    if (resolution === "replace") unlinkSync(dest);
    if (resolution === "copy") {
      const backupPath = join(backups.root, diff.label, symlink.name);
      backUpSkillCopy(dest, backupPath);
      backups.replaced.push({
        label: diff.label,
        name: symlink.name,
        path: dest,
        sourcePath: symlink.sourcePath,
        backupPath,
      });
    }
    symlinkSync(symlink.sourcePath, dest);
    return "deployed";
  } catch (err) {
    const message = errorMessage(err);
    log.error(`  ✗ Failed to deploy skill ${symlink.name} to ${dest}: ${message}`);
    return "failed";
  }
}

/** Reconciliation protects both user entries and links we already deployed.
 * Only count a receipt when the link still points to the planned copy. */
function retainedLinks(
  diff: SkillTargetDiff,
  protectedPaths: ReadonlySet<string>,
  receipts?: Record<string, string>,
): number {
  return diff.symlinks.filter(({ name, sourcePath }) => {
    const dest = join(diff.skillsDir, name);
    if (!protectedPaths.has(dest) || receipts?.[dest] !== resolve(sourcePath)) return false;
    return (
      lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink() &&
      symlinkTargetPath(dest, diff.skillsDir) === resolve(sourcePath)
    );
  }).length;
}

/** Carve-out: shared (per-target deploy loop — runs once for each detected
 *  carve-out's SkillTargetDiff). */
function deployDiffTarget(
  diff: SkillTargetDiff,
  knownSourcePaths: Set<string>,
  backups: CopyBackups,
  options: {
    verbose: boolean;
    dryRun: boolean;
    log: Logger;
    protectedPaths: ReadonlySet<string>;
    preserveExisting: boolean;
    previewSources?: ReadonlyMap<string, string>;
    linkReceipts?: Record<string, string>;
    failedDestinations: string[];
    onDeployed: (dest: string, source: string) => void;
  },
): { label: string; deployed: number; failed: number; skipped: number } {
  const { verbose, dryRun, log } = options;
  if (!dryRun) {
    try {
      mkdirSync(diff.skillsDir, { recursive: true });
      prepareSkillLinks(diff.skillsDir, knownSourcePaths, options);
    } catch (error) {
      options.failedDestinations.push(diff.skillsDir);
      log.error(`  ✗ ${diff.label}: cannot prepare skills dir ${diff.skillsDir}: ${errorMessage(error)}`);
      return { label: diff.label, deployed: 0, failed: 1, skipped: 0 };
    }
  }
  let deployed = retainedLinks(diff, options.protectedPaths, options.linkReceipts);
  let failed = 0;
  const available = diff.symlinks.filter((link) => !options.protectedPaths.has(join(diff.skillsDir, link.name)));
  let skipped = diff.symlinks.length - available.length - deployed;
  for (const symlink of available) {
    const dest = join(diff.skillsDir, symlink.name);
    const preview = options.previewSources?.get(symlink.sourcePath);
    const result = deploySymlinkEntry(
      preview ? { ...symlink, sourcePath: preview } : symlink,
      diff,
      knownSourcePaths,
      backups,
      {
        verbose,
        log,
        dryRun,
        recordedSource: options.linkReceipts?.[dest],
      },
    );
    if (result === "deployed") {
      deployed++;
      if (!dryRun) options.onDeployed(dest, symlink.sourcePath);
    } else if (result === "failed") {
      options.failedDestinations.push(dest);
      failed++;
    } else skipped++;
  }
  return { label: diff.label, deployed, failed, skipped };
}

function prepareSkillLinks(
  directory: string,
  knownSourcePaths: Set<string>,
  options: { preserveExisting: boolean; protectedPaths: ReadonlySet<string> },
): void {
  if (!options.preserveExisting) cleanSymlinks(directory, knownSourcePaths, options.protectedPaths);
}

/** Carve-out: shared (per-carve-out summary line for the sync log). */
function formatTargetLine(
  result: { deployed: number; failed: number; skipped: number; label: string; incompatible?: number },
  verbose: boolean,
  dryRun: boolean,
  log: Logger,
): string | null {
  const hasChanges = result.deployed > 0 || result.failed > 0 || (result.incompatible ?? 0) > 0;
  if (!verbose && !hasChanges) return null;
  const failedSuffix = result.failed > 0 ? ` (${result.failed} failed)` : "";
  const skippedSuffix = result.skipped > 0 ? ` (${result.skipped} user-owned, skipped)` : "";
  const incompatibleSuffix = (result.incompatible ?? 0) > 0 ? ` (${result.incompatible} excluded from deployment)` : "";
  const icon = result.failed > 0 ? log.red("✗") : dryRun ? log.blue("~") : log.green("✓");
  return `  ${icon} ${result.label}: ${result.deployed} skills${failedSuffix}${skippedSuffix}${incompatibleSuffix}`;
}

/** Carve-out: shared (skill-path → declared-features map fed to {@link computeSkillsDiff}). */
function buildFeatureMap(scannedSources: Array<{ label: string; skillPaths: string[] }>): Map<string, SkillFeature[]> {
  const map = new Map<string, SkillFeature[]>();
  for (const source of scannedSources) {
    for (const skillPath of source.skillPaths) {
      const features = readSkillFeatures(skillPath);
      if (features.length > 0) map.set(skillPath, features);
    }
  }
  return map;
}

/** Carve-out: shared (per-skill frontmatter loader; malformed → empty so a
 *  bad skill does not block the sync). */
function readSkillFeatures(skillPath: string): SkillFeature[] {
  const skillMd = join(skillPath, "SKILL.md");
  if (!existsSync(skillMd)) return [];
  try {
    const content = readFileSync(skillMd, "utf-8");
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n/);
    if (!fmMatch) return [];
    const parsed = yaml.load(fmMatch[1]) as Record<string, unknown> | null | undefined;
    return extractFrontmatterFeatures(parsed);
  } catch (e) {
    logSkipped("sync/skills-sync/readSkillFeatures", e);
    return [];
  }
}

/** Carve-out: shared (final summary line covering every carve-out + sources). */
function logSyncSummary(
  bySource: Record<string, number>,
  deployedLinks: number,
  targetCount: number,
  dryRun: boolean,
  log: Logger,
): void {
  const sourceBreakdown = Object.entries(bySource)
    .map(([label, count]) => `${count} from ${label}`)
    .join(", ");
  const summaryIcon = dryRun ? log.blue("~") : log.green("✓");
  const verb = dryRun ? "Would deploy" : "Deployed";
  log.log(
    `\n${summaryIcon} ${verb} ${deployedLinks} skill links across ${targetCount} targets (available: ${sourceBreakdown})`,
  );
}

async function syncCodexTargets(
  deployTargets: DeployTarget[],
  options: SyncOptions | undefined,
  state: AgentBrewState | undefined,
  dryRun: boolean,
  log: Logger,
) {
  for (const target of deployTargets) {
    if (!target.codex) continue;
    await syncCodexBudget(
      dirname(target.skillsDir),
      [...(options?.requestedSkills ?? []), ...(state?.agentfileSkills ?? [])],
      dryRun,
      (message) => log.warn(message),
    );
  }
}

interface DeployTarget {
  codex?: boolean;
  label: string;
  skillsDir: string;
  supportedSkillFeatures?: SkillFeature[];
  preserveExisting?: boolean;
}

/** An agent folder that cannot be read must not stop the save of a source. */
function entriesOrWarn(skillsDir: string): Dirent[] {
  try {
    return readdirSync(skillsDir, { withFileTypes: true });
  } catch (e) {
    createLogger().warn(
      `  ! Skill links not checked, cannot read ${skillsDir}: ${errorMessage(e)}. ` +
        "Links there were not recorded; repair the folder, then add the source again.",
    );
    return [];
  }
}

/**
 * Names of the skills under `root` that an agent folder already links by name.
 * A new source entry records them: a sync unlinks every skill of a source that
 * the entry does not list.
 */
export function linkedSkillNames(root: string, stateAgents: AgentConfig[]): string[] {
  const vendorNeutralEnabled = process.env.AGENTBREW_VENDOR_NEUTRAL !== "0";
  const names = new Set<string>();
  for (const { skillsDir } of buildDeployTargets(resolveDetectedAgents(stateAgents), vendorNeutralEnabled)) {
    if (!existsSync(skillsDir)) continue;
    for (const entry of entriesOrWarn(skillsDir)) {
      if (!entry.isSymbolicLink()) continue;
      const target = symlinkTargetPath(join(skillsDir, entry.name), skillsDir);
      if (basename(target) !== entry.name || !isWithinPath(target, root)) continue;
      if (existsSync(join(target, "SKILL.md"))) names.add(entry.name);
    }
  }
  return [...names].sort();
}

/** Carve-out: shared (filters AGENT_DEFINITIONS to detected carve-outs +
 *  any non-delegated agents that still receive native sync writes). */
function resolveDetectedAgents(stateAgents: AgentConfig[]): Omit<AgentConfig, "detected">[] {
  const detectedNames = new Set(stateAgents.filter((a) => a.detected).map((a) => a.name));
  const skip = undetectedAgentNames({ agents: stateAgents });
  const selected = AGENT_DEFINITIONS.filter((agent) =>
    detectedNames.size > 0
      ? detectedNames.has(agent.name)
      : !skip.has(agent.name) && existsSync(dirname(expandHome(agent.skillsDir))),
  );
  const codexExcluded = stateAgents.find((agent) => agent.name === "codex")?.excludedByAgentfiles?.length;
  if (
    process.env.CODEX_HOME &&
    !codexExcluded &&
    !selected.some((agent) => agent.name === "codex") &&
    existsSync(codexHome())
  ) {
    const codex = AGENT_DEFINITIONS.find((agent) => agent.name === "codex");
    if (codex) selected.push({ ...codex, skillsDir: join(codexHome(), "skills") });
  }
  return selected;
}

/** Carve-out: shared (one DeployTarget per detected carve-out + the optional
 *  vendor-neutral `~/.agents/skills/` superset target — declares all features
 *  supported so nothing is needlessly skipped at the symlink-fan-out layer). */
export function buildDeployTargets(
  filteredAgents: Omit<AgentConfig, "detected">[],
  vendorNeutralEnabled: boolean,
): DeployTarget[] {
  const targets: DeployTarget[] = filteredAgents.map((agent) => ({
    label: agent.name,
    codex: agent.name === "codex",
    skillsDir: expandHome(agent.skillsDir),
    supportedSkillFeatures: agent.supportedSkillFeatures,
  }));
  const codex = filteredAgents.find((agent) => agent.name === "codex");
  if (codex) {
    const key = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
    const seen = new Set([key(dirname(expandHome(codex.skillsDir)))]);
    const homes = getOrcaCodexHomes();
    if (process.env.CODEX_HOME) homes.push({ path: codexHome(), label: "codex (active)" });
    for (const { path, label } of homes) {
      const id = key(path);
      if (seen.has(id)) continue;
      seen.add(id);
      const skillsDir = join(path, "skills");
      const stat = lstatSync(skillsDir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) continue;
      targets.push({
        label,
        skillsDir,
        supportedSkillFeatures: codex.supportedSkillFeatures,
        codex: true,
        preserveExisting: true,
      });
    }
  }
  if (vendorNeutralEnabled) {
    targets.push({
      label: ".agents",
      skillsDir: expandHome(VENDOR_NEUTRAL_SKILLS_DIR),
      supportedSkillFeatures: ["allowed-tools", "context-fork", "hooks"],
    });
  }
  return targets;
}

interface SkillsPlan {
  detectedAgents: Omit<AgentConfig, "detected">[];
  allSkills: Map<string, CollectedSkill>;
  bySource: Record<string, number>;
  clashes: NameClash[];
  deployTargets: DeployTarget[];
  vendorNeutralEnabled: boolean;
  diffs: SkillTargetDiff[];
  /** Every scanned skill source path, so sync can tell its own symlinks apart. */
  knownSourcePaths: Set<string>;
  initialCopies: Map<string, string>;
}

/** Keep discovery and old link recognition on the checkout. Only the installed
 * tree is safe to deploy: a pull changes the checkout before refresh commits. */
function planRemoteCopies(sources: Source[], scanned: { root: string; skillPaths: string[] }[]): Map<string, string> {
  const initial = new Map<string, string>();
  const remotes = sources.filter((source) => source.type !== "local");
  const cache = sourceCacheRoot();
  const roots = remotes.map((source) => ({ root: getSourceCacheDir(source), source }));
  const folders = scanned
    .map((folder) => ({
      folder,
      remote: roots.find((entry) => isWithinPath(folder.root, entry.root))?.source,
    }))
    .filter((entry) => entry.remote || isWithinPath(entry.folder.root, cache));
  const owners = installedSkillOwners(remotes, (source, name) =>
    folders.some(
      ({ folder, remote }) => remote === source && folder.skillPaths.some((path) => basename(path) === name),
    ),
  );
  const installedRoot = expandHome(INSTALLED_SKILLS_DIR);
  for (const { folder, remote } of folders) {
    if (!remote) {
      // Removing tracking leaves the folder opted in. Keep the installed
      // copy only when the checkout still matches it.
      folder.skillPaths = folder.skillPaths.map((path) => {
        const installed = join(installedRoot, basename(path));
        return sameSkillTree(path, installed) ? installed : path;
      });
      continue;
    }
    folder.skillPaths = folder.skillPaths.flatMap((path) => {
      const name = basename(path);
      if (!remote.skillsInstalled.includes(name)) return [path];
      if (owners.get(name) !== remote.url) return [];
      const installed = join(installedRoot, name);
      if (readableInstall(installed)) return [installed];
      if (!initial.has(installed)) initial.set(installed, path);
      return [path];
    });
  }
  return initial;
}

/** Missing and damaged installs both need a per-skill check before deployment. */
function readableInstall(installed: string): boolean {
  try {
    const file = join(installed, "SKILL.md");
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    accessSync(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Preserve every target of a failed copy before receipt reconciliation and cleanup. */
function seedRemoteCopies(plan: SkillsPlan, dryRun: boolean, log: Logger, preserve: Set<string>): string[] {
  const failed: string[] = [];
  for (const [installed, path] of plan.initialCopies) {
    try {
      if (lstatSync(installed, { throwIfNoEntry: false }))
        throw new Error("Back up the existing entry and restore a readable SKILL.md");
      if (!dryRun) replaceCachedSkill(realpathSync(path), installed);
    } catch (error) {
      const name = basename(path);
      const reason =
        (error as NodeJS.ErrnoException)?.code === "ENOSPC" ? "The disk is full. Free space" : errorMessage(error);
      log.error(`Failed to install ${name} at ${installed}: ${reason}. Check access and retry sync.`);
      failed.push(installed);
      for (const diff of plan.diffs) {
        preserve.add(join(diff.skillsDir, name));
        diff.symlinks = diff.symlinks.filter((link) => link.sourcePath !== installed);
      }
    }
  }
  return failed;
}

/** Carve-out: shared (read and pure diff phases of {@link syncSkills};
 *  {@link findSkillCopies} reuses them, so `status` checks the same targets
 *  sync writes). Returns null when no agent is detected. */
function planSkillsSync(
  state: AgentBrewState | undefined,
  onError: (error: Error, root: string) => void = reportSourceError,
  onGone?: (path: string) => void,
): SkillsPlan | null {
  const sources = getSkillSources();
  const detectedAgents = resolveDetectedAgents(state?.agents ?? []);
  if (detectedAgents.length === 0) return null;

  const rawScannedSources = sources.map((source) => ({
    root: source.path,
    label: source.label,
    skillPaths: source.scanner(
      source.path,
      (error) => onError(error, source.path),
      source.label === "agentbrew" ? undefined : onGone,
    ),
    installedSkillNames: source.installedSkillNames,
  }));

  // Off skills drop out here, but stay in `knownSourcePaths` below, so sync
  // still recognizes and removes the links it made for them.
  const off = offSkillKeys(state);
  const scannedSources = rawScannedSources.map((source) => ({
    root: source.root,
    label: source.label,
    skillPaths: selectedSkillPaths(source.skillPaths, source.installedSkillNames).filter(
      (skillPath) => !off.has(basename(skillPath).toLowerCase()),
    ),
  }));

  // Read SKILL.md feature declarations (allowed-tools / context-fork / hooks)
  // so computeSkillsDiff can route incompatible skills to the `skipped` list
  // per the vercel-labs/skills compatibility matrix.
  const missing = planRemoteCopies(state?.sources ?? [], scannedSources);
  const featuresByPath = buildFeatureMap(scannedSources);

  const { skills: allSkills, bySource, clashes } = collectSkills(scannedSources, featuresByPath);

  // Read features from cache only for first installs. Seed only winning skills.
  const initialCopies = new Map<string, string>();
  for (const [installed, path] of missing) {
    const skill = allSkills.get(basename(path));
    if (skill?.sourcePath !== path) continue;
    initialCopies.set(installed, path);
    skill.sourcePath = installed;
  }

  const filteredAgentNames = new Set(detectedAgents.map((a) => a.name));
  const filteredAgents = filterReadsFromAgents(detectedAgents, filteredAgentNames);

  const vendorNeutralEnabled = process.env.AGENTBREW_VENDOR_NEUTRAL !== "0";
  const deployTargets = buildDeployTargets(filteredAgents, vendorNeutralEnabled);

  const diffs = computeSkillsDiff(allSkills, deployTargets);

  // Collect all known skill source paths so cleanSymlinks can identify agentbrew-managed symlinks
  const knownSourcePaths = new Set<string>();
  for (const source of rawScannedSources) {
    for (const skillPath of source.skillPaths) {
      knownSourcePaths.add(resolve(skillPath));
    }
  }

  // A crash can leave the links in place before their receipts reach disk.
  for (const skill of allSkills.values()) {
    if (isWithinPath(skill.sourcePath, INSTALLED_SKILLS_DIR)) knownSourcePaths.add(resolve(skill.sourcePath));
  }

  return {
    detectedAgents,
    allSkills,
    bySource,
    clashes,
    deployTargets,
    vendorNeutralEnabled,
    diffs,
    knownSourcePaths,
    initialCopies,
  };
}

/**
 * Skills that the rules name, that agentbrew knows, and that sync would not
 * deploy. Skills the person turned off do not count.
 */
export function findRuleSkillsNotDeployed(
  state: AgentBrewState | undefined,
  knownNames: Iterable<string>,
  onError?: (error: Error) => void,
): string[] {
  const plan = planSkillsSync(state, onError);
  if (!plan) return [];
  const root = process.env.AGENTBREW_DIR ?? findAgentbrewRepoRoot("skill-plugins/dev");
  if (!root) return [];
  const known = new Set([
    ...knownNames,
    ...getSkillSources().flatMap((source) => source.scanner(source.path, onError).map((path) => basename(path))),
  ]);
  const off = offSkillKeys(state);
  return [...ruleSkillNames(root)]
    .filter((name) => known.has(name) && !plan.allSkills.has(name) && !off.has(name))
    .sort();
}

export interface MissingSkill {
  name: string;
  reason: string;
}

/** Why a requested skill is in no agent's skill folder. */
function missingSkillReason(state: AgentBrewState | undefined, plan: SkillsPlan, name: string): string {
  if (plan.allSkills.has(name)) {
    const skipped = plan.diffs.flatMap((diff) => diff.skipped).find((skill) => skill.name === name);
    return skipped?.reason ?? "sync could not link it into any agent";
  }
  const listed = (state?.sources ?? []).find((source) => source.skillsInstalled.includes(name));
  if (listed) return `sync did not deploy it from its source ${redactUrlCredentials(listed.url)}`;
  const entry = loadCatalog().skills.find((skill) => skill.name === name);
  if (entry) return `the install from ${redactUrlCredentials(entry.source)} did not finish`;
  return "no catalog skill or built-in skill has this name, and no source installed it";
}

/** The `name:` in a skill folder's SKILL.md, when it has one. */
function declaredSkillName(skillPath: string): string | undefined {
  try {
    const fmMatch = readFileSync(join(skillPath, "SKILL.md"), "utf-8").match(/^---\n([\s\S]*?)\n---\n/);
    const parsed = fmMatch ? (yaml.load(fmMatch[1]) as { name?: unknown } | null) : undefined;
    return typeof parsed?.name === "string" ? parsed.name : undefined;
  } catch (e) {
    logSkipped("sync/skills-sync/declaredSkillName", e);
    return undefined;
  }
}

/** Every name the skill folders in `directory` answer to: folder names and `name:` lines. */
function skillNamesIn(directory: string): string[] {
  if (!existsSync(directory)) return [];
  try {
    return readdirSync(directory).flatMap((entry) => {
      const path = join(directory, entry);
      if (!existsSync(join(path, "SKILL.md"))) return [];
      return [entry, declaredSkillName(path) ?? entry];
    });
  } catch (e) {
    logSkipped("sync/skills-sync/skillNamesIn", e);
    return [];
  }
}

/** True when the skill moved to a Claude plugin that is installed. */
function providedByClaudePlugin(name: string): boolean {
  const plugin = conversionPluginFor(name);
  if (!plugin) return false;
  try {
    const path = expandHome("~/.claude/plugins/installed_plugins.json");
    return Boolean(JSON.parse(readFileSync(path, "utf-8")).plugins?.[plugin]);
  } catch (e) {
    logSkipped("sync/skills-sync/providedByClaudePlugin", e);
    return false;
  }
}

/**
 * Requested skills that are in no agent's skill folder, nor the project's
 * `.claude/skills`, nor an installed Claude plugin (#2776). It reads the disk,
 * so a skill that did deploy is never named. Skills the person turned off do
 * not count. Null when no agent is detected, so nothing can be checked.
 */
export function findRequestedSkillsNotDeployed(
  state: AgentBrewState | undefined,
  requested: readonly string[],
): MissingSkill[] | null {
  const plan = planSkillsSync(state);
  if (!plan) return null;
  const off = offSkillKeys(state);
  const folders = [...plan.deployTargets.map((target) => target.skillsDir), join(process.cwd(), ".claude", "skills")];
  const present = new Set(folders.flatMap(skillNamesIn));
  const isDeployed = (name: string): boolean =>
    present.has(name) ||
    providedByClaudePlugin(name) ||
    (loadCatalog().skills.some((skill) => skill.name === name && skill.source === ORCA_SKILL_SOURCE) &&
      existsSync(orcaSkillPath(name)));
  return [...new Set(requested)]
    .filter((name) => !off.has(name.toLowerCase()) && !isDeployed(name))
    .map((name) => ({ name, reason: missingSkillReason(state, plan, name) }));
}

/** Carve-out: shared (every skill copy in the plan's deploy targets). */
function copiesInPlan(plan: SkillsPlan): SkillCopy[] {
  const copies: SkillCopy[] = [];
  const preservedSources = ownerPreservingCatalogPaths(loadState());
  for (const diff of plan.diffs) {
    for (const { name, sourcePath } of diff.symlinks) {
      if (preservedSources.has(resolve(sourcePath))) continue;
      const path = join(diff.skillsDir, name);
      if (isSkillCopy(path, plan.initialCopies.get(sourcePath) ?? sourcePath, plan.knownSourcePaths)) {
        copies.push({ label: diff.label, name, path, sourcePath });
      }
    }
  }
  return copies;
}

/** Carve-out: shared (every skill copy that stands where sync puts a managed
 *  symlink, in every deploy target). `status` reports them as skills drift;
 *  `sync` moves them to the backups folder and links the source (#366). */
export function findSkillCopies(onError?: (error: Error) => void): SkillCopy[] {
  const plan = planSkillsSync(loadState(), onError);
  return plan ? copiesInPlan(plan) : [];
}

/** Selected catalog provenance limits this policy to exact staging leaves.
 * Manifest-scoped receipts own deployed links; existing destinations stay owned by the person. */
function ownerPreservingCatalogPaths(state: AgentBrewState | undefined): Set<string> {
  const providers = new Map(
    loadCatalog()
      .skills.filter((skill) => skill.preserveExisting === true)
      .map((skill) => [skill.name, skill.source]),
  );
  return new Set(
    (state?.sources ?? []).flatMap((source) =>
      source.skillsInstalled
        .filter((name) => providers.get(name) === source.url || recordedSkillConversion(source, name))
        .map((name) => resolve(expandHome(INSTALLED_SKILLS_DIR), name)),
    ),
  );
}

/** Carve-out: shared (tells the user about every skill copy sync moved, or
 *  would move in a dry run. A warning, so compact `sync` output shows it too:
 *  it changes the skill text agents load). */
function logSkillCopies(plan: SkillsPlan, backups: CopyBackups, dryRun: boolean, log: Logger): void {
  if (dryRun) {
    for (const copy of copiesInPlan(plan)) {
      log.warn(
        `  ~ ${copy.label}: ${copy.name} is a copy; sync would move it to the backups folder and link the source`,
      );
    }
    return;
  }
  for (const copy of backups.replaced) {
    log.warn(`  ↻ ${copy.label}: ${copy.name} was a copy; moved it to ${copy.backupPath} and linked the source`);
  }
}

/** Keep skipped checkouts and protect existing destinations during partial scans. */
function preserveUnavailableSkillPaths(
  state: AgentBrewState | undefined,
  manifest: Manifest,
  dirs: ReadonlySet<string>,
  unavailable: (path: string) => boolean,
  partialTargets?: Iterable<string>,
): Set<string> {
  const skipped = (state?.sources ?? []).filter((source) => source.skippedCheckoutId);
  if (skipped.length === 0 && !partialTargets) return new Set();
  const names = new Set(skipped.flatMap((source) => source.skillsInstalled));
  const paths = new Set(
    Object.entries(manifest.localSkillLinks ?? {})
      .filter(([dest, source]) => unavailable(source) && (!partialTargets || !isMissingTarget(dest)))
      .map(([dest]) => dest),
  );
  for (const directory of dirs) protectUnavailableSkillEntries(paths, directory, unavailable, names);
  // Keep working destinations. Links into failed sources are protected above even if broken.
  for (const dest of partialTargets ?? []) if (existsSync(dest)) paths.add(dest);
  return paths;
}

function protectUnavailableSkillEntries(
  paths: Set<string>,
  directory: string,
  unavailable: (path: string) => boolean,
  names: ReadonlySet<string>,
): void {
  if (!existsSync(directory)) return;
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const linked = entry.isSymbolicLink() && unavailable(symlinkTargetPath(path, directory));
      const filtered = entry.isDirectory() && names.has(entry.name) && existsSync(join(path, ".agentbrew-filtered"));
      if (linked || filtered) paths.add(path);
    }
  } catch (error) {
    logSkipped("sync/skills-sync/protectUnavailableSkillEntries", error);
  }
}

/** Carve-out: shared (entry-point orchestrator; per-carve-out branching is
 *  data-driven via {@link buildDeployTargets}). */
export async function syncSkills(options?: SyncOptions, ctx?: Partial<Context>): Promise<SkillsSyncResult> {
  const { quiet, verbose, dryRun, log } = parseSyncConfig(options, ctx);
  if (!dryRun) await syncOrcaSkills(log, quiet);

  // ── Read and pure diff phases ───────────────────────────────────────────
  const _state = ctx?.state ? ctx.state.load() : loadState();
  const failedRoots = new Set<string>();
  const failures = new Set<string>();
  const plan = planSkillsSync(
    _state,
    (error, root) => {
      failedRoots.add(root);
      failures.add(error.message);
    },
    (path) => warnSourceGone(path, () => log.warn(`Skill source ${path} is gone. Skipping it.`)),
  );
  const partial = failures.size > 0;

  if (!plan) {
    if (!quiet) log.warn("No agents detected — skipping skills sync.");
    return {
      agentCount: 0,
      skillCount: 0,
      failed: 0,
      failedDestinations: [],
      bySource: {},
      vendorNeutral: false,
      skipped: {},
      replacedCopies: [],
    };
  }
  const { detectedAgents, allSkills, bySource, deployTargets, vendorNeutralEnabled, diffs, knownSourcePaths } = plan;
  const manifest = ctx?.manifest ?? loadManifest();
  const ownerPreservingDirs = new Set(
    deployTargets.filter((target) => target.preserveExisting).map((t) => t.skillsDir),
  );
  const previousLinkReceipts = JSON.stringify([manifest.localSkillLinks, manifest.localSkillConflicts]);
  const declaredRoots = (_state?.skillSourceDirs ?? [])
    .filter((dir) => dir.origin === LOCAL_SKILL_DIRECTORY_ORIGIN)
    .map((dir) => resolve(expandHome(dir.path)));
  const preservedCatalogPaths = ownerPreservingCatalogPaths(_state);
  const desiredLinks = new Map(
    diffs.flatMap((diff) =>
      diff.symlinks.map((link) => [join(diff.skillsDir, link.name), resolve(link.sourcePath)] as const),
    ),
  );
  const declaredLinks = new Set([
    ...[...desiredLinks]
      .filter(
        ([dest, source]) =>
          ownerPreservingDirs.has(dirname(dest)) ||
          preservedCatalogPaths.has(source) ||
          (manifest.localSkillLinks?.[dest] === source && isWithinPath(source, INSTALLED_SKILLS_DIR)) ||
          declaredRoots.some((root) => isWithinPath(source, root)),
      )
      .map(([dest]) => dest),
    ...dormantCatalogOwnerPaths(_state, desiredLinks, options?.requestedSkills),
  ]);
  const activeDirectories = new Set(diffs.map((diff) => diff.skillsDir));
  const unavailable = unavailableSkillSourcePaths(_state, [...failedRoots]);
  const preservePaths = preserveUnavailableSkillPaths(
    _state,
    manifest,
    activeDirectories,
    unavailable,
    partial ? desiredLinks.keys() : undefined,
  );
  const failedDestinations = seedRemoteCopies(plan, dryRun, log, preservePaths);
  const protectedPaths = reconcileLocalSkillLinks(manifest, desiredLinks, declaredLinks, {
    dryRun,
    prune: !partial && options?.prune !== false,
    activeDirectories,
    preservePaths,
    retireDanglingDeclaredLink: (dest) => retireDanglingDeclaredSkillLink(dest, declaredRoots, unavailable, dryRun),
  });

  // ── Apply phase ─────────────────────────────────────────────────────────
  if (!quiet) {
    log.log(log.bold("\nSkills sync\n"));
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backups: CopyBackups = { root: join(expandHome(BACKUPS_DIR), "skill-copies", stamp), replaced: [] };
  const targetResults = diffs.map((diff) => {
    const base = deployDiffTarget(diff, knownSourcePaths, backups, {
      verbose,
      dryRun,
      log,
      protectedPaths,
      failedDestinations,
      preserveExisting: partial || ownerPreservingDirs.has(diff.skillsDir),
      previewSources: dryRun ? plan.initialCopies : undefined,
      linkReceipts: manifest.localSkillLinks,
      onDeployed: (dest, source) => {
        manifest.localSkillLinks ??= {};
        manifest.localSkillLinks[dest] = resolve(source);
      },
    });
    return { ...base, incompatible: diff.skipped.length };
  });

  const skippedByTarget = Object.fromEntries(
    diffs.filter((diff) => diff.skipped.length).map((diff) => [diff.label, diff.skipped]),
  );

  sweepBrokenSymlinksPostSync({ partial, dryRun, quiet, verbose, log, protectedPaths, unavailable });
  if (
    !dryRun &&
    !ctx?.manifest &&
    previousLinkReceipts !== JSON.stringify([manifest.localSkillLinks, manifest.localSkillConflicts])
  ) {
    saveManifest(manifest);
  }

  await syncCodexTargets(deployTargets, options, _state, dryRun || partial, log);
  warnSkillClashes(plan.clashes, log, quiet, options?.warnOnSkillNameClashes === true);
  if (!quiet) {
    warnOffSkillNames(_state, knownSourcePaths, dryRun, log);
    warnOffSkillsStillPresent(_state, deployTargets, dryRun, log);
    logSkillCopies(plan, backups, dryRun, log);
    logSyncOutput({
      targetResults,
      diffs,
      bySource,
      verbose,
      dryRun,
      log,
    });
  }

  if (partial) throw new Error(`${[...failures].join(" ")} Kept deployed skill links.`);
  return {
    agentCount: detectedAgents.length,
    skillCount: allSkills.size,
    failed: failedDestinations.length,
    failedDestinations,
    bySource,
    vendorNeutral: vendorNeutralEnabled,
    skipped: skippedByTarget,
    replacedCopies: backups.replaced,
  };
}

/** Say what `skillsOff:` will not do (a name no source has) and, in a dry run,
 *  what it would do. */
function warnOffSkillNames(
  state: AgentBrewState | undefined,
  knownSourcePaths: ReadonlySet<string>,
  dryRun: boolean,
  log: Logger,
): void {
  const { matched, unmatched } = matchOffNames(
    state,
    [...knownSourcePaths].map((path) => basename(path)),
  );
  if (dryRun && matched.length > 0) log.warn(`  ~ skillsOff: would turn off ${matched.join(", ")}`);
  for (const name of unmatched) {
    log.warn(`  ! skillsOff: ${name} matches no skill in any source; check the spelling.`);
  }
}

/** An off skill can stay visible: sync removes only links it can tell are its own. */
function warnOffSkillsStillPresent(
  state: AgentBrewState | undefined,
  targets: DeployTarget[],
  dryRun: boolean,
  log: Logger,
): void {
  if (dryRun) return;
  for (const name of Object.keys(state?.skillsOff ?? {})) {
    const left = targets.map((target) => join(target.skillsDir, name)).filter((path) => existsSync(path));
    if (left.length > 0) {
      log.warn(
        `  ! skillsOff: ${name} is still at ${left.join(", ")}. Sync kept it; move it away if it should be off.`,
      );
    }
  }
}

function warnSkillClashes(clashes: NameClash[], log: Logger, quiet: boolean, warnWhenQuiet: boolean): void {
  warnNameClashes("skill", clashes, quiet && !warnWhenQuiet, quiet && warnWhenQuiet ? createLogger(false, true) : log);
}

/** Report one module error after all skill targets have been tried. */
export async function syncSkillsOrThrow(options?: SyncOptions, ctx?: Partial<Context>): Promise<void> {
  const { failed } = await syncSkills(options, ctx);
  if (failed > 0) throw new Error(`Skill deployment failed. Failed operations (${failed}).`);
}

async function syncOrcaSkills(log: Logger, quiet: boolean): Promise<void> {
  const results = await refreshOrcaSkills();
  const skippedScopes = results.filter(({ summary }) => !summary).map(({ scope }) => scope);
  if (skippedScopes.length) {
    log.warn(`Skipped Orca skill refresh (${skippedScopes.join(", ")}). Update Orca and rerun skills sync.`);
  }
  if (!quiet && results.some(({ summary }) => summary?.changedCount)) log.log("  Refreshed bundled Orca skills.");
  if (results.some(({ summary }) => summary?.leftAloneCount)) {
    log.warn(
      "Orca kept existing skill copies. Use the Orca CLI with `skills update --all --dry-run` to inspect them. Add `--local` for project copies.",
    );
  }
}

interface LogSyncOutputOpts {
  targetResults: Array<{ deployed: number; failed: number; skipped: number; label: string; incompatible?: number }>;
  diffs: SkillTargetDiff[];
  bySource: Record<string, number>;
  verbose: boolean;
  dryRun: boolean;
  log: Logger;
}

/** Carve-out: shared (verbose-aware sync output dispatcher; extracted to keep
 *  {@link syncSkills} under biome's cognitive-complexity limit). */
function logSyncOutput(opts: LogSyncOutputOpts): void {
  const { targetResults, diffs, bySource, verbose, dryRun, log } = opts;
  for (const result of targetResults) {
    const line = formatTargetLine(result, verbose, dryRun, log);
    if (line) log.log(line);
  }
  if (verbose) {
    for (const diff of diffs) {
      for (const entry of diff.skipped) {
        log.log(`  ${log.yellow("~")} ${diff.label}: skipping ${entry.name} (${entry.reason})`);
      }
    }
  }
  const deployedLinks = targetResults.reduce((count, target) => count + target.deployed, 0);
  logSyncSummary(bySource, deployedLinks, targetResults.length, dryRun, log);
}

/** Carve-out: shared (post-sync global broken-symlink sweep — issue 3/4 of
 *  `sync-idempotent-and-complete`: covers former-carve-out skill dirs too,
 *  so `sync` converges to zero drift in one pass without `status --fix`). */
function sweepBrokenSymlinksPostSync(options: {
  partial: boolean;
  dryRun: boolean;
  quiet: boolean;
  verbose: boolean;
  log: Logger;
  protectedPaths: ReadonlySet<string>;
  unavailable: (path: string) => boolean;
}): void {
  if (options.partial || options.dryRun) return;
  const kept = new Set<string>();
  const globallyRemoved = cleanBrokenSymlinksGlobally(options.protectedPaths, options.unavailable, kept);
  if (kept.size > 0 && !options.quiet) {
    options.log.warn(`Kept broken skill link(s) that agentbrew did not make: ${[...kept].join(", ")}`);
  }
  if (globallyRemoved > 0 && options.verbose) {
    options.log.log(options.log.dim(`  ✓ cleaned ${globallyRemoved} broken symlink(s) from non-synced agent dirs`));
  }
}

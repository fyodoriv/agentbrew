import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { registerSkillSourceDir } from "../add-source.js";
import { getStateSources, installSkillToProject } from "../agentfile.js";
import { cliError, cliNotFound } from "../core/cli-error.js";
import { redactUrlCredentials } from "../core/redact-url.js";
import { detectSourceType } from "../git-source-url.js";
import { lockSource, readLock } from "../lock.js";
import { INSTALLED_SKILLS_DIR, INSTALLED_SKILLS_LABEL } from "../paths.js";
import { copySkillDirectory, projectSkillRelativePath, replaceCachedSkill } from "../skills/copy-skill-directory.js";
import { sameSkillTree } from "../skills/same-skill-tree.js";
import { recordSourceSha } from "../skills/skill-versions.js";
import { loadState, saveState } from "../state.js";
import { linkedSkillNames } from "../sync/skills-sync.js";
import type { AgentBrewState, AgentConfig, Source } from "../types.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { expandHome } from "../utils.js";
import {
  classifyGitError,
  findSkillDirInCache,
  getSourceCachePath,
  isSourceFailed,
  scanDirectoryForSkills,
} from "./index-source.js";
import type { InstallSummary } from "./install.js";
import { installOrcaSkill, ORCA_SKILL_SOURCE, orcaSkillPath } from "./orca-skills.js";
import type { CatalogSkill } from "./types.js";

/** Destination directory where catalog-installed skills are staged for sync. */
const installedSkillsPath = expandHome(INSTALLED_SKILLS_DIR);

/** Ensures the installed-skills directory is registered as a skillSourceDir in state. */
export function ensureInstalledSkillsRegistered(state: AgentBrewState): boolean {
  const dirs = state.skillSourceDirs ?? [];
  const normalizedTarget = installedSkillsPath.replace(/\/+$/, "");
  const alreadyRegistered = dirs.some((d) => expandHome(d.path).replace(/\/+$/, "") === normalizedTarget);
  if (!alreadyRegistered) {
    if (!state.skillSourceDirs) state.skillSourceDirs = [];
    state.skillSourceDirs.push({ label: INSTALLED_SKILLS_LABEL, path: INSTALLED_SKILLS_DIR });
    return true;
  }
  return false;
}

/**
 * Copies a single skill from a source repo into the installed-skills staging dir.
 * Returns the destination path on success, or undefined on failure.
 * Resolves flat layouts and nested plugin trees via findSkillDirInCache().
 */
export function copySkillFromCache(cachePath: string, skillName: string): string | undefined {
  const skillDir = findSkillDirInCache(cachePath, skillName);
  if (!skillDir) return undefined;

  const destination = join(installedSkillsPath, skillName);

  replaceCachedSkill(skillDir, destination);
  return destination;
}

/**
 * True when the installed copy of a skill already matches its source cache,
 * so a refresh can skip the staged copy.
 */
export function isInstalledSkillCurrent(cachePath: string, skillName: string): boolean {
  const skillDir = findSkillDirInCache(cachePath, skillName);
  if (!skillDir) return false;
  return sameSkillTree(skillDir, join(installedSkillsPath, skillName));
}

/** Installs a skill from a registered source. */
export async function installFromSource(
  source: Source,
  skillName: string,
  installSummary: InstallSummary,
): Promise<void> {
  // Already installed — collect for batch summary (skip the "Installing skill"
  // banner so steady-state syncs stay quiet; the summary line fires at the end).
  if (source.skillsInstalled.includes(skillName)) {
    const destination = join(installedSkillsPath, skillName);
    if (existsSync(destination)) {
      installSummary.alreadyInstalled.push(skillName);
      return;
    }
  }

  // Source already failed in this session — skip silently, count for summary
  if (isSourceFailed(source.url)) {
    const count = installSummary.failedSourceSkips.get(source.url) ?? 0;
    installSummary.failedSourceSkips.set(source.url, count + 1);
    return;
  }

  console.log(chalk.bold(`\nInstalling skill: ${skillName} from ${redactUrlCredentials(source.url)}\n`));

  // getSourceCachePath logs "Fetching ..." only when an actual network call is made;
  // subsequent skills in the same session hit the in-process cache and stay quiet.
  const cachePath = getSourceCachePath(source);
  if (!cachePath) {
    cliError(`Failed to fetch source '${redactUrlCredentials(source.url)}'.`, classifyGitError("", source.url));
    return;
  }

  readLock(); // A damaged lock file stops the install before the copy.
  const destination = copySkillFromCache(cachePath, skillName);
  if (!destination) {
    if (trySourceFallback(cachePath, source.url, skillName)) return;
    cliNotFound(
      skillName,
      `in ${redactUrlCredentials(source.url)}`,
      "Run `agentbrew sync --pull` to refresh the source index.",
    );
    return;
  }

  // Update state only after the copy succeeded
  const state = loadState();
  if (state) {
    const tracked = getStateSources(state).find((s) => s.url === source.url);
    if (tracked && !tracked.skillsInstalled.includes(skillName)) {
      tracked.skillsInstalled.push(skillName);
      recordSourceSha(tracked);
    }
    ensureInstalledSkillsRegistered(state);
    saveState(state);
  }

  const lockEntry = lockSource(source, [skillName]);
  if (lockEntry) {
    console.log(chalk.dim(`  Locked ${redactUrlCredentials(source.url)} @${lockEntry.sha.slice(0, 8)}`));
  }

  console.log(`\n${ICON_SUCCESS} Skill '${skillName}' installed from ${redactUrlCredentials(source.url)}.`);
}

/** A new local entry also selects what is linked, or the sync unlinks it. */
function firstSelection(source: Source, name: string, agents: AgentConfig[]): string[] {
  const linked = source.type === "local" ? linkedSkillNames(expandHome(source.url), agents) : [];
  return [...new Set([name, ...linked])];
}

/** Register a copied catalog skill and report persistence failure for protected copies. */
function registerInstalledSkill(source: Source, skill: CatalogSkill): Source {
  const current = loadState();
  const registrationError = `Could not register catalog skill '${skill.name}'. Retry the install after fixing agentbrew state.`;
  if (!current) {
    if (skill.preserveExisting) throw new Error(registrationError);
    return source;
  }

  const state = skill.preserveExisting
    ? {
        ...current,
        skillSourceDirs: [...(current.skillSourceDirs ?? [])],
        sources: current.sources?.map((entry) => ({ ...entry, skillsInstalled: [...entry.skillsInstalled] })),
      }
    : current;
  ensureInstalledSkillsRegistered(state);
  const tracked = getStateSources(state).find((entry) => entry.url === skill.source);
  if (tracked) {
    if (!tracked.skillsInstalled.includes(skill.name)) {
      tracked.skillsInstalled.push(skill.name);
    }
    recordSourceSha(tracked);
  } else {
    source.skillsInstalled = firstSelection(source, skill.name, state.agents ?? []);
    recordSourceSha(source);
    if (!state.sources) state.sources = [];
    state.sources.push(source);
  }
  const persisted = saveState(state);
  if (skill.preserveExisting && persisted === false) throw new Error(registrationError);
  return tracked ?? source;
}

/** Resolves the source object and cache path for a catalog skill. Returns undefined if resolution fails. */
function resolveSkillSource(
  skill: CatalogSkill,
  installSummary: InstallSummary,
): { source: Source; cachePath: string } | undefined {
  const state = loadState();
  const existingSource = (state?.sources ?? []).find((s) => s.url === skill.source);

  const source: Source = existingSource ?? {
    url: skill.source,
    type: detectSourceType(skill.source),
    skillsInstalled: [],
    availableItems: [],
    addedAt: new Date().toISOString(),
    origin: "user",
  };

  if (isSourceFailed(source.url)) {
    const count = installSummary.failedSourceSkips.get(source.url) ?? 0;
    installSummary.failedSourceSkips.set(source.url, count + 1);
    return undefined;
  }

  // getSourceCachePath logs "Fetching ..." only when an actual network call is made;
  // subsequent skills in the same session hit the in-process cache and stay quiet.
  const cachePath = getSourceCachePath(source);
  if (!cachePath) {
    cliError(`Failed to fetch '${skill.source}'.`, classifyGitError("", source.url));
    return undefined;
  }

  return { source, cachePath };
}

/**
 * In-process set of source URLs for which the full "Registered source" banner
 * has been printed in this session. Subsequent calls for the same source (e.g.
 * installing multiple skills from one source repo) emit a short per-skill line
 * instead of repeating the banner.
 */
const sourceFallbackAnnounced = new Set<string>();

/** Reset the source-fallback announcement cache (exported for tests). */
export function resetSourceFallbackAnnounced(): void {
  sourceFallbackAnnounced.clear();
}

/**
 * Source-fallback: when a specific skill isn't found in cache, check if the source
 * contains skills and register the entire source as a skill source directory.
 * Handles sources that are skill registries (many skills in one repo).
 * Returns true if the fallback succeeded and the caller should return.
 *
 * Messaging contract:
 * - First skill per source URL in a session prints a full "Registered source"
 *   banner with the source URL and available-skill count.
 * - Subsequent skills from the same source print a short "also selected: <name>"
 *   line so the user can still see each skill getting installed without the
 *   banner repeating N times.
 * - When `loadState()` returns undefined (agentbrew not initialized / state
 *   file missing / parse error) registration is a no-op. Emit a single warning
 *   and return true — the caller already tried to install and we don't want
 *   the misleading "not found" error to follow a stale scan hit. The user's
 *   action is `agentbrew init`, not `agentbrew sync --pull`.
 */
function trySourceFallback(cachePath: string, sourceUrl: string, skillName: string): boolean {
  const sourceSkills = scanDirectoryForSkills(cachePath);
  if (sourceSkills.length === 0) return false;

  const state = loadState();
  if (!state) {
    console.error(
      chalk.yellow(
        `  ⚠ ${sourceUrl} contains ${sourceSkills.length} skill(s) but agentbrew state is unavailable — nothing was registered.`,
      ),
    );
    console.log(chalk.dim("  Run `agentbrew init` to initialize state, then retry."));
    return true;
  }

  const sourceItems = sourceSkills.map((s) => ({ ...s, type: "skill" as const }));
  registerSkillSourceDir(state, sourceUrl, sourceItems);
  const tracked = getStateSources(state).find((s) => s.url === sourceUrl);
  if (tracked) {
    tracked.availableItems = sourceItems;
    tracked.indexedAt = new Date().toISOString();
    if (!tracked.skillsInstalled.includes(skillName)) {
      tracked.skillsInstalled.push(skillName);
    }
  }
  ensureInstalledSkillsRegistered(state);
  saveState(state);

  if (sourceFallbackAnnounced.has(sourceUrl)) {
    console.log(`  ${ICON_SUCCESS} also selected: ${skillName}`);
  } else {
    sourceFallbackAnnounced.add(sourceUrl);
    console.log(
      `\n${ICON_SUCCESS} Registered source ${sourceUrl} (${sourceSkills.length} skills available; selected: ${skillName})`,
    );
    console.log(chalk.dim("  Run `agentbrew sync` to deploy skills to all agents."));
  }
  return true;
}

/** Check if a catalog skill is already installed globally.
 *  Built-in skills (source === "built-in") are deployed via skill-plugins
 *  at build time, so they are always "installed" from the installer's
 *  perspective — no fetch, no state record needed. */
export function isAlreadyInstalled(skill: CatalogSkill): boolean {
  if (skill.source === "built-in") return true;
  if (skill.source === ORCA_SKILL_SOURCE) return existsSync(orcaSkillPath(skill.name));
  const state = loadState();
  const existingSource = (state?.sources ?? []).find((s) => s.url === skill.source);
  return Boolean(
    existingSource?.skillsInstalled.includes(skill.name) && existsSync(join(installedSkillsPath, skill.name)),
  );
}

async function installBundledSkill(name: string, localDir?: string): Promise<void> {
  try {
    const result = await installOrcaSkill(name, localDir);
    if (result.changedCount) console.log(`  ${ICON_SUCCESS} Applied Orca's bundled '${name}' skill.`);
    if (result.leftAloneCount)
      console.warn(
        `  Orca kept existing copies of '${name}'. Use the Orca CLI with \`skills install --skill ${name}${localDir ? " --local" : ""} --dry-run\` to inspect them.`,
      );
  } catch {
    cliError(
      `Orca failed to install its bundled '${name}' skill.`,
      `Run \`skills list\` with the installed Orca CLI, then retry.`,
    );
  }
}

/** Route catalog skills to the installer that owns their files. */
export async function installSkill(
  skill: CatalogSkill,
  installSummary: InstallSummary,
  localDir?: string,
): Promise<void> {
  if (skill.source === "built-in") {
    installSummary.alreadyInstalled.push(skill.name);
    return;
  }
  if (skill.source === ORCA_SKILL_SOURCE) {
    await installBundledSkill(skill.name, localDir);
    return;
  }

  await installCachedSkill(skill, installSummary, localDir);
}

/** Fetch from the source, copy to staging, and update state. */
async function installCachedSkill(
  skill: CatalogSkill,
  installSummary: InstallSummary,
  localDir?: string,
): Promise<void> {
  // Already installed globally — skip unless installing locally. No "Installing"
  // banner so steady-state syncs stay quiet; the summary line fires at the end.
  if (!localDir && isAlreadyInstalled(skill)) {
    installSummary.alreadyInstalled.push(skill.name);
    return;
  }

  const destination = localDir
    ? join(localDir, projectSkillRelativePath(skill.name))
    : join(installedSkillsPath, skill.name);
  const keptMessage = `  Kept existing skill '${skill.name}' at ${destination}.`;
  if (skill.preserveExisting && lstatSync(destination, { throwIfNoEntry: false })) {
    console.log(keptMessage);
    return;
  }

  console.log(chalk.bold(`\nInstalling skill: ${skill.name}${localDir ? " (local)" : ""}\n`));

  const resolved = resolveSkillSource(skill, installSummary);
  if (!resolved) return;

  const skillDir = findSkillDirInCache(resolved.cachePath, skill.name);
  if (!skillDir) {
    if (!localDir && trySourceFallback(resolved.cachePath, skill.source, skill.name)) return;
    cliNotFound(skill.name, `in ${skill.source}`, "Run `agentbrew sync --pull` to refresh the source index.");
    return;
  }

  if (localDir) {
    installSkillToProject(localDir, skill.name, skillDir, skill.preserveExisting);
    return;
  }

  readLock(); // A damaged lock file stops the install before the copy.
  let installedSource = resolved.source;
  const copied = copySkillDirectory(skillDir, destination, skill.preserveExisting, () => {
    installedSource = registerInstalledSkill(resolved.source, skill);
  });
  if (!copied) {
    console.log(keptMessage);
    return;
  }

  const lockEntry = lockSource(installedSource, [skill.name]);
  if (lockEntry) {
    console.log(chalk.dim(`  Locked ${skill.source} @${lockEntry.sha.slice(0, 8)}`));
  }

  console.log(`\n${ICON_SUCCESS} Skill '${skill.name}' installed.`);
}

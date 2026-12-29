import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import chalk from "chalk";
import yaml from "js-yaml";
import { sync as writeFileSync } from "write-file-atomic";
import { SOURCE_LEASE_RECOVERY_URL } from "./catalog/source-checkout-lease.js";
import { withConfigLock } from "./core/codex-config-lock.js";
import { logSkipped } from "./core/logger.js";
import { redactUrlCredentials } from "./core/redact-url.js";
import { readYamlFile, UnreadableFileError } from "./core/unreadable-file.js";
import { pluginDrift } from "./plugins/store.js";
import { getGitHeadSha } from "./skills/skill-versions.js";
import type { Source } from "./types.js";
import { ICON_ERROR, ICON_SUCCESS } from "./ui/output.js";

const LOCK_DIR = join(homedir(), ".config", "agentbrew");
const LOCK_FILE = join(LOCK_DIR, "agentbrew.lock");

export interface LockEntry {
  source: string;
  type: Source["type"];
  sha: string;
  skills: string[];
  lockedAt: string;
}

/** A v2 plugin pin (issue #208): exact commit and tree, plus what it emitted. */
export interface PluginLockEntry {
  name: string;
  version: string;
  source: string;
  ref: string;
  commit: string;
  tree: string;
  capabilitiesHash: string;
  /** SSH public key that signed the tag (`<type> <base64>`). */
  signer: string;
  /** The entry before the last change; `plugin rollback` re-pins it. */
  previous?: PluginLockEntry;
  /** Files and config keys the plugin emitted; `plugin remove` deletes them. */
  artifacts: string[];
  lockedAt: string;
}

export interface LockFile {
  locked: LockEntry[];
  plugins?: PluginLockEntry[];
}

/**
 * The lock, or an empty one when the file is absent. A file that is there but
 * does not parse stops the caller: read as empty, the next write would drop
 * every pin in it.
 */
export function readLock(): LockFile {
  if (!existsSync(LOCK_FILE)) return { locked: [] };
  const parsed = readYamlFile(LOCK_FILE) as LockFile | null | undefined;
  if (parsed === null || parsed === undefined) return { locked: [] };
  if (!Array.isArray(parsed.locked) || !Array.isArray(parsed.plugins ?? [])) {
    throw new UnreadableFileError(LOCK_FILE, { reason: "it has no `locked:` list, or `plugins:` is not a list" });
  }
  return parsed;
}

/** Keep an absent or unreadable lock distinct from a recorded empty lock. */
export function readStoredLock(): LockFile | undefined {
  if (!existsSync(LOCK_FILE)) return undefined;

  try {
    const content = readFileSync(LOCK_FILE, "utf-8");
    const parsed = yaml.load(content) as LockFile | undefined;
    return parsed?.locked ? parsed : undefined;
  } catch (e) {
    logSkipped("lock/load", e);
    return undefined;
  }
}

export function hasRecordedEmptyPluginInventory(lock: LockFile | undefined): boolean {
  if (!Array.isArray(lock?.locked)) return false;
  const plugins = lock.plugins;
  if (plugins !== undefined && (!Array.isArray(plugins) || plugins.length !== 0)) return false;
  return lock.locked.every(
    (entry) =>
      typeof entry?.source === "string" &&
      typeof entry.sha === "string" &&
      (entry.type === "github" || entry.type === "local" || entry.type === "url") &&
      Array.isArray(entry.skills) &&
      entry.skills.every((skill) => typeof skill === "string") &&
      typeof entry.lockedAt === "string",
  );
}

export function writeLock(lock: LockFile): void {
  mkdirSync(dirname(LOCK_FILE), { recursive: true });
  const header =
    "# agentbrew.lock — auto-generated, records exact commit SHAs for the sources you have installed.\n# `agentbrew sync` refuses to deploy when a source drifts from its SHA. `agentbrew sync --pull` re-locks sources; `agentbrew plugin update` re-pins a plugin.\n# Use `agentbrew lock --verify` to check drift between the recorded SHA and what's on disk.\n\n";
  const content = yaml.dump(lock, {
    lineWidth: 120,
    noRefs: true,
    sortKeys: false,
  });
  writeFileSync(LOCK_FILE, header + content, "utf-8");
}

/**
 * Run one read and write of the lock file while no other command can do the
 * same, so neither drops the other's change. Not re-entrant: never nest it.
 * Where no kernel lock can be taken, it runs as before; a busy lock stops.
 */
export function withLockFile<T>(update: () => T): T {
  let entered = false;
  try {
    return withConfigLock(
      LOCK_FILE,
      () => {
        entered = true;
        return update();
      },
      "agentbrew.lock",
      5000,
    );
  } catch (e) {
    if (entered || (e as Error).cause === "busy") throw e;
    logSkipped("lock/file-lock", e);
    return update();
  }
}

/** Lock a source at a specific SHA after install. */
export function lockSource(source: Source, skillNames?: string[]): LockEntry | undefined {
  const sha = source.commitSha ?? getGitHeadSha(source);
  if (!sha) return undefined;
  return withLockFile(() => pinSource(source, sha, skillNames));
}

function pinSource(source: Source, sha: string, skillNames?: string[]): LockEntry {
  const lock = readLock();
  const existing = lock.locked.find((entry) => entry.source === source.url);

  if (existing) {
    existing.sha = sha;
    existing.lockedAt = new Date().toISOString();
    if (skillNames) {
      for (const name of skillNames) {
        if (!existing.skills.includes(name)) {
          existing.skills.push(name);
        }
      }
    }
    writeLock(lock);
    return existing;
  }

  const entry: LockEntry = {
    source: source.url,
    type: source.type,
    sha,
    skills: skillNames ?? source.skillsInstalled ?? [],
    lockedAt: new Date().toISOString(),
  };
  lock.locked.push(entry);
  writeLock(lock);
  return entry;
}

/**
 * Update the lock to latest SHA for a source (or all sources). `knownShas`
 * holds SHAs this run already looked up (by source URL); those sources skip
 * a second `git ls-remote`.
 */
export function updateLock(
  sources: Source[],
  sourceUrl?: string,
  knownShas?: ReadonlyMap<string, string>,
): UpdateLockResult[] {
  // Look the SHAs up before the file lock: `git ls-remote` can take long.
  const shas = knownShas ?? headShas(readLock(), sources, sourceUrl);
  return withLockFile(() => repinSources(sources, sourceUrl, shas));
}

/** The current SHA of each locked source that this update looks at, by URL. */
function headShas(lock: LockFile, sources: Source[], sourceUrl?: string): Map<string, string | undefined> {
  const locked = new Set(lock.locked.map((entry) => entry.source));
  const targets = sources.filter((s) => locked.has(s.url) && (!sourceUrl || s.url === sourceUrl));
  return new Map(targets.map((s) => [s.url, getGitHeadSha(s)]));
}

function repinSources(
  sources: Source[],
  sourceUrl: string | undefined,
  shas: ReadonlyMap<string, string | undefined>,
): UpdateLockResult[] {
  const lock = readLock();
  const results: UpdateLockResult[] = [];

  const targetEntries = sourceUrl ? lock.locked.filter((entry) => entry.source === sourceUrl) : lock.locked;

  for (const entry of targetEntries) {
    const source = sources.find((s) => s.url === entry.source);
    if (!source) {
      // A full update sees every installed source, so a missing one was removed.
      results.push({ source: entry.source, status: sourceUrl ? "not-found" : "pruned" });
      continue;
    }

    const newSha = shas.get(source.url);
    if (!newSha) {
      results.push({ source: entry.source, status: "error" });
      continue;
    }

    const oldSha = entry.sha;
    if (oldSha === newSha) {
      results.push({ source: entry.source, status: "up-to-date", sha: newSha });
      continue;
    }

    entry.sha = newSha;
    entry.lockedAt = new Date().toISOString();
    results.push({ source: entry.source, status: "updated", oldSha, sha: newSha });
  }

  const pruned = new Set(results.filter((r) => r.status === "pruned").map((r) => r.source));
  lock.locked = lock.locked.filter((entry) => !pruned.has(entry.source));
  writeLock(lock);
  return results;
}

export interface UpdateLockResult {
  source: string;
  status: "updated" | "up-to-date" | "not-found" | "pruned" | "error";
  oldSha?: string;
  sha?: string;
}

export interface VerifyResult {
  source: string;
  lockedSha: string;
  currentSha?: string;
  match: boolean;
  skills: string[];
}

/** Verify that all locked sources match their locked SHAs. */
export function verifyLock(sources: Source[]): VerifyResult[] {
  const lock = readLock();
  const results: VerifyResult[] = [];

  for (const entry of lock.locked) {
    const source = sources.find((s) => s.url === entry.source);
    if (!source) {
      results.push({
        source: entry.source,
        lockedSha: entry.sha,
        match: false,
        skills: entry.skills,
      });
      continue;
    }

    const currentSha = source.commitSha;
    results.push({
      source: entry.source,
      lockedSha: entry.sha,
      currentSha,
      match: currentSha === entry.sha,
      skills: entry.skills,
    });
  }

  return results;
}

export interface LockViolation {
  source: string;
  lockedSha: string;
  currentSha: string;
}

/**
 * Locked items that no longer match their pin.
 *
 * A source drifts when its recorded commit differs from the lock. A source
 * with no recorded commit is untracked, not drifted. A plugin drifts when its
 * checkout differs from its lock entry (see `pluginDrift`).
 */
export function findLockViolations(sources: Source[]): LockViolation[] {
  const violations: LockViolation[] = verifyLock(sources)
    .filter((r) => r.currentSha !== undefined && !r.match)
    .map((r) => ({ source: r.source, lockedSha: r.lockedSha, currentSha: r.currentSha as string }));

  for (const plugin of readLock().plugins ?? []) {
    const drift = pluginDrift(plugin);
    if (drift) violations.push({ source: `plugin ${plugin.name}`, lockedSha: plugin.commit, currentSha: drift });
  }
  return violations;
}

/**
 * Fail closed when anything locked drifted: print each violation, set exit
 * code 1, and return true so the caller stops before it deploys.
 */
export function refuseLockDrift(sources: Source[]): boolean {
  const violations = findLockViolations(sources);
  if (violations.length === 0) return false;
  console.error(chalk.red("\n✗ Sync stopped: these items no longer match agentbrew.lock"));
  for (const v of violations) {
    const current =
      v.source.startsWith("plugin ") && !/^[a-f0-9]{40,64}$/.test(v.currentSha)
        ? v.currentSha
        : v.currentSha.slice(0, 8);
    console.error(
      `  ${ICON_ERROR} ${redactUrlCredentials(v.source)} — locked ${v.lockedSha.slice(0, 8)}, now ${current}`,
    );
  }
  for (const source of sources) {
    if (!source.skippedCheckoutId || !violations.some((v) => v.source === source.url)) continue;
    console.error(
      `  ${redactUrlCredentials(source.url)}: \`sync --pull\` cannot re-lock it until checkout ${source.skippedCheckoutId} is released: ${SOURCE_LEASE_RECOVERY_URL}`,
    );
  }
  console.error(
    chalk.dim(
      "  Run `agentbrew sync --pull` to re-lock sources, or `agentbrew plugin update` / `plugin rollback` to re-pin a plugin.\n",
    ),
  );
  process.exitCode = violations.some((v) => v.currentSha === "capability not declared") ? 3 : 1;
  return true;
}

/** Display lock file status. */
export function showLock(): void {
  const lock = readLock();

  if (lock.locked.length === 0) {
    console.log(chalk.dim("\nNo sources locked. Install skills to start tracking."));
    console.log(chalk.dim("  Run: agentbrew install <skill>\n"));
    return;
  }

  console.log(chalk.bold(`\nLock file (${lock.locked.length} source(s))\n`));

  for (const entry of lock.locked) {
    const shaShort = entry.sha.slice(0, 8);
    const skills = entry.skills.length > 0 ? chalk.dim(` (${entry.skills.join(", ")})`) : "";
    console.log(`  ${chalk.cyan(entry.source)} ${chalk.dim(`@${shaShort}`)}${skills}`);
    console.log(chalk.dim(`    locked: ${entry.lockedAt}`));
  }
  console.log();
}

/** Display lock verification results. */
export function showVerify(sources: Source[]): void {
  const results = verifyLock(sources);

  if (results.length === 0) {
    console.log(chalk.dim("\nNothing to verify — lock file is empty.\n"));
    return;
  }

  console.log(chalk.bold(`\nVerifying ${results.length} locked source(s)...\n`));

  let allMatch = true;
  for (const result of results) {
    if (result.match) {
      console.log(`  ${ICON_SUCCESS} ${result.source} — ${chalk.dim(`@${result.lockedSha.slice(0, 8)}`)}`);
    } else if (!result.currentSha) {
      allMatch = false;
      console.log(`  ${chalk.yellow("?")} ${result.source} — ${chalk.yellow("no version tracked")}`);
    } else {
      allMatch = false;
      console.error(`  ${ICON_ERROR} ${result.source} — ${chalk.red("SHA mismatch")}`);
      console.log(chalk.dim(`    locked: ${result.lockedSha.slice(0, 8)}  current: ${result.currentSha.slice(0, 8)}`));
    }
  }

  if (allMatch) {
    console.log(chalk.green("\n✓ All sources match their locked versions.\n"));
  } else {
    console.log(chalk.yellow("\n⚠ Some sources don't match. Run `agentbrew sync --pull` to re-lock.\n"));
  }
}

/**
 * Hook script deployment.
 *
 * Copies hook scripts from `agentbrew/hooks/checks/` and
 * from the optional per-machine overlay to a single deploy directory
 * (`~/.claude/codeassist/hooks-scripts/`). The deployed scripts are
 * what Claude Code actually exec's when a hook fires — the manifest
 * just points at the deploy paths.
 *
 * **Why a deploy step instead of running scripts in-place?**: Claude
 * Code's settings.json["hooks"] entries are absolute paths. If we pointed
 * directly at `~/apps/tooling/agentbrew/hooks/checks/code-no-timestamps.sh`,
 * the path would break the moment the repo moves OR someone else clones
 * the repo to a different location. Centralizing at
 * `~/.claude/codeassist/hooks-scripts/` (an agentbrew-controlled, machine-
 * stable path) decouples Claude's config from the repo layout.
 *
 * The `lib/` helpers ship alongside the scripts at the same deploy root
 * (`~/.claude/codeassist/hooks-scripts/lib/`) so scripts can source them
 * via a stable relative path.
 *
 * Also: deploying via copy gives us a chance to verify each script is
 * executable + syntactically valid (`bash -n`) before Claude Code tries
 * to fire it. Caught-at-deploy is cheaper than caught-at-fire.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../core/logger.js";
import { type ManifestHookEntry, resolveOverlayScriptSource, resolveScriptSource } from "./manifest.js";

/** Single deploy target for all hook scripts. The path is chosen to be
 *  compatible with the existing `claude-code-audit-logger.sh` that
 *  lives at the same location — agentbrew's hooks are siblings of the
 *  hand-installed audit logger. */
export function defaultDeployDir(): string {
  return join(homedir(), ".claude", "codeassist", "hooks-scripts");
}

export interface DeployOptions {
  /** Repo root for resolving canonical script sources. */
  repoRoot: string;
  /** Override deploy target (tests use a temp dir). */
  deployDir?: string;
  /** Hook entries to deploy (already resolved from manifest). */
  entries: ManifestHookEntry[];
  /** Optional logger for progress + warnings. */
  log?: Logger;
  /** Skip syntax-check (bash -n). Useful in tests with mock scripts. */
  skipSyntaxCheck?: boolean;
  /** Text of every agent hook config (for example `~/.claude/settings.json`)
   *  plus state hook commands. A deploy-dir script named in none of them, and
   *  not deployed by agentbrew, is an orphan. Without this list no orphan is
   *  reported, because a reference cannot be ruled out. */
  referenceTexts?: string[];
  /** Delete the orphans instead of only reporting them (`agentbrew sync`
   *  prunes by default; `--no-prune` and the 30-minute auto-sync only report). */
  removeOrphans?: boolean;
}

export interface DeployResult {
  /** Number of scripts deployed (copied or refreshed). */
  deployed: number;
  /** Number of scripts skipped due to source not existing. */
  skipped: number;
  /** Errors per script ID. */
  errors: Array<{ id: string; error: string }>;
  /** IDs whose stale deployed script was removed. */
  pruned: string[];
  /** `*.sh` files in the deploy dir that agentbrew does not track and no
   *  agent config references (see {@link DeployOptions.referenceTexts}). */
  orphans: string[];
  /** True when the orphans were deleted. */
  orphansRemoved: boolean;
}

/** The hook dispatcher (`hooks/dispatch.sh`), deployed beside the check scripts. See src/hooks/dispatch.ts. */
export const DISPATCHER_SCRIPT = "dispatch.sh";

/** Deploy-dir file that lists the hook IDs agentbrew deployed. Pruning
 *  only removes IDs from this list, so hand-installed scripts stay. */
const DEPLOYED_IDS_FILE = ".agentbrew-deployed-hooks.json";

/** IDs of the retired LLM verifier tier. They were deployed before
 *  {@link DEPLOYED_IDS_FILE} existed, so pruning lists them explicitly.
 *  Delete this list once no machine still has these copies. */
const RETIRED_VERIFIER_IDS = [
  "pr-body-diff-consistency",
  "codify-repeated-work",
  "ask-action-not-treasure-map",
  "rule-skill-location",
  "browser-errors-before-done",
  "fix-errors-never-silence",
  "comment-proportionality-verifier",
  "pr-body-explains-why",
  "stability-task-priority",
];

export function readRegularHookFile(path: string): Buffer | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } finally {
    closeSync(fd);
  }
}

export function readDeployedHookIds(deployDir: string): string[] {
  try {
    const content = readRegularHookFile(join(deployDir, DEPLOYED_IDS_FILE));
    if (!content) return [];
    const parsed: unknown = JSON.parse(content.toString("utf8"));
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** Remove deployed scripts that agentbrew owns and no entry references,
 *  then record the current IDs for the next run. */
function pruneStaleScripts(deployDir: string, entries: ManifestHookEntry[]): string[] {
  const current = new Set(entries.map((entry) => entry.id));
  const owned = new Set([...readDeployedHookIds(deployDir), ...RETIRED_VERIFIER_IDS]);
  const pruned: string[] = [];
  for (const id of owned) {
    if (current.has(id)) continue;
    const target = join(deployDir, `${id}.sh`);
    if (!existsSync(target)) continue;
    rmSync(target, { force: true });
    pruned.push(id);
  }
  writeFileSync(join(deployDir, DEPLOYED_IDS_FILE), `${JSON.stringify([...current].sort(), null, 2)}\n`);
  return pruned;
}

/** Find untracked, unreferenced scripts. They predate deploy tracking (for
 *  example from an old overlay), so {@link pruneStaleScripts} never sees them. */
function findOrphanScripts(deployDir: string, entries: ManifestHookEntry[], referenceTexts: string[]): string[] {
  const current = new Set(entries.map((entry) => `${entry.id}.sh`));
  return readdirSync(deployDir)
    .filter((name) => name.endsWith(".sh") && name !== DISPATCHER_SCRIPT && !current.has(name))
    .filter((name) => !referenceTexts.some((text) => text.includes(name)))
    .sort();
}

/** Fill `result.orphans`, and delete them when `removeOrphans` is set. */
function sweepOrphanScripts(deployDir: string, opts: DeployOptions, result: DeployResult): void {
  if (!opts.referenceTexts || opts.referenceTexts.length === 0) return;
  result.orphans = findOrphanScripts(deployDir, opts.entries, opts.referenceTexts);
  if (!opts.removeOrphans || result.orphans.length === 0) return;
  for (const name of result.orphans) rmSync(join(deployDir, name), { force: true });
  result.orphansRemoved = true;
}

/**
 * Deploy all hook scripts referenced by the resolved manifest. Idempotent:
 * re-running is a no-op if every source matches its deployed copy.
 *
 * Also copies the entire `agentbrew/hooks/lib/` directory to
 * `<deployDir>/lib/` so deployed scripts can `source ../lib/verdict.sh`
 * regardless of where the original repo lives.
 *
 * Then removes stale scripts: IDs that an earlier run deployed (or the
 * retired verifier IDs) that no entry references now.
 */
/** Replace a live script only after its complete contents and mode are ready. */
function deployScriptFile(source: string, target: string): boolean {
  const content = readFileSync(source);
  const mode = 0o755;
  let previous: number | undefined;
  try {
    previous = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (previous !== undefined) {
    try {
      const stat = fstatSync(previous);
      if (!stat.isFile()) throw new Error("hook destination is not a regular file");
      if (content.equals(readFileSync(previous))) {
        if ((stat.mode & 0o7777) !== mode) fchmodSync(previous, mode);
        return false;
      }
    } finally {
      closeSync(previous);
    }
  }

  const temporary = `${target}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", mode);
  try {
    try {
      writeFileSync(fd, content);
      fchmodSync(fd, mode);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return true;
}

function deployOneHook(
  entry: ManifestHookEntry,
  repoRoot: string,
  deployDir: string,
  skipSyntaxCheck: boolean,
): { deployed: boolean; error?: string } {
  const sourcePath = resolveHookScriptSource(repoRoot, entry);
  if (!existsSync(sourcePath)) {
    return { deployed: false, error: `source not found: ${sourcePath}` };
  }
  if (!skipSyntaxCheck) {
    try {
      execFileSync("bash", ["-n", sourcePath], { stdio: "pipe" });
    } catch (err) {
      return { deployed: false, error: `syntax check failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const targetPath = join(deployDir, `${entry.id}.sh`);
  try {
    return { deployed: deployScriptFile(sourcePath, targetPath) };
  } catch (err) {
    return { deployed: false, error: `copy failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function deployHookScripts(opts: DeployOptions): DeployResult {
  const deployDir = opts.deployDir ?? defaultDeployDir();
  const result: DeployResult = { deployed: 0, skipped: 0, errors: [], pruned: [], orphans: [], orphansRemoved: false };

  // Ensure deploy dir exists
  if (!existsSync(deployDir)) {
    mkdirSync(deployDir, { recursive: true });
  }
  const libDeployDir = join(deployDir, "lib");
  if (!existsSync(libDeployDir)) {
    mkdirSync(libDeployDir, { recursive: true });
  }

  // Copy the lib/ directory wholesale (small flat directory under hooks/lib/).
  deployLibDir(opts.repoRoot, libDeployDir, opts.log);
  deployDispatcher(opts, deployDir, result);

  // Copy each manifest-referenced script.
  for (const entry of opts.entries) {
    const { deployed, error } = deployOneHook(entry, opts.repoRoot, deployDir, opts.skipSyntaxCheck ?? false);
    if (error) {
      result.skipped += 1;
      result.errors.push({ id: entry.id, error });
    } else if (deployed) {
      result.deployed += 1;
    }
  }

  result.pruned = pruneStaleScripts(deployDir, opts.entries);
  sweepOrphanScripts(deployDir, opts, result);

  logDeployResult(result, opts.log);

  return result;
}

function logDeployResult(result: DeployResult, log?: Logger): void {
  if (!log) return;
  if (result.errors.length > 0) {
    log.warn(`Deployed ${result.deployed} hook script(s), ${result.errors.length} error(s)`);
    for (const err of result.errors) {
      log.warn(`  ${err.id}: ${err.error}`);
    }
  }
}

/** Copy the dispatcher beside the check scripts. A source that fails `bash -n` is an error in the
 *  result and stays out of the deploy folder; a source that is missing only warns, like a missing lib/. */
function deployDispatcher(opts: DeployOptions, deployDir: string, result: DeployResult): void {
  const source = join(opts.repoRoot, "hooks", DISPATCHER_SCRIPT);
  if (!existsSync(source)) {
    opts.log?.warn(`hooks: dispatcher not found at ${source}; dispatcher commands won't run`);
    return;
  }
  if (!(opts.skipSyntaxCheck ?? false)) {
    try {
      execFileSync("bash", ["-n", source], { stdio: "pipe" });
    } catch (err) {
      result.errors.push({
        id: "dispatch",
        error: `syntax check failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
  }
  const target = join(deployDir, DISPATCHER_SCRIPT);
  deployScriptFile(source, target);
}

/** Copy every file in the canonical lib/ dir to the deploy lib/ dir.
 *  Recursive copy is overkill — lib/ is a flat directory today. */
function deployLibDir(repoRoot: string, libDeployDir: string, log?: Logger): void {
  const sourceLib = join(repoRoot, "hooks", "lib");
  if (!existsSync(sourceLib)) {
    log?.warn(`hooks: source lib/ not found at ${sourceLib}; lib helpers won't deploy`);
    return;
  }
  const files = readdirSync(sourceLib);
  for (const f of files) {
    const src = join(sourceLib, f);
    if (!statSync(src).isFile()) continue;
    const dst = join(libDeployDir, f);
    deployScriptFile(src, dst);
  }
}

/** Resolve a manifest entry's `script` field to an absolute path. Tries
 *  canonical (agentbrew/hooks/) first, then overlay (~/.config/agentbrew/
 *  hooks-overlay/) — overlay entries reference overlay-local scripts. */
export function resolveHookScriptSource(repoRoot: string, entry: ManifestHookEntry): string {
  const canonical = resolveScriptSource(repoRoot, entry.script);
  if (existsSync(canonical)) return canonical;
  return resolveOverlayScriptSource(entry.script);
}

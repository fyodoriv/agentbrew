import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import chalk from "chalk";
import { sync as writeFileSync } from "write-file-atomic";
import { filterReadsFromAgents } from "../core/agents.js";
import type { Context } from "../core/context.js";
import { createContext } from "../core/context.js";
import { errorMessage, SyncError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { logSkipped } from "../core/logger.js";
import type { Manifest } from "../manifest.js";
import { isUserModified, loadManifest, removeFromManifest, saveManifest, writeIfChanged } from "../manifest.js";
import { COMMANDS_DIR } from "../paths.js";
import { pluginCommandDirs } from "../plugins/contributions.js";
import { builtinCommandsOff } from "../settings.js";
import { loadState, saveState } from "../state.js";
import type { CommandTransform, SyncOptions } from "../types.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { expandHome } from "../utils.js";
import { builtinCommandNames, builtinCommandsDir, isAgentbrewCopy } from "./builtin-commands.js";
import { syncCodexCommandSkills } from "./codex-command-skills.js";
import { commandSourceFiles, isUnchangedOwnedCommand } from "./command-source-files.js";
import { delegateCommandsGenerate } from "./commands-delegate.js";
import { commandNameClashes, warnNameClashes } from "./name-clashes.js";
import { migrateLegacyShellPermissionMarkdown } from "./permission-patterns.js";

/** Prefer ai-rules output for these agents. Claude Code also accepts the native
 * identity transform; AMP and Firebender require delegated output. The other
 * native carve-outs remain in core/commands-agent-map.ts. */
export const CANARY_DELEGATED_AGENTS: ReadonlySet<string> = new Set(["claude-code", "amp", "firebender"]);

interface CommandTarget {
  agentName: string;
  dir: string;
  transform: CommandTransform;
  fileExt: string;
}

// ── Pure types ──────────────────────────────────────────────────────────────

interface CommandFileAction {
  filename: string;
  type: "write" | "prune";
  content?: string;
  /** A built-in copy left after `builtinCommands: off`; kept when the user edited it. */
  retired?: boolean;
}

interface CommandTargetDiff {
  agentName: string;
  skipped: boolean;
  /** Why the agent was skipped: its commands folder is missing, or it needs ai-rules for every command. */
  skipReason?: "no-dir" | "no-ai-rules";
  actions: CommandFileAction[];
  synced: number;
  pruned: number;
  /** Commands this agent's transform could not convert (one line each, naming the source file). Set only when non-empty. */
  errors?: string[];
}

// ── Pure functions (no I/O, trivially testable) ─────────────────────────────

/** Remap a source .md filename to the target file extension. */
export function remapFilename(sourceFilename: string, targetExt: string): string {
  if (targetExt === ".md") return sourceFilename;
  return sourceFilename.replace(/\.md$/, targetExt);
}

/**
 * Compute per-target diff: what files to write/prune given source commands and existing target state.
 *
 * Prefer delegated payloads when available. Claude Code can use its native
 * identity transform when the renderer is absent; other delegated targets skip.
 * Native carve-outs continue to use their existing transforms.
 */
export function computeCommandsDiff(
  sourceFiles: Array<{ filename: string; content: string; builtinName?: boolean }>,
  targets: Array<{
    agentName: string;
    exists: boolean;
    transform: CommandTransform;
    fileExt: string;
    existingFiles: Map<string, string>;
  }>,
  options?: { prune?: boolean; retiredBuiltins?: readonly string[] },
  delegated?: ReadonlyMap<string, ReadonlyMap<string, string>>,
): CommandTargetDiff[] {
  const prune = options?.prune ?? false;
  const retired = options?.retiredBuiltins ?? [];
  return targets.map((target) => {
    const isCanary = CANARY_DELEGATED_AGENTS.has(target.agentName);
    const delegatedForAgent = delegated?.get(target.agentName);
    return computeSingleTargetDiff(target, sourceFiles, { prune, retired }, delegatedForAgent, isCanary);
  });
}

interface TargetInput {
  agentName: string;
  exists: boolean;
  transform: CommandTransform;
  fileExt: string;
  existingFiles: Map<string, string>;
}

type SourceFile = { filename: string; content: string; builtinName?: boolean };

/** Prune actions for built-in copies left after `builtinCommands: off` (applied only to manifest-tracked files). */
function retiredPruneActions(target: TargetInput, retired: readonly string[]): CommandFileAction[] {
  return retired
    .map((name) => remapFilename(name, target.fileExt))
    .filter((name) => target.existingFiles.has(name))
    .map((filename) => ({ filename, type: "prune", retired: true }));
}

/** Write actions for every source whose deployed content differs, and the target names they cover. */
function writeActions(
  target: TargetInput,
  sourceFiles: SourceFile[],
  delegatedForAgent: ReadonlyMap<string, string> | undefined,
): { actions: CommandFileAction[]; targetFilenames: Set<string>; errors: string[] } {
  const actions: CommandFileAction[] = [];
  const targetFilenames = new Set<string>();
  const errors: string[] = [];
  for (const source of sourceFiles) {
    const targetFilename = remapFilename(source.filename, target.fileExt);
    targetFilenames.add(targetFilename);
    // Slices 2–4: prefer ai-rules-generated content as the source for
    // delegated agents, then apply the agent's native transform on
    // top. For claude-code (identity) the transform is a no-op so the
    // delegated content survives byte-for-byte.
    // Carve-outs (not in CANARY_DELEGATED_AGENTS) read source content + apply transform.
    const baseContent = delegatedForAgent?.get(source.filename) ?? source.content;
    // A transform error (bad frontmatter YAML) skips only this command for this agent.
    // The target name stays in `targetFilenames`, so a prune never deletes the older copy.
    let transformed: string;
    try {
      transformed = target.transform(baseContent);
    } catch (e) {
      errors.push(`${target.agentName}: cannot convert ${source.filename}: ${errorMessage(e).split("\n")[0]}`);
      continue;
    }
    if (target.existingFiles.get(targetFilename) !== transformed) {
      actions.push({ filename: targetFilename, type: "write", content: transformed });
    }
  }
  return { actions, targetFilenames, errors };
}

function computeSingleTargetDiff(
  target: TargetInput,
  allSourceFiles: SourceFile[],
  pruneOptions: { prune: boolean; retired: readonly string[] },
  delegatedForAgent: ReadonlyMap<string, string> | undefined,
  isCanary: boolean,
): CommandTargetDiff {
  if (!target.exists) {
    return { agentName: target.agentName, skipped: true, skipReason: "no-dir", actions: [], synced: 0, pruned: 0 };
  }

  // Claude reads source Markdown directly. Other delegated formats need a complete renderer inventory.
  const retired = retiredPruneActions(target, pruneOptions.retired);
  const unavailableInventory =
    isCanary &&
    !NATIVE_FALLBACK_AGENTS.has(target.agentName) &&
    allSourceFiles.some((source) => !delegatedForAgent?.has(source.filename));
  const sourceFiles = unavailableInventory ? [] : allSourceFiles;
  if (unavailableInventory && sourceFiles.length === 0 && retired.length === 0) {
    return { agentName: target.agentName, skipped: true, skipReason: "no-ai-rules", actions: [], synced: 0, pruned: 0 };
  }

  const { actions, targetFilenames, errors } = writeActions(target, sourceFiles, delegatedForAgent);
  const prune = pruneOptions.prune && !unavailableInventory;
  const unmatched = prune ? [...target.existingFiles.keys()].filter((filename) => !targetFilenames.has(filename)) : [];
  // Built-in commands turned off: remove the copies agentbrew deployed, even on a sync that does not prune.
  const retiredNames = new Set(retired.map((action) => action.filename).filter((name) => !targetFilenames.has(name)));
  const pruneNames = new Set([...unmatched, ...retiredNames]);
  for (const filename of pruneNames) actions.push({ filename, type: "prune", retired: retiredNames.has(filename) });

  const synced = actions.filter((a) => a.type === "write").length;
  const diff: CommandTargetDiff = {
    agentName: target.agentName,
    skipped: false,
    actions,
    synced,
    pruned: pruneNames.size,
  };
  if (errors.length > 0) diff.errors = errors;
  return diff;
}

const identity: CommandTransform = (content) => content;

/** Delegated targets whose complete native command format is plain Markdown. */
const NATIVE_FALLBACK_AGENTS: ReadonlySet<string> = new Set(["claude-code"]);

export function getCommandTargets(): CommandTarget[] {
  const withCommands = AGENT_DEFINITIONS.filter((a) => a.commandsDir !== undefined);
  const detectedNames = new Set(withCommands.map((a) => a.name));
  const filtered = filterReadsFromAgents(withCommands, detectedNames);
  return filtered.map((a) => ({
    agentName: a.name,
    dir: a.commandsDir ?? "",
    transform: a.commandTransform ?? identity,
    fileExt: a.commandFileExt ?? ".md",
  }));
}

/** Returns the canonical path for agentbrew user commands — used by portable.ts to avoid duplicate path strings. */
export function getCommandsDir(): string {
  return expandHome(COMMANDS_DIR);
}

/** Check if a file was modified by the user since agentbrew last deployed it.
 *  Returns true if the file exists but isn't tracked in the manifest (user-created)
 *  or if its content doesn't match what agentbrew last wrote. */
interface ExtendedTargetInput {
  agentName: string;
  targetDir: string;
  /** The agents.yaml `commandsDir` as written (with `~`), for user-facing hints. */
  displayDir: string;
  exists: boolean;
  transform: CommandTransform;
  fileExt: string;
  existingFiles: Map<string, string>;
}

function resolveCmdSyncOptions(options?: SyncOptions): {
  quiet: boolean;
  verbose: boolean;
  dryRun: boolean;
  prune: boolean;
} {
  return {
    quiet: options?.quiet ?? false,
    verbose: options?.verbose ?? false,
    dryRun: options?.dryRun ?? false,
    prune: options?.prune ?? false,
  };
}

function readSourceCommands(
  commandsDir: string,
  quiet: boolean,
  log: Logger,
): Array<{ filename: string; content: string; sourcePath: string }> {
  const files = commandSourceFiles(commandsDir);
  const sourceFiles: Array<{ filename: string; content: string; sourcePath: string }> = [];
  for (const path of files) {
    const filename = basename(path);
    try {
      sourceFiles.push({ filename, content: readFileSync(path, "utf-8"), sourcePath: path });
    } catch (e) {
      logSkipped("sync/command-sync/push", e);
      if (!quiet) log.error(`  ✗ command-sync: ${filename} — unreadable, skipping`);
    }
  }
  return sourceFiles;
}

function readExistingTargetFiles(targetDir: string, ext: string): Map<string, string> {
  const existingFiles = new Map<string, string>();
  try {
    for (const file of readdirSync(targetDir).filter((f) => f.endsWith(ext))) {
      try {
        existingFiles.set(file, readFileSync(join(targetDir, file), "utf-8"));
      } catch (e) {
        logSkipped("sync/command-sync/set", e);
        // skip unreadable file
      }
    }
  } catch (e) {
    logSkipped("sync/command-sync/readExistingTargetFiles/readdir", e);
    // dir not readable
  }
  return existingFiles;
}

/** A missing commands dir is created when the agent's config folder (the
 *  dir's parent) exists: the agent is installed but has not made the folder
 *  yet. A dry run only reports it as writable. */
function ensureCommandsDir(targetDir: string, dryRun: boolean): boolean {
  if (existsSync(targetDir)) return true;
  if (!existsSync(dirname(targetDir))) return false;
  if (!dryRun) mkdirSync(targetDir, { recursive: true });
  return true;
}

function buildTargetInputs(targets: CommandTarget[], dryRun: boolean): ExtendedTargetInput[] {
  return targets.map((target) => {
    const targetDir = expandHome(target.dir);
    const exists = ensureCommandsDir(targetDir, dryRun);
    const existingFiles =
      exists && existsSync(targetDir) ? readExistingTargetFiles(targetDir, target.fileExt) : new Map<string, string>();
    return {
      agentName: target.agentName,
      targetDir,
      displayDir: target.dir,
      exists,
      transform: target.transform,
      fileExt: target.fileExt,
      existingFiles,
    };
  });
}

/**
 * Delete a previously deployed command file. Returns `true` only when
 * the file was actually removed; `false` for files agentbrew never
 * tracked (user-created — left in place).
 *
 * Returning the actual outcome lets the caller report a truthful
 * "N pruned" count. Before this change, `computeSingleTargetDiff`
 * emitted a prune action for every existing target file not in
 * source — including user-created ones — and the summary counted them
 * as pruned even though `applyPruneAction` silently skipped them. On
 * a real laptop with many user-created commands in `~/.claude/commands/`
 * and more in other agent command dirs, every sync printed inflated `N pruned` while
 * actually deleting nothing. Filed as the
 * `command-sync-prune-count-honest` scout in TASKS.md.
 */
function applyPruneAction(filePath: string, manifest: Manifest): boolean {
  if (!isUnchangedOwnedCommand(filePath, manifest)) return false;
  unlinkSync(filePath);
  removeFromManifest(filePath, manifest);
  return true;
}

interface WriteActionOpts {
  filePath: string;
  action: CommandFileAction;
  agentName: string;
  manifest: Manifest;
  quiet: boolean;
  log: Logger;
}

/** Remove only unchanged owned mirrors whose source no longer exists. */
function pruneCanonicalCommandMirrors(
  canonicalDir: string,
  sources: ReadonlyArray<SourceFile>,
  manifest: Manifest,
): void {
  const names = new Set(sources.map((file) => file.filename));
  for (const name of readdirSync(canonicalDir)) {
    if (name.endsWith(".md") && !names.has(name)) applyPruneAction(join(canonicalDir, name), manifest);
  }
}

/**
 * Write merged command sources into the canonical commands dir so lint/status
 * see overrides. That folder is the user's: built-in names never go there,
 * and a file the user created or edited is never overwritten.
 */
function refreshCanonicalCommandSources(
  sourceFiles: ReadonlyArray<{ filename: string; content: string; builtinName?: boolean }>,
  opts: { dryRun: boolean; prune: boolean; manifest: Manifest; quiet: boolean; log: Logger },
): void {
  const canonicalDir = getCommandsDir();
  mkdirSync(canonicalDir, { recursive: true });
  if (opts.prune && !opts.dryRun) pruneCanonicalCommandMirrors(canonicalDir, sourceFiles, opts.manifest);
  // Never copy plugin commands into the canonical dir: the copy would outlive the plugin.
  const fromPlugins = new Set(pluginCommandDirs().flatMap((d) => readdirSync(d)));
  for (const { filename, content, builtinName } of sourceFiles) {
    if (opts.dryRun || builtinName || fromPlugins.has(filename)) continue;
    const path = join(canonicalDir, filename);
    if (isUserModified(path, opts.manifest)) {
      // The later source wins the deploy, so this copy only misleads lint and status (#571).
      if (!opts.quiet && readFileSync(path, "utf-8") !== content) {
        opts.log.warn(keptCommandWarning("agentbrew commands folder", filename, path));
      }
      continue;
    }
    writeIfChanged(path, content, opts.manifest);
  }
}

/** A kept command file goes stale when its source changes, so say so even in a
 *  compact sync, and name the command that takes the source version (#571). */
function keptCommandWarning(agentName: string, filename: string, filePath: string): string {
  return `  ⚠ ${agentName}: kept ${filename}: it differs from its source, and agentbrew did not write this copy (user-modified or untracked). To take the source version: rm ${filePath} && agentbrew sync`;
}

function handleWriteAction(opts: WriteActionOpts): boolean {
  const { filePath, action, agentName, manifest, quiet, log } = opts;
  // Skip user-modified files: the user's edits take priority. Only legacy
  // Exec/Shell → Bash permission lines change in place, and the file stays
  // the user's: no manifest hash, so a later sync never takes it over (#1924).
  if (isUserModified(filePath, manifest)) {
    try {
      const currentContent = readFileSync(filePath, "utf-8");
      const migratedContent = migrateLegacyShellPermissionMarkdown(currentContent);
      if (migratedContent !== currentContent) {
        writeIfChanged(filePath, migratedContent);
        if (!quiet) {
          log.log(`  ↻ ${agentName}: migrated permission patterns in user-modified ${action.filename}`);
        }
      }
    } catch (e) {
      logSkipped("sync/command-sync/inPlacePermissionMigration", e);
    }
    if (!quiet) log.warn(keptCommandWarning(agentName, action.filename, filePath));
    return true;
  }
  const content = action.content ?? "";
  writeIfChanged(filePath, content, manifest);
  return false;
}

interface ApplyActionOpts {
  action: CommandFileAction;
  targetDir: string;
  agentName: string;
  manifest: Manifest;
  quiet: boolean;
  log: Logger;
}

/**
 * Apply a single diff action and report its outcome.
 *
 * Returns a discriminated result so callers can count writes-skipped
 * (user-modified files) and actual prunes (deleted manifest-tracked
 * files) separately. The "would-prune" count from
 * {@link computeSingleTargetDiff} includes user-created files agentbrew
 * never tracked — only counting actual deletions keeps the
 * `agentbrew sync` summary truthful.
 */
function applySingleAction(opts: ApplyActionOpts): { writeSkipped: boolean; prunedFile: boolean } {
  const { action, targetDir, agentName, manifest, quiet, log } = opts;
  const filePath = join(targetDir, action.filename);
  if (action.type === "write") {
    const skipped = handleWriteAction({ filePath, action, agentName, manifest, quiet, log });
    return { writeSkipped: skipped, prunedFile: false };
  }
  // A retired built-in copy the user edited is theirs now: keep it.
  if (action.retired && isUserModified(filePath, manifest)) {
    if (!quiet)
      log.log(log.dim(`  ${agentName}: kept ${action.filename}, which you edited (built-in commands are off)`));
    return { writeSkipped: false, prunedFile: false };
  }
  // Only prune files that agentbrew deployed (tracked in manifest).
  // applyPruneAction returns false for user-created files — those
  // survive and don't count toward the "N pruned" summary.
  return { writeSkipped: false, prunedFile: applyPruneAction(filePath, manifest) };
}

function applyDiffActions(
  diff: CommandTargetDiff,
  targetDir: string,
  manifest: Manifest,
  quiet: boolean,
  log: Logger,
): { skipped: number; actualPruned: number } {
  let skipped = 0;
  let actualPruned = 0;
  for (const action of diff.actions) {
    try {
      const result = applySingleAction({ action, targetDir, agentName: diff.agentName, manifest, quiet, log });
      if (result.writeSkipped) skipped++;
      if (result.prunedFile) actualPruned++;
    } catch (e) {
      logSkipped("sync/command-sync/applySingleAction", e);
      // skip write/prune errors for individual files
    }
  }
  return { skipped, actualPruned };
}

interface LogCmdDiffOpts {
  diff: CommandTargetDiff;
  agentSkipped: number;
  actualPruned: number;
  dryRun: boolean;
  verbose: boolean;
  log: Logger;
}

function logCmdDiffResult(opts: LogCmdDiffOpts): void {
  const { diff, agentSkipped, actualPruned, dryRun, verbose, log } = opts;
  // A skipped agent already printed why; "up to date" would contradict it.
  if (diff.skipped) return;
  const changes: string[] = [];
  if (diff.synced > 0) changes.push(`${diff.synced - agentSkipped} updated`);
  if (agentSkipped > 0) changes.push(`${agentSkipped} user-modified`);
  // Use the actual number of files removed, not the diff's
  // "would-prune" count which includes user-created files we
  // intentionally leave alone. Dry-run reports the diff count
  // because no files are actually deleted yet — the user wants to
  // see what WOULD happen.
  const reportedPruned = dryRun ? diff.pruned : actualPruned;
  if (reportedPruned > 0) changes.push(log.red(`${reportedPruned} pruned`));
  if (!verbose && changes.length === 0) return;
  const summary = changes.length > 0 ? changes.join(", ") : "up to date";
  const icon = dryRun ? log.blue("~") : log.green("✓");
  log.log(`  ${icon} ${diff.agentName} — ${summary}`);
}

function logCmdSyncSummary(
  totals: { synced: number; pruned: number; skipped: number; missingDirs: string[] },
  dryRun: boolean,
  log: Logger,
): void {
  const parts = [`${totals.synced} written`];
  if (totals.skipped > 0) parts.push(`${totals.skipped} user-modified (skipped)`);
  if (totals.pruned > 0) parts.push(`${totals.pruned} pruned`);
  log.log(`${log.bold(dryRun ? "\nWould apply:" : "\nDone.")} ${parts.join(", ")}.\n`);
  if (totals.missingDirs.length > 0) {
    log.log(log.dim(`  ℹ ${missingCommandsDirHint(totals.missingDirs)}`));
  }
}

/** Hint for agents whose config folder is missing, so sync cannot create the
 *  commands dir. It names the exact command that creates the folders. */
export function missingCommandsDirHint(dirs: readonly string[]): string {
  const noun = dirs.length === 1 ? "agent has" : "agents have";
  return `${dirs.length} ${noun} no config folder, so sync skipped their commands. To deploy them anyway, run: mkdir -p ${dirs.join(" ")} && agentbrew sync`;
}

function warnNoCommandsDir(quiet: boolean, log: Logger): void {
  if (quiet) return;
  log.warn("No commands directory found.");
  log.log(`Create commands in: ${getCommandsDir()}`);
  log.log("Or run `agentbrew commands init` to set up.");
}

function warnNoCommands(quiet: boolean, log: Logger): void {
  if (quiet) return;
  log.warn("No commands found.");
  log.log(`Add .md files to: ${getCommandsDir()}`);
}

/**
 * Older agentbrew versions copied /agentbrew into the user's commands folder
 * (#399). Delete such a copy only when its content is exactly a text agentbrew
 * shipped; any other content is the user's and stays (and wins over the built-in).
 */
function removeShippedBuiltinCopies(quiet: boolean, log: Logger): string[] {
  const removed: string[] = [];
  for (const name of builtinCommandNames()) {
    const path = join(getCommandsDir(), `${name}.md`);
    if (!existsSync(path)) continue;
    try {
      if (!isAgentbrewCopy(name, readFileSync(path, "utf-8"))) continue;
      unlinkSync(path);
      removed.push(path);
      if (!quiet) log.log(log.dim(`  Removed an old agentbrew copy of ${name}.md from ${getCommandsDir()}`));
    } catch (e) {
      logSkipped("sync/command-sync/removeShippedBuiltinCopies", e);
    }
  }
  return removed;
}

/** Every command source path (folder or selected Markdown file), in sync order (exported for `agentbrew audit-skills`). */
export function getAllCommandSourceDirs(): string[] {
  const sourceDirs: string[] = [];
  const seen = new Set<string>();

  const addDir = (dir: string): void => {
    if (seen.has(dir) || !existsSync(dir)) return;
    seen.add(dir);
    sourceDirs.push(dir);
  };

  // Built-in commands rank lowest: the user's own folder and every Agentfile
  // dir (below) override them. `builtinCommands: off` drops them.
  const state = loadState();
  const builtin = builtinCommandsDir();
  if (builtin && !builtinCommandsOff(state)) addDir(builtin);
  addDir(getCommandsDir());

  for (const dir of state?.commandSourceDirs ?? []) {
    addDir(expandHome(dir.path));
  }
  // v2 plugin commands come from the locked plugin tree (#208).
  for (const dir of pluginCommandDirs()) addDir(dir);

  return sourceDirs;
}

function resolveLogger(ctx: Partial<Context> | undefined, quiet: boolean, compact?: boolean): Logger {
  if (ctx?.logger) return ctx.logger;
  return createContext({ quiet, compact }).logger;
}

function resolveManifest(ctx: Partial<Context> | undefined): Manifest {
  if (ctx?.manifest !== undefined) return ctx.manifest;
  return loadManifest();
}

function getSyncLabel(dryRun: boolean, count: number): string {
  if (dryRun) return "Dry run — commands";
  return `Syncing ${count} commands...`;
}

interface ProcessDiffOpts {
  diff: CommandTargetDiff;
  targetDir: string;
  manifest: Manifest;
  dryRun: boolean;
  quiet: boolean;
  verbose: boolean;
  log: Logger;
}

/** Count the writes a real sync would skip because the file is user-modified
 *  or untracked, warning about each one when a logger is given (#571). */
function countKeptWrites(diff: CommandTargetDiff, targetDir: string, manifest: Manifest, log?: Logger): number {
  let kept = 0;
  for (const action of diff.actions) {
    const filePath = join(targetDir, action.filename);
    if (action.type !== "write" || !isUserModified(filePath, manifest)) continue;
    kept++;
    log?.warn(keptCommandWarning(diff.agentName, action.filename, filePath));
  }
  return kept;
}

function processSingleDiff(opts: ProcessDiffOpts): {
  synced: number;
  pruned: number;
  skipped: number;
  missingDir: number;
} {
  const { diff, targetDir, manifest, dryRun, quiet, verbose, log } = opts;
  if (diff.skipped) {
    // Per-agent "dir not found" lines are spammy noise in the common case
    // (many agents detected, most without a commands/ dir yet).
    // Verbose mode keeps the detail for debugging; non-verbose shows a
    // single collapsed summary line that names the mkdir fix.
    if (diff.skipReason === "no-ai-rules") {
      if (!quiet && verbose) log.log(log.dim(`  - ${diff.agentName} — skipped (needs ai-rules for these commands)`));
      return { synced: 0, pruned: 0, skipped: 0, missingDir: 0 };
    }
    if (!quiet && verbose) log.log(log.dim(`  - ${diff.agentName} — skipped (dir not found)`));
    return { synced: 0, pruned: 0, skipped: 0, missingDir: 1 };
  }
  if (dryRun) {
    // Dry-run reports the would-prune count from the diff because
    // no files are actually deleted; the user wants the preview.
    // A write sync would skip (user-modified or untracked) counts as drift (#571).
    const kept = countKeptWrites(diff, targetDir, manifest, quiet ? undefined : log);
    return { synced: diff.synced - kept, pruned: diff.pruned, skipped: kept, missingDir: 0 };
  }
  const { skipped: agentSkipped, actualPruned } = applyDiffActions(diff, targetDir, manifest, quiet, log);
  // Use the actual number deleted, not the diff's would-prune
  // count. The diff includes user-created files agentbrew never
  // tracked; `applyPruneAction` correctly leaves those in place but
  // before this fix they still inflated the summary. See the
  // `command-sync-prune-count-honest` scout in TASKS.md.
  return { synced: diff.synced - agentSkipped, pruned: actualPruned, skipped: agentSkipped, missingDir: 0 };
}

/** Collect command source files from the global dir and any Agentfile-declared dirs. */
function describeSourceDir(commandsDir: string): string {
  return commandsDir === getCommandsDir() ? "global commands" : commandsDir;
}

function isCanonicalCommandMirror(sourceDir: string, filename: string, manifest?: Manifest): boolean {
  return !!manifest && sourceDir === getCommandsDir() && isUnchangedOwnedCommand(join(sourceDir, filename), manifest);
}

function collectAllSourceCommands(
  sourceDirs: string[],
  quiet: boolean,
  verbose: boolean,
  log: Logger,
  manifest?: Manifest,
): Array<{ filename: string; content: string; builtinName: boolean; sourcePath: string }> {
  const sourceFiles = new Map<string, { content: string; filename: string; sourceDir: string; sourcePath: string }>();
  const builtinNames = new Set(builtinCommandNames().map((name) => `${name}.md`));

  for (const sourceDir of sourceDirs) {
    const extra = readSourceCommands(sourceDir, quiet, log).filter(
      (file) => !isCanonicalCommandMirror(sourceDir, file.filename, manifest),
    );
    for (const file of extra) {
      const existing = sourceFiles.get(file.filename);
      if (existing && !quiet && verbose) {
        log.log(
          log.dim(
            `Duplicate command source for ${file.filename}: ${describeSourceDir(sourceDir)} overrides ${describeSourceDir(existing.sourceDir)}.`,
          ),
        );
      }
      sourceFiles.set(file.filename, { ...file, sourceDir });
    }
  }

  // The user's own version of a built-in command (created or edited in their
  // folder) beats every source, including a checkout's Agentfile copy of it.
  if (manifest && sourceDirs.includes(getCommandsDir())) {
    for (const file of readSourceCommands(getCommandsDir(), true, log)) {
      if (builtinNames.has(file.filename) && isUserModified(join(getCommandsDir(), file.filename), manifest)) {
        sourceFiles.set(file.filename, { ...file, sourceDir: getCommandsDir() });
      }
    }
  }

  return [...sourceFiles.values()].map(({ filename, content, sourcePath }) => ({
    filename,
    content,
    sourcePath,
    builtinName: builtinNames.has(filename),
  }));
}

/** Read winning source provenance without changing any deployed file. */
export function getCommandSourceInventory(): Array<{
  filename: string;
  content: string;
  sourcePath: string;
  builtinName: boolean;
}> {
  return collectAllSourceCommands(
    getAllCommandSourceDirs(),
    true,
    false,
    createContext({ quiet: true }).logger,
    loadManifest(),
  );
}

/** Read the same winning command payloads that sync deploys, without changing source files. */
export function getAllSourceCommands(): Array<{ filename: string; content: string }> {
  return getCommandSourceInventory().map(({ filename, content, builtinName }) => ({ filename, content, builtinName }));
}

/**
 * Slice 2 of `delegate-commands-to-ai-rules`: invoke
 * {@link delegateCommandsGenerate} for the canary agents only. Returns
 * an empty Map when:
 *   - no canary appears in the targets list,
 *   - or the helper returned empty (binary missing / subprocess failure /
 *     unreadable output — see {@link delegateCommandsGenerate} contract).
 *
 * Exported so tests + future drift-checks can compute the SAME per-target
 * content `syncCommands` writes without re-deriving the canary list.
 */
export function collectCanaryDelegation(
  targets: ReadonlyArray<{ agentName: string }>,
  sourceFiles: ReadonlyArray<{ filename: string; content: string }>,
): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const canaryAgents = targets.map((t) => t.agentName).filter((name) => CANARY_DELEGATED_AGENTS.has(name));
  if (canaryAgents.length === 0) return new Map();
  // No renderer is needed to remove unchanged owned artifacts when every source is gone.
  if (sourceFiles.length === 0) return new Map(canaryAgents.map((agent) => [agent, new Map<string, string>()]));
  return delegateCommandsGenerate({ agents: canaryAgents, sourceCommands: sourceFiles });
}

/** Built-in command files to remove after `builtinCommands: off`; an explicit --no-prune keeps them. */
function retiredBuiltinFiles(options?: SyncOptions): string[] {
  if (!builtinCommandsOff() || options?.prune === false) return [];
  return builtinCommandNames().map((name) => `${name}.md`);
}

/**
 * Drop `commandSourceDirs` entries whose folder no longer exists, save state,
 * and warn once per entry. Returns the dropped paths. The commands it deployed go
 * with the normal prune (on by default; `--no-prune` keeps them).
 */
function dropStaleCommandSources(log: Logger): string[] {
  const state = loadState();
  const dirs = state?.commandSourceDirs;
  if (!state || !dirs?.length) return [];
  const kept = dirs.filter((d) => (d.origin === "agentfile" && !!d.agentfile) || existsSync(expandHome(d.path)));
  if (kept.length === dirs.length) return [];
  const dropped = dirs.filter((d) => !kept.includes(d)).map((d) => d.path);
  state.commandSourceDirs = kept;
  saveState(state);
  for (const path of dropped) {
    log.warn(`Command source ${path} is gone: dropped it from state; sync prunes the commands it deployed.`);
  }
  return dropped;
}

interface NativeCommandSkillOptions {
  manifest: Manifest;
  dryRun: boolean;
  prune: boolean;
  log: Logger;
}

function syncNativeCommandSkills(
  sources: Array<{ filename: string; content: string }>,
  options: NativeCommandSkillOptions,
): void {
  if (!loadState()?.agents?.some((agent) => agent.name === "codex" && agent.detected)) return;
  const codex = AGENT_DEFINITIONS.find((agent) => agent.name === "codex");
  if (!codex) return;
  const changes = syncCodexCommandSkills(sources, expandHome(codex.skillsDir), options);
  if (changes.updatedFiles > 0 || changes.prunedFiles > 0) {
    options.log.warn(
      `Codex native command skills: ${options.dryRun ? "would update" : "updated"} ${changes.updatedFiles} files, ${options.dryRun ? "would prune" : "pruned"} ${changes.prunedFiles} files.`,
    );
  }
}

function syncEmptyCommandSkills(options: NativeCommandSkillOptions, sharedManifest: boolean): void {
  syncNativeCommandSkills([], options);
  if (!options.dryRun && !sharedManifest) saveManifest(options.manifest);
}

/** Fail the commands step, naming each command an agent could not convert. */
function throwTransformErrors(diffs: CommandTargetDiff[]): void {
  const errors = diffs.flatMap((diff) => diff.errors ?? []);
  if (errors.length > 0) throw new SyncError("commands", errors.join("; "));
}

export async function syncCommands(options?: SyncOptions, ctx?: Partial<Context>): Promise<void> {
  const { quiet, verbose, dryRun, prune } = resolveCmdSyncOptions(options);
  const log = resolveLogger(ctx, quiet, options?.compact);

  // ── Read phase ──────────────────────────────────────────────────────────
  const removedCopies = dryRun ? [] : removeShippedBuiltinCopies(quiet, log);
  // A source folder that is gone: drop its state entry, so the prune below removes its commands.
  if (!dryRun) dropStaleCommandSources(log);
  const sourceDirs = getAllCommandSourceDirs();
  const sharedManifest = ctx?.manifest !== undefined;
  const manifest = resolveManifest(ctx);
  if (sourceDirs.length === 0) {
    syncEmptyCommandSkills({ manifest, dryRun, prune, log }, sharedManifest);
    warnNoCommandsDir(quiet, log);
    return;
  }

  for (const path of removedCopies) removeFromManifest(path, manifest);
  const sourceFiles = collectAllSourceCommands(sourceDirs, quiet, verbose, log, manifest);
  syncNativeCommandSkills(sourceFiles, { manifest, dryRun, prune, log });
  warnNameClashes("command", commandNameClashes(loadState(), manifest), quiet, log);
  const retiredBuiltins = retiredBuiltinFiles(options);

  if (sourceFiles.length === 0 && !prune && retiredBuiltins.length === 0) {
    warnNoCommands(quiet, log);
    return;
  }

  const targetInputs = buildTargetInputs(getCommandTargets(), dryRun);

  // Slice 2 of `delegate-commands-to-ai-rules`: invoke ai-rules for the
  // canary agents only. Returns an empty Map when no canary appears in
  // the targets list, the binary is missing, or the subprocess fails —
  // every target then falls through to the native transform path.
  const delegated = collectCanaryDelegation(targetInputs, sourceFiles);

  // ── Pure diff phase ─────────────────────────────────────────────────────
  const diffs = computeCommandsDiff(sourceFiles, targetInputs, { prune, retiredBuiltins }, delegated);

  // ── Apply phase ─────────────────────────────────────────────────────────
  const label = getSyncLabel(dryRun, sourceFiles.length);
  if (!quiet) log.log(log.bold(`\n${label}\n`));

  refreshCanonicalCommandSources(sourceFiles, { dryRun, prune, manifest, quiet, log });
  const totals = { synced: 0, pruned: 0, skipped: 0, missingDirs: [] as string[] };

  for (let i = 0; i < diffs.length; i++) {
    const result = processSingleDiff({
      diff: diffs[i],
      targetDir: targetInputs[i].targetDir,
      manifest,
      dryRun,
      quiet,
      verbose,
      log,
    });
    totals.synced += result.synced;
    totals.pruned += result.pruned;
    totals.skipped += result.skipped;
    if (result.missingDir > 0) totals.missingDirs.push(targetInputs[i].displayDir);
    if (!quiet) {
      logCmdDiffResult({
        diff: diffs[i],
        agentSkipped: result.skipped,
        actualPruned: result.pruned,
        dryRun,
        verbose,
        log,
      });
    }
  }

  if (!dryRun && !sharedManifest) saveManifest(manifest);
  if (!quiet) logCmdSyncSummary(totals, dryRun, log);
  // Raised last, so the other commands and agents are written and the manifest is saved first.
  throwTransformErrors(diffs);
}

export async function initCommands(): Promise<void> {
  const commandsDir = getCommandsDir();

  if (existsSync(commandsDir) && readdirSync(commandsDir).length > 0) {
    const count = readdirSync(commandsDir).filter((f) => f.endsWith(".md")).length;
    console.log(chalk.yellow(`Commands directory already exists with ${count} command(s).`));
    console.log(`  ${commandsDir}`);
    return;
  }

  mkdirSync(commandsDir, { recursive: true });

  // Create a starter command
  const starter = `---
description: Example command — replace with your own
---

# Hello World

This is an example agentbrew command. Edit or replace this file.

## Steps

\`\`\`bash
echo "Hello from agentbrew!"
\`\`\`
`;

  writeFileSync(join(commandsDir, "hello.md"), starter, "utf-8");
  console.log(`${ICON_SUCCESS} Commands directory created: ${commandsDir}`);
  console.log("  Starter command: hello.md");
  console.log("\n  Add .md files there, then run `agentbrew sync --only commands`.");
}

export async function listCommands(options?: { json?: boolean }): Promise<void> {
  if (options?.json) {
    const { commandReadiness } = await import("./command-readiness.js");
    console.log(JSON.stringify(commandReadiness(), null, 2));
    return;
  }
  const sourceDirs = getAllCommandSourceDirs();
  if (sourceDirs.length === 0) {
    console.error(chalk.yellow("No commands directory found."));
    console.log("Run `agentbrew commands init` to set up.");
    return;
  }

  const log = createContext({ quiet: false }).logger;
  const files = collectAllSourceCommands(sourceDirs, false, true, log, loadManifest());

  console.log(chalk.bold(`\nCommands (${files.length})\n`));

  for (const file of files) {
    const { content, filename } = file;
    const descMatch = content.match(/^---\n[\s\S]*?description:\s*(.+)\n[\s\S]*?---/);
    const desc = descMatch?.[1] ?? "";
    const name = basename(filename, ".md");
    console.log(`  ${chalk.cyan(name)}${desc ? chalk.dim(` — ${desc}`) : ""}`);
  }

  if (sourceDirs.length === 1) {
    console.log(chalk.dim(`\n  Dir: ${sourceDirs[0]}`));
  } else {
    console.log(chalk.dim("\n  Dirs:"));
    for (const sourceDir of sourceDirs) {
      console.log(chalk.dim(`    ${sourceDir}`));
    }
  }

  // Show deployment status
  const targets = getCommandTargets();
  console.log(chalk.bold("\nDeployed to:\n"));
  for (const target of targets) {
    const dir = expandHome(target.dir);
    if (existsSync(dir)) {
      console.log(`  ${ICON_SUCCESS} ${target.agentName} (${target.dir})`);
    } else {
      console.log(chalk.dim(`  - ${target.agentName} (not found)`));
    }
  }
  console.log();
}

export async function addCommand(sourcePath: string): Promise<void> {
  const expanded = expandHome(sourcePath);
  if (!existsSync(expanded)) {
    console.error(chalk.red(`File not found: ${expanded}`));
    return;
  }

  const commandsDir = getCommandsDir();
  mkdirSync(commandsDir, { recursive: true });

  const fileName = basename(expanded);
  const target = join(commandsDir, fileName);
  const content = readFileSync(expanded, "utf-8");
  writeFileSync(target, content, "utf-8");

  console.log(`${ICON_SUCCESS} Command added: ${fileName}`);
  console.log("  Run `agentbrew sync --only commands` to deploy to all agents.");
}

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import chalk from "chalk";
import { sync as writeFileSync } from "write-file-atomic";
import { undetectedAgentNames } from "../agents.js";
import { filterReadsFromAgents } from "../core/agents.js";
import { cliError } from "../core/cli-error.js";
import { withConfigLock } from "../core/codex-config-lock.js";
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
import { codexCommandSkillName, syncCodexCommandSkills } from "./codex-command-skills.js";
import { commandSourceFiles, isUnchangedOwnedCommand } from "./command-source-files.js";
import { commandNameClashes, warnNameClashes } from "./name-clashes.js";
import { migrateLegacyShellPermissionMarkdown } from "./permission-patterns.js";
import { isMissingTarget, readSource, readSourceValue, reportSourceError } from "./source-read.js";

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
  actions: CommandFileAction[];
  synced: number;
  pruned: number;
  /** Conversion and deployment failures for this target. */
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
 * Each agent gets the source text, through its own transform.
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
): CommandTargetDiff[] {
  const prune = options?.prune ?? false;
  const retired = options?.retiredBuiltins ?? [];
  return targets.map((target) => computeSingleTargetDiff(target, sourceFiles, { prune, retired }));
}

interface TargetInput {
  agentName: string;
  exists: boolean;
  transform: CommandTransform;
  fileExt: string;
  existingFiles: Map<string, string>;
}

type SourceFile = { filename: string; content: string; builtinName?: boolean; sourcePath?: string };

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
): { actions: CommandFileAction[]; targetFilenames: Set<string>; errors: string[] } {
  const actions: CommandFileAction[] = [];
  const targetFilenames = new Set<string>();
  const errors: string[] = [];
  for (const source of sourceFiles) {
    const targetFilename = remapFilename(source.filename, target.fileExt);
    targetFilenames.add(targetFilename);
    // A transform error (bad frontmatter YAML) skips only this command for this agent.
    // The target name stays in `targetFilenames`, so a prune never deletes the older copy.
    let transformed: string;
    try {
      transformed = target.transform(source.content);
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
  sourceFiles: SourceFile[],
  pruneOptions: { prune: boolean; retired: readonly string[] },
): CommandTargetDiff {
  if (!target.exists) {
    return { agentName: target.agentName, skipped: true, actions: [], synced: 0, pruned: 0 };
  }

  const retired = retiredPruneActions(target, pruneOptions.retired);
  const { actions, targetFilenames, errors } = writeActions(target, sourceFiles);
  const prune = pruneOptions.prune;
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

export function getCommandTargets(skip: ReadonlySet<string> = new Set()): CommandTarget[] {
  const withCommands = AGENT_DEFINITIONS.filter((a) => a.commandsDir !== undefined && !skip.has(a.name));
  const detectedNames = new Set(withCommands.map((a) => a.name));
  const filtered = filterReadsFromAgents(withCommands, detectedNames);
  return filtered.map((a) => ({
    agentName: a.name,
    dir: a.commandsDir ?? "",
    transform: a.commandTransform ?? identity,
    fileExt: a.commandFileExt ?? ".md",
  }));
}

function deploymentTargets(): CommandTarget[] {
  return getCommandTargets(undetectedAgentNames(loadState()));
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

type CommandReadErrors = Map<string, Error>;

function commandSourceExists(path: string, failures: CommandReadErrors): boolean {
  return !!readSourceValue(
    path,
    () => statSync(path, { throwIfNoEntry: false }),
    (error) => failures.set(path, error),
  );
}

function readSourceCommands(commandsDir: string, failures: CommandReadErrors, onFolderError?: () => void) {
  const files = readSource(
    commandsDir,
    () => commandSourceFiles(commandsDir),
    (error) => {
      failures.set(commandsDir, error);
      onFolderError?.();
    },
  );
  return files.flatMap((path) =>
    readSource(
      path,
      () => [{ filename: basename(path), content: readFileSync(path, "utf-8"), sourcePath: path }],
      (error) => failures.set(path, error),
    ),
  );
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
  sourceFiles: readonly SourceFile[],
  opts: { dryRun: boolean; prune: boolean; manifest: Manifest; quiet: boolean; log: Logger; missingOnly: boolean },
): void {
  if (opts.dryRun) return;
  const canonicalDir = getCommandsDir();
  if (!sourceFiles.length && !existsSync(canonicalDir)) return;
  mkdirSync(canonicalDir, { recursive: true });
  if (opts.prune) pruneCanonicalCommandMirrors(canonicalDir, sourceFiles, opts.manifest);
  for (const { filename, content } of canonicalCommandSources(sourceFiles)) {
    const path = join(canonicalDir, filename);
    if (opts.missingOnly && !isMissingTarget(path)) continue;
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

/** Only these sources can replace a mirror. A plugin copy would outlive the plugin. */
export function canonicalCommandSources(sourceFiles: readonly SourceFile[]): SourceFile[] {
  const plugins = new Set(pluginCommandDirs());
  return sourceFiles.filter(
    ({ sourcePath, builtinName }) => !builtinName && !(sourcePath && plugins.has(dirname(sourcePath))),
  );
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
      throw new Error(`Cannot migrate permissions in ${filePath}`, { cause: e });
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
  const prunedFile = applyPruneAction(filePath, manifest);
  if (prunedFile && !quiet) log.log(`  ${agentName}: Removed ${action.filename}.`);
  return { writeSkipped: false, prunedFile };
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
      if (action.type === "write") diff.synced--;
      const verb = action.type === "write" ? "update" : "remove";
      diff.errors ??= [];
      diff.errors.push(
        `Could not ${verb} ${action.filename} in ${targetDir}. Check folder write access and retry. ${errorMessage(e).split("\n")[0]}`,
      );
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
  if (diff.errors?.length) changes.push(log.red(`${diff.errors.length} failed`));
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
  const icon = diff.errors?.length ? log.red("✗") : dryRun ? log.blue("~") : log.green("✓");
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
function shippedBuiltinCopies(): Set<string> {
  const copies = new Set<string>();
  for (const name of builtinCommandNames()) {
    const path = join(getCommandsDir(), `${name}.md`);
    if (!existsSync(path)) continue;
    try {
      if (isAgentbrewCopy(name, readFileSync(path, "utf-8"))) copies.add(path);
    } catch (e) {
      logSkipped("sync/command-sync/shippedBuiltinCopies", e);
    }
  }
  return copies;
}

function removeShippedBuiltinCopies(copies: Set<string>, manifest: Manifest, quiet: boolean, log: Logger): void {
  for (const path of copies) {
    try {
      if (!isAgentbrewCopy(basename(path, ".md"), readFileSync(path, "utf-8"))) continue;
      unlinkSync(path);
      removeFromManifest(path, manifest);
      if (!quiet) log.log(log.dim(`  Removed an old agentbrew copy of ${basename(path)} from ${getCommandsDir()}`));
    } catch (cause) {
      log.warn(`Could not remove ${path}. Check folder write access and retry. ${errorMessage(cause)}`);
    }
  }
}

/** Every command source path (folder or selected Markdown file), in sync order (exported for `agentbrew audit-skills`). */
export function getAllCommandSourceDirs(errors?: CommandReadErrors): string[] {
  const failures = errors ?? new Map<string, Error>();
  const sourceDirs: string[] = [];
  const seen = new Set<string>();

  const addDir = (dir: string): void => {
    if (seen.has(dir) || !commandSourceExists(dir, failures)) return;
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

  if (!errors) failures.forEach(reportSourceError);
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
  {
    manifest,
    failures,
    copies,
    onFolderError,
  }: { manifest: Manifest; failures: CommandReadErrors; copies?: Set<string>; onFolderError?: () => void },
): Array<{ filename: string; content: string; builtinName: boolean; sourcePath: string }> {
  const sourceFiles = new Map<string, { content: string; filename: string; sourceDir: string; sourcePath: string }>();
  const builtinNames = new Set(builtinCommandNames().map((name) => `${name}.md`));

  const overrides: typeof sourceFiles = new Map();
  for (const sourceDir of sourceDirs) {
    const extra = readSourceCommands(sourceDir, failures, onFolderError).filter(
      (file) => !copies?.has(file.sourcePath) && !isCanonicalCommandMirror(sourceDir, file.filename, manifest),
    );
    for (const file of extra) {
      if (
        sourceDir === getCommandsDir() &&
        builtinNames.has(file.filename) &&
        isUserModified(file.sourcePath, manifest)
      ) {
        overrides.set(file.filename, { ...file, sourceDir });
      }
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
  for (const [name, file] of overrides) sourceFiles.set(name, file);
  // An unreadable command reserves its name across every source, regardless of precedence.
  for (const path of failures.keys()) sourceFiles.delete(basename(path));

  return [...sourceFiles.values()].map(({ filename, content, sourcePath }) => ({
    filename,
    content,
    sourcePath,
    builtinName: builtinNames.has(filename),
  }));
}

/** Read winning source provenance without changing any deployed file. */
type CommandReadReporter = (error: Error, path: string) => void;

export function getCommandSourceInventory(onError: CommandReadReporter = reportSourceError) {
  const failures: CommandReadErrors = new Map();
  const sources = collectAllSourceCommands(
    getAllCommandSourceDirs(failures),
    true,
    false,
    createContext({ quiet: true }).logger,
    {
      manifest: loadManifest(),
      failures,
    },
  );
  for (const [path, error] of failures) onError(error, path);
  return sources;
}

/** Read the same winning command payloads that sync deploys, without changing source files. */
export function getAllSourceCommands(onError?: CommandReadReporter): SourceFile[] {
  return getCommandSourceInventory(onError);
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
function dropStaleCommandSources(log: Logger, failures: CommandReadErrors): string[] {
  const state = loadState();
  const dirs = state?.commandSourceDirs;
  if (!state || !dirs?.length) return [];
  const kept = dirs.filter(
    (d) =>
      (d.origin === "agentfile" && !!d.agentfile) ||
      commandSourceExists(expandHome(d.path), failures) ||
      failures.has(expandHome(d.path)),
  );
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
  missingOnly?: boolean;
  manifest: Manifest;
  dryRun: boolean;
  prune: boolean;
  log: Logger;
}

function syncNativeCommandSkills(
  sources: Array<{ filename: string; content: string }>,
  options: NativeCommandSkillOptions,
): string[] {
  if (!loadState()?.agents?.some((agent) => agent.name === "codex" && agent.detected)) return [];
  const codex = AGENT_DEFINITIONS.find((agent) => agent.name === "codex");
  if (!codex) return [];
  const skillsDir = expandHome(codex.skillsDir);
  const eligible = options.missingOnly
    ? sources.filter(({ filename }) => isMissingTarget(join(skillsDir, codexCommandSkillName(filename))))
    : sources;
  const changes = syncCodexCommandSkills(eligible, skillsDir, options);
  if (changes.updatedFiles > 0 || changes.prunedFiles > 0) {
    options.log.warn(
      `Codex native command skills: ${options.dryRun ? "would update" : "updated"} ${changes.updatedFiles} files, ${options.dryRun ? "would prune" : "pruned"} ${changes.prunedFiles} files.`,
    );
  }
  return changes.errors ?? [];
}

/** With pruning on, an empty source list still needs the ordinary target diff. */
function skipMissingSources(
  sourceDirs: string[],
  options: NativeCommandSkillOptions,
  sharedManifest: boolean,
  quiet: boolean,
  failures: CommandReadErrors,
): boolean {
  if (sourceDirs.length) return false;
  throwCommandErrors([], failures);
  warnNoCommandsDir(quiet, options.log);
  if (options.prune) return false;
  const errors = syncNativeCommandSkills([], options);
  if (!options.dryRun && !sharedManifest) saveManifest(options.manifest);
  throwCommandErrors([], failures, errors);
  return true;
}

/** Report failed reads, conversions and writes after saving successful work. */
function throwCommandErrors(
  diffs: CommandTargetDiff[],
  failures: CommandReadErrors,
  nativeErrors: string[] = [],
): void {
  const errors = nativeErrors.concat(diffs.flatMap((diff) => diff.errors ?? []));
  if (failures.size) errors.push(`${[...failures.values()].map((e) => e.message).join(" ")} Kept existing copies.`);
  if (errors.length > 0) throw new SyncError("commands", errors.join("\n"));
}

function prepareCommands(
  sourceDirs: string[],
  failures: CommandReadErrors,
  manifest: Manifest,
  log: Logger,
  options?: SyncOptions,
) {
  const { dryRun, quiet, verbose, prune } = resolveCmdSyncOptions(options);
  const copies = dryRun ? new Set<string>() : shippedBuiltinCopies();
  // Failures so far are source lookups. A later file read failure reserves only that name.
  let missingOnly = failures.size > 0;
  const sourceFiles = collectAllSourceCommands(sourceDirs, quiet, verbose, log, {
    manifest,
    failures,
    copies,
    onFolderError: () => {
      missingOnly = true;
    },
  });
  if (failures.size) return { sourceFiles, missingOnly, prune: false, retiredBuiltins: [] };
  removeShippedBuiltinCopies(copies, manifest, quiet, log);
  return { sourceFiles, missingOnly, prune, retiredBuiltins: retiredBuiltinFiles(options) };
}

export async function syncCommands(options?: SyncOptions, ctx?: Partial<Context>): Promise<void> {
  const { quiet, verbose, dryRun, prune: requestedPrune } = resolveCmdSyncOptions(options);
  const log = resolveLogger(ctx, quiet, options?.compact);

  // ── Read phase ──────────────────────────────────────────────────────────
  // A source folder that is gone: drop its state entry, so the prune below removes its commands.
  const failures: CommandReadErrors = new Map();
  if (!dryRun) dropStaleCommandSources(log, failures);
  const sourceDirs = getAllCommandSourceDirs(failures);
  const sharedManifest = ctx?.manifest !== undefined;
  const manifest = resolveManifest(ctx);
  if (skipMissingSources(sourceDirs, { manifest, dryRun, prune: requestedPrune, log }, sharedManifest, quiet, failures))
    return;

  const { sourceFiles, missingOnly, prune, retiredBuiltins } = prepareCommands(
    sourceDirs,
    failures,
    manifest,
    log,
    options,
  );
  const nativeErrors = syncNativeCommandSkills(sourceFiles, { manifest, dryRun, prune, log, missingOnly });
  warnNameClashes("command", commandNameClashes(loadState(), manifest), quiet, log);

  if (!failures.size && sourceFiles.length === 0 && !prune && retiredBuiltins.length === 0) {
    warnNoCommands(quiet, log);
    return;
  }

  const targetInputs = buildTargetInputs(deploymentTargets(), dryRun);

  const diffs = targetInputs.map((target) => {
    const eligible = missingOnly
      ? sourceFiles.filter(({ filename }) =>
          isMissingTarget(join(target.targetDir, remapFilename(filename, target.fileExt))),
        )
      : sourceFiles;
    return computeSingleTargetDiff(target, eligible, { prune, retired: retiredBuiltins });
  });

  // ── Apply phase ─────────────────────────────────────────────────────────
  const label = getSyncLabel(dryRun, sourceFiles.length);
  if (!quiet) log.log(log.bold(`\n${label}\n`));

  refreshCanonicalCommandSources(sourceFiles, { dryRun, prune, manifest, quiet, log, missingOnly });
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
  // Raised last, so the other commands and agents are written and the manifest is saved first.
  throwCommandErrors(diffs, failures, nativeErrors);
  if (!quiet) logCmdSyncSummary(totals, dryRun, log);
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
  const failures: CommandReadErrors = new Map();
  const sourceDirs = getAllCommandSourceDirs(failures);
  if (sourceDirs.length === 0) {
    failures.forEach(reportSourceError);
    console.error(chalk.yellow("No commands directory found."));
    console.log("Run `agentbrew commands init` to set up.");
    return;
  }

  const log = createContext({ quiet: false }).logger;
  const files = collectAllSourceCommands(sourceDirs, false, true, log, { manifest: loadManifest(), failures });
  failures.forEach(reportSourceError);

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
  const targets = deploymentTargets();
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

/**
 * Write a command unless the target holds other content: it can be the only copy the owner has.
 * The lock keeps a second `commands add` from writing between the check and the write.
 */
function writeNewCommand(commandsDir: string, target: string, content: string): boolean {
  const write = (): boolean => {
    if (existsSync(target) && readFileSync(target, "utf-8") !== content) return false;
    writeFileSync(target, content, "utf-8");
    return true;
  };
  let entered = false;
  try {
    return withConfigLock(
      commandsDir,
      () => {
        entered = true;
        return write();
      },
      "the commands folder",
      5000,
    );
  } catch (error) {
    if (entered) throw error;
    const { message, cause } = error as Error;
    if (cause === "busy") throw new Error(`${message} Retry in a moment.`, { cause });
    logSkipped("command-sync/lock", error);
    return write();
  }
}

export async function addCommand(sourcePath: string): Promise<void> {
  const expanded = expandHome(sourcePath);
  if (!existsSync(expanded)) {
    cliError(`File not found: ${expanded}. Check the command file path and retry.`);
    return;
  }

  const commandsDir = getCommandsDir();
  mkdirSync(commandsDir, { recursive: true });

  const fileName = basename(expanded);
  const target = join(commandsDir, fileName);
  const content = readFileSync(expanded, "utf-8");
  if (!writeNewCommand(commandsDir, target, content)) {
    cliError(
      `${fileName} already exists. Kept your command: ${target}. To replace it, move that file aside and retry.`,
    );
    return;
  }

  console.log(`${ICON_SUCCESS} Command added: ${fileName}`);
  console.log("  Run `agentbrew sync --only commands` to deploy to all agents.");
}

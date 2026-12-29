// Pattern: Memento (Gamma et al. 1994, Design Patterns). See VISION.md "Pattern conformance index".
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import chalk from "chalk";
import { sync as atomicWrite } from "write-file-atomic";
import { withCodexConfigLock } from "./core/codex-config-lock.js";
import { logSkipped } from "./core/logger.js";
import { loadManifest } from "./manifest.js";
import { AGENTS_DIR, BACKUPS_DIR, CANONICAL_INSTRUCTIONS_PATH, COMMANDS_DIR, SHARED_RULES_PATH } from "./paths.js";
import { getOrcaCodexHomes } from "./sync/orca-codex-homes.js";
import { AGENT_DEFINITIONS, type AgentConfig } from "./types.js";
import { ICON_SUCCESS } from "./ui/output.js";
import { expandHome } from "./utils.js";

const MAX_CONFIG_SNAPSHOTS = 10;
const SNAPSHOT_PREFIX = "config-snapshot-";
const STAGING_PREFIX = ".config-snapshot-";
const TREE_SUFFIX = "-tree";
const SPLIT_SUFFIX = "-split";

interface ConfigTarget {
  definition?: boolean;
  path: string;
  root: string;
}

type SnapshotLayout = "flat" | "tree" | "split";

function collectDirectoryFiles(dirPath: string, extension: string): string[] {
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath)
    .filter((name) => name.endsWith(extension))
    .map((name) => join(dirPath, name));
}

function collectAgentFiles(dirPath: string, format: AgentConfig["agentsDirFormat"]): string[] {
  if (format !== "subdir") return collectDirectoryFiles(dirPath, format === "codex" ? ".toml" : ".md");
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(dirPath, entry.name, "AGENT.md"));
}

function collectDefinitionTargets(directoryView = (path: string) => path): ConfigTarget[] {
  function directoryTargets(dir: string, collect: (view: string) => string[]): ConfigTarget[] {
    const path = resolve(expandHome(dir));
    const view = directoryView(path);
    return collect(view).map((file) => ({
      path: join(path, relative(view, file)),
      root: dirname(path),
      definition: true,
    }));
  }

  return AGENT_DEFINITIONS.flatMap((agent) => {
    const targets = [
      agent.mcpConfig,
      agent.rulesFile,
      agent.hooksFile,
      agent.modelConfig?.file,
      agent.mcpPermissionsConfig?.file,
    ]
      .filter((path) => path !== undefined)
      .map((file) => {
        const path = resolve(expandHome(file));
        return { path, root: dirname(path) };
      });
    if (agent.commandsDir) {
      targets.push(
        ...directoryTargets(agent.commandsDir, (dir) => collectDirectoryFiles(dir, agent.commandFileExt ?? ".md")),
      );
    }
    if (agent.agentsDir) {
      targets.push(...directoryTargets(agent.agentsDir, (dir) => collectAgentFiles(dir, agent.agentsDirFormat)));
    }
    return targets;
  });
}

function isSafeRelative(path: string): boolean {
  return path !== "" && !isAbsolute(path) && !path.split(sep).includes("..");
}

/** Collect existing agent config files. Multiple sync modules can share a file. */
function collectAgentConfigPaths() {
  const targets = collectDefinitionTargets();
  const configs = new Set(
    [
      ...targets.filter((target) => !target.definition).map(({ path }) => path),
      ...getOrcaCodexHomes().flatMap(({ path }) => [join(path, "config.toml"), join(path, "AGENTS.md")]),
      expandHome(CANONICAL_INSTRUCTIONS_PATH),
      expandHome(SHARED_RULES_PATH),
    ].map((path) => resolve(path)),
  );
  const paths = new Set([
    ...configs,
    ...targets.map(({ path }) => path),
    ...collectDirectoryFiles(expandHome(COMMANDS_DIR), ".md"),
    ...collectDirectoryFiles(expandHome(AGENTS_DIR), ".md"),
  ]);
  const { hashes } = loadManifest();
  return [...paths]
    .filter((path) => existsSync(path) && statSync(path, { throwIfNoEntry: false })?.isFile())
    .map((path) => ({ path, required: configs.has(path) || !!hashes[path] }));
}

function externalSnapshotPath(path: string): string {
  return join("external", relative(parse(path).root, path));
}

function externalRestoreTargets(home: string, snapshotDir: string): Map<string, ConfigTarget> {
  // List entries in the saved config directories so deleted targets can be restored.
  return new Map(
    collectDefinitionTargets((path) => join(snapshotDir, externalSnapshotPath(path)))
      .filter(({ path }) => !isSafeRelative(relative(home, path)))
      .map((target) => [externalSnapshotPath(target.path), target]),
  );
}

function physicalPath(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
  return join(physicalPath(dirname(path)), basename(path));
}

function restoreConfigFile(source: string, { path, root }: ConfigTarget, external: boolean): void {
  const realRoot = physicalPath(root);
  const target = physicalPath(path);
  if (!isSafeRelative(relative(realRoot, target))) throw new Error("Config target leaves its declared root");
  if (external && target !== join(realRoot, relative(root, path))) {
    throw new Error("External config target redirects to a different path");
  }
  const restore = () => {
    const existing = statSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error("Config target is not a regular file");
    mkdirSync(dirname(target), { recursive: true });
    // Replace the file entry so a hard link cannot redirect its contents.
    const mode = existing?.mode ?? statSync(source).mode;
    atomicWrite(target, readFileSync(source), { mode });
  };
  if (basename(path) === "config.toml") withCodexConfigLock(target, restore);
  else restore();
}

function restoreSnapshotFile(
  snapshotDir: string,
  file: string,
  layout: SnapshotLayout,
  home: string,
  externalTargets: Map<string, ConfigTarget> | undefined,
): void {
  const source = join(snapshotDir, file);
  if (layout === "split" && !file.startsWith(`home${sep}`)) {
    const target = externalTargets?.get(file);
    if (!target) throw new Error("External config target is no longer declared");
    restoreConfigFile(source, target, true);
    return;
  }

  let path = file;
  if (layout === "flat") path = file.replace(/__/g, "/");
  if (layout === "split") path = file.slice("home".length + 1);
  if (!isSafeRelative(path)) throw new Error("Invalid snapshot path");
  restoreConfigFile(source, { path: join(home, path), root: home }, false);
}

function snapshotNames(backupDir: string): string[] {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(SNAPSHOT_PREFIX))
    .map((entry) => entry.name)
    .sort();
}

function stageConfig(path: string, required: boolean, stagingDir: string, home: string, hasExternal: boolean): boolean {
  const homePath = relative(home, path);
  const storedPath = isSafeRelative(homePath) ? join(hasExternal ? "home" : "", homePath) : externalSnapshotPath(path);
  const target = join(stagingDir, storedPath);
  try {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(path, target);
    return true;
  } catch (error) {
    if (required) throw error;
    console.warn(`Skipped personal file ${path} in snapshot. Check read access and backup space.`);
    return false;
  }
}

/** Save agent configs before sync, including declared configs outside the home directory. */
export function snapshotAgentConfigs(): string | undefined {
  const home = expandHome("~");
  const paths = collectAgentConfigPaths();
  if (paths.length === 0) return undefined;
  const hasExternal = paths.some(({ path }) => !isSafeRelative(relative(home, path)));

  const backupDir = expandHome(BACKUPS_DIR);
  let stagingDir: string | undefined;
  let snapshotDir: string;
  try {
    mkdirSync(backupDir, { recursive: true });
    stagingDir = mkdtempSync(join(backupDir, STAGING_PREFIX));
    let saved = 0;
    for (const { path, required } of paths) {
      if (stageConfig(path, required, stagingDir, home, hasExternal)) saved++;
    }
    if (!saved) {
      rmSync(stagingDir, { recursive: true, force: true });
      return undefined;
    }

    // Stage outside the snapshot namespace so rollback never reads a partial copy.
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const id = basename(stagingDir).slice(STAGING_PREFIX.length);
    snapshotDir = join(backupDir, `${SNAPSHOT_PREFIX}${timestamp}-${id}${hasExternal ? SPLIT_SUFFIX : TREE_SUFFIX}`);
    renameSync(stagingDir, snapshotDir);
  } catch (error) {
    if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
    if (paths.some(({ required }) => required)) throw error;
    for (const { path } of paths)
      console.warn(`Cannot back up ${path} in ${backupDir}. Check permissions and free space.`);
    return undefined;
  }

  pruneOldSnapshots(backupDir);
  return snapshotDir;
}

/** Restore the latest snapshot. Return false if any file could not be restored. */
export async function rollbackAgentConfigs(): Promise<boolean> {
  const backupDir = expandHome(BACKUPS_DIR);
  const home = expandHome("~");
  let latest: string | undefined;
  let files: string[];
  let layout: SnapshotLayout;
  let externalTargets: Map<string, ConfigTarget> | undefined;
  try {
    latest = snapshotNames(backupDir).at(-1);
    if (!latest) {
      console.error(chalk.yellow("No config snapshots found. Run `agentbrew sync` to create one."));
      return false;
    }
    const snapshotDir = join(backupDir, latest);
    layout = latest.endsWith(SPLIT_SUFFIX) ? "split" : latest.endsWith(TREE_SUFFIX) ? "tree" : "flat";
    files = readdirSync(snapshotDir, { recursive: layout !== "flat", withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(snapshotDir, join(entry.parentPath, entry.name)));
    if (layout === "split") externalTargets = externalRestoreTargets(home, snapshotDir);
  } catch (error) {
    logSkipped("ops/readSnapshot", error);
    console.error(chalk.yellow("Could not read the config snapshot."));
    return false;
  }

  const snapshotDir = join(backupDir, latest);
  let restored = 0;
  for (const file of files) {
    try {
      restoreSnapshotFile(snapshotDir, file, layout, home, externalTargets);
      restored++;
    } catch (error) {
      logSkipped("ops/restoreSnapshot", error);
      console.warn(`  ⚠ Failed to restore: ${file}`);
    }
  }

  if (files.length === 0 || restored !== files.length) {
    console.error(chalk.yellow(`Rollback incomplete. Restored ${restored} of ${files.length} config files.`));
    return false;
  }

  const timestamp = latest.slice(SNAPSHOT_PREFIX.length, SNAPSHOT_PREFIX.length + 19);
  const snapshotTime = timestamp.replace(/T(\d\d)-(\d\d)-(\d\d)$/, " $1:$2:$3");
  console.log(`${ICON_SUCCESS} Restored ${restored} config files from snapshot ${snapshotTime}`);
  console.log(chalk.dim("  Run `agentbrew sync` if you want to re-deploy current state.\n"));
  return true;
}

function pruneOldSnapshots(backupDir: string): void {
  try {
    for (const oldest of snapshotNames(backupDir).slice(0, -MAX_CONFIG_SNAPSHOTS)) {
      rmSync(join(backupDir, oldest), { recursive: true, force: true });
    }
  } catch (error) {
    logSkipped("ops/pruneOldSnapshots", error);
  }
}

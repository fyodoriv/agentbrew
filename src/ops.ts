// Pattern: Memento (Gamma et al. 1994, Design Patterns). See VISION.md "Pattern conformance index".
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import chalk from "chalk";
import { logSkipped } from "./core/logger.js";
import { AGENTS_DIR, BACKUPS_DIR, CANONICAL_INSTRUCTIONS_PATH, COMMANDS_DIR, SHARED_RULES_PATH } from "./paths.js";
import { getOrcaCodexHomes } from "./sync/orca-codex-homes.js";
import { AGENT_DEFINITIONS, type AgentConfig } from "./types.js";
import { ICON_SUCCESS } from "./ui/output.js";
import { expandHome } from "./utils.js";

const MAX_CONFIG_SNAPSHOTS = 10;
const SNAPSHOT_PREFIX = "config-snapshot-";
const STAGING_PREFIX = ".config-snapshot-";
const TREE_SUFFIX = "-tree";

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

function collectAgentDefinitionPaths(): string[] {
  return AGENT_DEFINITIONS.flatMap((agent) => {
    const paths = [
      agent.mcpConfig,
      agent.rulesFile,
      agent.hooksFile,
      agent.modelConfig?.file,
      agent.mcpPermissionsConfig?.file,
    ]
      .filter((path) => path !== undefined)
      .map(expandHome);
    if (agent.commandsDir) {
      paths.push(...collectDirectoryFiles(expandHome(agent.commandsDir), agent.commandFileExt ?? ".md"));
    }
    if (agent.agentsDir) paths.push(...collectAgentFiles(expandHome(agent.agentsDir), agent.agentsDirFormat));
    return paths;
  });
}

function isHomeRelative(path: string): boolean {
  return path !== "" && !isAbsolute(path) && !path.split(sep).includes("..");
}

/** Collect existing agent config files. Multiple sync modules can share a file. */
function collectAgentConfigPaths(home: string): string[] {
  const paths = [
    ...collectAgentDefinitionPaths(),
    ...getOrcaCodexHomes().flatMap(({ path }) => [join(path, "config.toml"), join(path, "AGENTS.md")]),
    expandHome(CANONICAL_INSTRUCTIONS_PATH),
    expandHome(SHARED_RULES_PATH),
    ...collectDirectoryFiles(expandHome(COMMANDS_DIR), ".md"),
    ...collectDirectoryFiles(expandHome(AGENTS_DIR), ".md"),
  ];
  return [...new Set(paths.map((path) => relative(home, path)))].filter(
    (path) =>
      isHomeRelative(path) &&
      existsSync(join(home, path)) &&
      statSync(join(home, path), { throwIfNoEntry: false })?.isFile(),
  );
}

function snapshotNames(backupDir: string): string[] {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(SNAPSHOT_PREFIX))
    .map((entry) => entry.name)
    .sort();
}

/** Save an agent config snapshot with paths relative to the home directory. */
export function snapshotAgentConfigs(): string | undefined {
  const home = expandHome("~");
  const paths = collectAgentConfigPaths(home);
  if (paths.length === 0) return undefined;

  const backupDir = expandHome(BACKUPS_DIR);
  mkdirSync(backupDir, { recursive: true });
  const stagingDir = mkdtempSync(join(backupDir, STAGING_PREFIX));
  let snapshotDir: string;
  try {
    for (const path of paths) {
      const target = join(stagingDir, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(home, path), target);
    }

    // Stage outside the snapshot namespace so rollback never reads a partial copy.
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const id = basename(stagingDir).slice(STAGING_PREFIX.length);
    snapshotDir = join(backupDir, `${SNAPSHOT_PREFIX}${timestamp}-${id}${TREE_SUFFIX}`);
    renameSync(stagingDir, snapshotDir);
  } catch (error) {
    logSkipped("ops/snapshotAgentConfigs", error);
    rmSync(stagingDir, { recursive: true, force: true });
    return undefined;
  }

  pruneOldSnapshots(backupDir);
  return snapshotDir;
}

/** Restore the latest tree or legacy flat snapshot. Return false if any file could not be restored. */
export async function rollbackAgentConfigs(): Promise<boolean> {
  const backupDir = expandHome(BACKUPS_DIR);
  const home = expandHome("~");
  let latest: string | undefined;
  let files: string[];
  try {
    latest = snapshotNames(backupDir).at(-1);
    if (!latest) {
      console.error(chalk.yellow("No config snapshots found. Run `agentbrew sync` to create one."));
      return false;
    }
    const snapshotDir = join(backupDir, latest);
    files = readdirSync(snapshotDir, { recursive: latest.endsWith(TREE_SUFFIX), withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(snapshotDir, join(entry.parentPath, entry.name)));
  } catch (error) {
    logSkipped("ops/readSnapshot", error);
    console.error(chalk.yellow("Could not read the config snapshot."));
    return false;
  }

  const snapshotDir = join(backupDir, latest);
  let restored = 0;
  for (const file of files) {
    const path = latest.endsWith(TREE_SUFFIX) ? file : file.replace(/__/g, "/");
    const target = join(home, path);
    try {
      if (!isHomeRelative(path)) throw new Error("Invalid snapshot path");
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(snapshotDir, file), target);
      restored++;
    } catch (error) {
      logSkipped("ops/restoreSnapshot", error);
      console.warn(`  ⚠ Failed to restore: ${path}`);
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

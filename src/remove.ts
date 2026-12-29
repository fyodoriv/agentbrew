import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { ExitPromptError } from "@inquirer/core";
import { confirm } from "@inquirer/prompts";
import chalk from "chalk";
import { removeSource } from "./add-source.js";
import {
  AGENTFILE_NAMES,
  getConfigServers,
  getStateSources,
  globalAgentfileDir,
  loadAgentfile,
  removeFromAgentfile,
  removeFromProject,
} from "./agentfile.js";
import { readClaudePluginRecords, removeClaudePlugin } from "./catalog/claude-plugin.js";
import { removeRuleFromSharedRules } from "./catalog/install-other.js";
import { loadCatalog } from "./catalog/types.js";
import { clean, detectItemTypes } from "./clean.js";
import { isManagedCopy, isOneFolderName } from "./core/folder-name.js";
import { setSetting } from "./settings.js";
import { projectSkillRelativePath } from "./skills/copy-skill-directory.js";
import { requireState, saveState } from "./state.js";
import { formatSuggestion } from "./suggest.js";
import { builtinCommandNames, userOverridesBuiltin } from "./sync/builtin-commands.js";
import { removeMcpServer } from "./sync/mcp-sync.js";

type ItemType = "mcp" | "source" | "skill" | "command" | "command-source" | "rule" | "claude-plugin";

const TYPE_LABELS: Record<ItemType, string> = {
  mcp: "MCP server",
  source: "source",
  skill: "skill",
  command: "command",
  "command-source": "command source",
  rule: "rule",
  "claude-plugin": "Claude Code plugin",
};

interface ResolvedItem {
  type: ItemType;
  name: string;
}

interface RemoveOptions {
  dryRun?: boolean;
  yes?: boolean;
}

/** Find what type of item `name` matches — checks MCP servers, sources, then deployed skills/commands/rules. */
function resolveItem(name: string): ResolvedItem | "ambiguous-path" | undefined {
  const state = requireState();
  if (!state) return undefined;

  const servers = getConfigServers();
  const mcpMatch = servers.find((s) => s.name === name);
  const sources = getStateSources(state);
  // A source read from the Agentfile can retain a trailing separator.
  const localPath = name.startsWith("./") || isAbsolute(name) ? resolve(name) : undefined;
  const sourceMatch =
    sources.find((s) => s.url === name) ??
    (localPath ? sources.find((s) => isAbsolute(s.url) && resolve(s.url) === localPath) : undefined);
  const commandSourceMatch = state.commandSourceDirs?.some((source) => source.path === name);
  if (commandSourceMatch && (mcpMatch || sourceMatch)) return "ambiguous-path";
  if (mcpMatch) return { type: "mcp", name: mcpMatch.name };
  if (sourceMatch) return { type: "source", name: sourceMatch.url };
  if (commandSourceMatch) return { type: "command-source", name };

  const cleanTypes = detectItemTypes(name);
  if (cleanTypes.includes("skill")) return { type: "skill", name };
  if (cleanTypes.includes("command")) return { type: "command", name };

  // Catalog rules ship via shared-rules.md — auto-detect to mirror how `remove`
  // already dispatches to MCP servers, sources, skills, and commands.
  const catalog = loadCatalog();
  if (catalog.rules.some((r) => r.name === name)) return { type: "rule", name };

  // Last, so a plugin never shadows an MCP server, source, skill, or rule of the same name.
  if (readClaudePluginRecords().some((r) => r.name === name)) return { type: "claude-plugin", name };

  return undefined;
}

/** Prompt user to confirm a destructive action, respecting --yes and handling Ctrl+C. */
async function confirmRemoval(label: string, name: string): Promise<boolean> {
  try {
    return await confirm({
      message: `Remove ${label} ${chalk.cyan(name)}?`,
      default: false,
    });
  } catch (error) {
    if (error instanceof ExitPromptError) {
      console.log(chalk.dim("\n  Cancelled.\n"));
      return false;
    }
    throw error;
  }
}

function showNotFound(name: string): void {
  const state = requireState();
  const catalog = loadCatalog();
  const candidates = [
    ...getConfigServers().map((s) => s.name),
    ...(state?.sources ?? []).map((s) => s.url),
    ...(state?.commandSourceDirs ?? []).map((source) => source.path),
    ...catalog.rules.map((r) => r.name),
  ];
  console.error(chalk.red(`'${name}' not found as an MCP server, source, skill, command, command source, or rule.`));
  const suggestion = formatSuggestion(name, candidates);
  if (suggestion) {
    console.log(suggestion);
  } else {
    console.log(chalk.dim("  Use `agentbrew status` to see what's registered."));
  }
  process.exitCode = 1;
}

function showDryRun(resolved: ResolvedItem): void {
  const icon = chalk.blue("~");
  console.log(chalk.bold("\nDry run — remove\n"));
  console.log(`  ${icon} Would remove ${TYPE_LABELS[resolved.type]} ${chalk.cyan(resolved.name)}`);
  if (resolved.type === "mcp") {
    const state = requireState();
    const agents = state?.agents.filter((a) => a.detected && a.mcpConfig) ?? [];
    if (agents.length > 0) {
      console.log(chalk.dim(`  Would remove from ${agents.length} agent config(s)`));
    }
  }
  console.log();
}

async function executeRemoval(resolved: ResolvedItem, dryRun: boolean): Promise<ItemType | undefined> {
  if (resolved.type === "command-source" && !checkCommandSourceDeclaration(resolved.name)) return;
  if (dryRun) {
    showDryRun(resolved);
    return;
  }

  switch (resolved.type) {
    case "mcp":
      await removeMcpServer(resolved.name);
      break;
    case "source":
      if (!(await removeSource(resolved.name))) {
        process.exitCode = 1;
        return;
      }
      break;
    case "skill":
      await clean(resolved.name, { type: "skill", yes: true });
      break;
    case "command":
      turnOffIfBuiltin(resolved.name);
      dropCommandSource(resolved.name);
      await clean(resolved.name, { type: "command", yes: true });
      break;
    case "command-source":
      dropCommandSource(resolved.name, "path");
      break;
    case "rule":
      reportRuleRemoval(resolved.name);
      break;
    case "claude-plugin":
      try {
        removeClaudePlugin(resolved.name);
        console.log(chalk.green(`  Removed Claude Code plugin ${resolved.name}`));
      } catch (error) {
        console.error(chalk.red(`  ✗ ${error instanceof Error ? error.message : String(error)}`));
        process.exitCode = 1;
      }
      break;
  }
  return resolved.type;
}

function readCommandSourceAgentfile(directory: string) {
  const hasAgentfile = AGENTFILE_NAMES.some((name) => lstatSync(join(directory, name), { throwIfNoEntry: false }));
  if (!hasAgentfile) return undefined;
  const agentfile = loadAgentfile(directory);
  if (!agentfile) throw new Error("Agentfile unavailable");
  return agentfile;
}

function checkCommandSourceDeclaration(path: string): boolean {
  const state = requireState();
  const matchingSources = state?.commandSourceDirs?.filter((source) => source.path === path);
  if (!matchingSources?.length) return false;

  const directories = new Set([
    globalAgentfileDir(),
    process.cwd(),
    ...matchingSources.flatMap((source) => (source.agentfile ? [source.agentfile] : [])),
  ]);
  for (const directory of directories) {
    try {
      const agentfile = readCommandSourceAgentfile(directory);
      if (
        !agentfile?.commands?.some((declared) => (isAbsolute(declared) ? declared : join(directory, declared)) === path)
      ) {
        continue;
      }
      console.error(chalk.red(`  Remove the commands entry for ${path} from the Agentfile in ${directory} first.`));
    } catch {
      console.error(chalk.red(`  Could not verify the Agentfile in ${directory}.`));
    }
    process.exitCode = 1;
    return false;
  }
  return true;
}

/**
 * A built-in command (/agentbrew) comes back on every sync, so removing one
 * turns built-in commands off first; `config set builtinCommands on` undoes it.
 */
function turnOffIfBuiltin(name: string): void {
  if (!builtinCommandNames().includes(name.replace(/\.md$/, ""))) return;
  // Removing the user's own override brings the built-in back; built-ins stay on.
  if (userOverridesBuiltin(name)) {
    console.log(chalk.dim(`  Removing your own ${name}; the built-in one comes back on the next sync.`));
    return;
  }
  const result = setSetting("builtinCommands", "off");
  if (result.ok) {
    console.log(
      chalk.dim(`  ${name} is built in: built-in commands are now off (undo: agentbrew config set builtinCommands on)`),
    );
  }
}

/** Unregister a command source so sync stops deploying its commands. */
function dropCommandSource(name: string, field: "label" | "path" = "label"): void {
  const state = requireState();
  const dirs = state?.commandSourceDirs;
  if (!state || !dirs?.some((dir) => dir[field] === name)) return;
  state.commandSourceDirs = dirs.filter((dir) => dir[field] !== name);
  saveState(state);
  console.log(chalk.green(`  Dropped command source ${name}`));
}

/** Print the result of a rule removal in the same shape the `rules remove` subcommand uses. */
function reportRuleRemoval(name: string): void {
  const status = removeRuleFromSharedRules(name);
  if (status === "removed") {
    console.log(chalk.green(`✓ ${name} — removed from shared-rules.md`));
    console.log(chalk.dim("  Run `agentbrew sync` to propagate the change to all agents."));
  } else if (status === "not-installed") {
    console.log(chalk.dim(`  ${name} — not installed (no marker found)`));
  } else {
    console.log(chalk.dim("  No shared-rules.md found — nothing to remove"));
  }
}

/** `remove --project`: the Agentfile of this folder, and nothing global. */
export async function removeProjectItem(name: string, options?: RemoveOptions): Promise<void> {
  const directory = process.cwd();
  // A project skill loses files too, so ask as the global `remove` does.
  const copy = projectSkillRelativePath(name);
  const losesFiles =
    isOneFolderName(name) &&
    existsSync(join(directory, copy)) &&
    isManagedCopy(directory, copy) &&
    !removeFromAgentfile(directory, name, "mcp", true) &&
    removeFromAgentfile(directory, name, "skills", true);
  if (losesFiles && !options?.dryRun && !options?.yes) {
    if (!(await confirmRemoval("project skill", name))) return;
  }
  if (removeFromProject(directory, name, { dryRun: options?.dryRun })) return;
  console.error(chalk.red(`'${name}' not found in the project Agentfile.`));
  process.exitCode = 1;
}

/** Unified remove — auto-detects MCP server, source, skill, command, or catalog rule and removes it. */
export async function remove(name: string, options?: RemoveOptions): Promise<ItemType | undefined> {
  const resolved = resolveItem(name);

  if (resolved === "ambiguous-path") {
    console.error(
      chalk.red(`  ${name} matches more than one registration. Run agentbrew status --verbose to inspect them.`),
    );
    process.exitCode = 1;
    return;
  }
  if (!resolved) {
    showNotFound(name);
    return;
  }

  if (!options?.dryRun && !options?.yes) {
    const confirmed = await confirmRemoval(TYPE_LABELS[resolved.type], resolved.name);
    if (!confirmed) return;
  }

  return executeRemoval(resolved, options?.dryRun ?? false);
}

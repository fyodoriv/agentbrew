import { existsSync, lstatSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { ExitPromptError } from "@inquirer/core";
import { confirm } from "@inquirer/prompts";
import chalk from "chalk";
import { getStateSources } from "./agentfile.js";
import { addSkillOffToAgentfile, globalAgentfileDir } from "./agentfile-mutate.js";
import { isOneFolderName } from "./core/folder-name.js";
import { logSkipped } from "./core/logger.js";
import { loadManifest, removeFromManifest, saveManifest } from "./manifest.js";
import { COMMANDS_DIR, INSTALLED_SKILLS_DIR } from "./paths.js";
import { loadState, saveState } from "./state.js";
import { formatSuggestion } from "./suggest.js";
import { isUnchangedOwnedCommand } from "./sync/command-source-files.js";
import { AGENT_DEFINITIONS } from "./types.js";
import { ICON_SUCCESS } from "./ui/output.js";
import { expandHome } from "./utils.js";

type CleanItemType = "skill" | "command" | "all";

interface CleanOptions {
  type?: CleanItemType;
  dryRun?: boolean;
  yes?: boolean;
}

interface CleanResult {
  skillsRemoved: number;
  commandsRemoved: number;
  sourceRemoved: boolean;
  /** Folders with the skill's name that agentbrew did not make. */
  keptFolders?: string[];
  /** Command files with this name that are not an unchanged copy from agentbrew. */
  keptFiles?: string[];
  /** A built-in skill that `skillsOff:` now keeps off. */
  turnedOff?: boolean;
}

function getCommandsSourceDir(): string {
  return expandHome(COMMANDS_DIR);
}

function getSkillPluginsDir(): string {
  const agentBrewDir = process.env.AGENTBREW_DIR ?? resolve(join(import.meta.dirname, ".."));
  return join(agentBrewDir, "skill-plugins", "dev");
}

/** agentbrew deploys links, and older versions made folders marked `.agentbrew-filtered`. */
function removeDeployedSkill(path: string, dryRun: boolean): "removed" | "kept" | "none" {
  if (!existsSync(path)) return "none";
  try {
    const stat = lstatSync(path);
    if (!stat.isSymbolicLink()) {
      if (!stat.isDirectory()) return "none";
      if (!existsSync(join(path, ".agentbrew-filtered"))) return "kept";
    }
    if (!dryRun) {
      if (stat.isSymbolicLink()) unlinkSync(path);
      else rmSync(path, { recursive: true });
    }
    return "removed";
  } catch (e) {
    logSkipped("clean/rmSync", e);
    // permission error or race — skip
    return "none";
  }
}

/** Remove a skill from all agent skill directories. Folders agentbrew did not make stay, in `kept`. */
function cleanSkillFromAgents(name: string, dryRun: boolean): { removed: number; kept: string[] } {
  let removed = 0;
  const kept = new Set<string>();

  for (const agent of AGENT_DEFINITIONS) {
    const skillPath = join(expandHome(agent.skillsDir), name);
    const outcome = removeDeployedSkill(skillPath, dryRun);
    if (outcome === "removed") removed++;
    if (outcome === "kept") kept.add(skillPath);
  }

  return { removed, kept: [...kept] };
}

function reportKeptFolder(path: string): void {
  let holds = "";
  try {
    const entries = readdirSync(path).sort();
    const more = entries.length > 3 ? ", …" : "";
    if (entries.length > 0) holds = ` (${entries.slice(0, 3).join(", ")}${more})`;
  } catch (e) {
    logSkipped("clean/readdirSync", e);
  }
  console.log(
    `  ! Kept your folder ${path}${holds}. agentbrew did not make it. Delete it yourself if you want it gone.`,
  );
}

/** Remove a command .md file from all agent command directories. */
function cleanCommandFromAgents(
  name: string,
  dryRun: boolean,
  manifest: ReturnType<typeof loadManifest>,
): { removed: number; kept: string[] } {
  let removed = 0;
  const kept: string[] = [];
  const fileName = name.endsWith(".md") ? name : `${name}.md`;

  for (const agent of AGENT_DEFINITIONS) {
    if (!agent.commandsDir) continue;
    const commandsDir = expandHome(agent.commandsDir);
    const commandPath = join(commandsDir, fileName);

    if (!existsSync(commandPath)) continue;
    if (!isUnchangedOwnedCommand(commandPath, manifest)) {
      kept.push(commandPath);
      continue;
    }

    try {
      if (!dryRun) {
        unlinkSync(commandPath);
        removeFromManifest(commandPath, manifest);
      }
      removed++;
    } catch (e) {
      logSkipped("clean/removeFromManifest", e);
      // permission error or race — skip
    }
  }

  return { removed, kept };
}

/**
 * A folder in `skill-plugins/dev` belongs to agentbrew itself: a file of the npm
 * package, or a tracked folder of a checkout. It stays on disk. The skill is
 * turned off for this machine instead, through `skillsOff:`.
 */
function turnOffBuiltInSkill(name: string, dryRun: boolean): boolean {
  if (!existsSync(join(getSkillPluginsDir(), name))) return false;
  const stays = `'${name}' ships with agentbrew, so its folder stays.`;
  if (dryRun) {
    console.log(`  ${chalk.blue("~")} ${stays} Would add it to skillsOff in your global Agentfile.`);
    return true;
  }
  const file = addSkillOffToAgentfile(globalAgentfileDir(), name);
  if (file) console.log(`  ${ICON_SUCCESS} ${stays} Turned it off in skillsOff: ${file}`);
  else console.warn(`  ${stays} Could not edit your global Agentfile: add ${name} under skillsOff: in it.`);
  return file !== undefined;
}

/** Remove a skill from the installed-skills staging directory. */
function cleanInstalledSkill(name: string, dryRun: boolean): boolean {
  const stagingDir = expandHome(INSTALLED_SKILLS_DIR);
  const skillDir = join(stagingDir, name);
  if (!existsSync(skillDir)) return false;

  if (!dryRun) {
    rmSync(skillDir, { recursive: true });
  }
  return true;
}

/** Remove a skill from skillsInstalled in all source entries in state.yaml. */
function removeFromSourceState(name: string, dryRun: boolean): number {
  if (dryRun) return 0;
  const state = loadState();
  if (!state) return 0;

  let removedCount = 0;
  for (const source of getStateSources(state)) {
    const index = source.skillsInstalled.indexOf(name);
    if (index !== -1) {
      source.skillsInstalled.splice(index, 1);
      removedCount++;
    }
  }

  if (removedCount > 0) {
    saveState(state);
  }
  return removedCount;
}

/** Remove a command from the commands source directory. */
function cleanCommandSource(name: string, dryRun: boolean, manifest: ReturnType<typeof loadManifest>): boolean {
  const fileName = name.endsWith(".md") ? name : `${name}.md`;
  const commandPath = join(getCommandsSourceDir(), fileName);
  if (!existsSync(commandPath)) return false;

  if (!dryRun) {
    unlinkSync(commandPath);
    removeFromManifest(commandPath, manifest);
  }
  return true;
}

/** True when any source in state.yaml still lists `name` in skillsInstalled. */
function isSkillInSourceState(name: string): boolean {
  const state = loadState();
  if (!state) return false;
  return getStateSources(state).some((source) => source.skillsInstalled.includes(name));
}

/** Auto-detect whether a name matches a skill, command, or both. */
export function detectItemTypes(name: string): CleanItemType[] {
  if (!isOneFolderName(name)) return [];
  const types: CleanItemType[] = [];
  const fileName = name.endsWith(".md") ? name : `${name}.md`;

  // Check if it's a skill: in any agent's skills dir, the source, the staging
  // dir, or still listed in state. The state check lets `remove` clear an
  // entry whose folders are already gone; otherwise `sync --pull` re-installs it.
  const isSkill =
    existsSync(join(getSkillPluginsDir(), name)) ||
    existsSync(join(expandHome(INSTALLED_SKILLS_DIR), name)) ||
    AGENT_DEFINITIONS.some((a) => existsSync(join(expandHome(a.skillsDir), name))) ||
    isSkillInSourceState(name);

  // Check if it's a command (exists in any agent's commands dir or source)
  const isCommand =
    existsSync(join(getCommandsSourceDir(), fileName)) ||
    AGENT_DEFINITIONS.some((a) => a.commandsDir && existsSync(join(expandHome(a.commandsDir), fileName)));

  if (isSkill) types.push("skill");
  if (isCommand) types.push("command");
  return types;
}

/** Suggest alternatives when no match is found. */
function suggestCleanAlternatives(name: string): void {
  const allSkills = AGENT_DEFINITIONS.flatMap((a) => {
    const dir = expandHome(a.skillsDir);
    try {
      return readdirSync(dir);
    } catch (e) {
      logSkipped("clean/readdirSync", e);
      return [];
    }
  });
  const allCommands = AGENT_DEFINITIONS.flatMap((a) => {
    if (!a.commandsDir) return [];
    const dir = expandHome(a.commandsDir);
    try {
      return readdirSync(dir).map((f) => f.replace(/\.md$/, ""));
    } catch (e) {
      logSkipped("clean/readdirSync", e);
      return [];
    }
  });
  const candidates = [...new Set([...allSkills, ...allCommands])];
  console.error(chalk.red(`'${name}' not found as a skill or command in any agent.`));
  const suggestion = formatSuggestion(name, candidates);
  if (suggestion) {
    console.log(suggestion);
  } else {
    console.log(chalk.dim("  Run `agentbrew status --verbose` to see what's deployed."));
  }
}

/** Remove a skill from all agents and print result. */
function cleanSkill(name: string, dryRun: boolean, result: CleanResult): void {
  const { removed: agentCount, kept } = cleanSkillFromAgents(name, dryRun);
  const turnedOff = turnOffBuiltInSkill(name, dryRun);
  const stagingRemoved = cleanInstalledSkill(name, dryRun);
  const stateSourcesUpdated = removeFromSourceState(name, dryRun);

  if (agentCount > 0 || stagingRemoved) {
    const parts: string[] = [];
    if (agentCount > 0) parts.push(`${agentCount} agent(s)`);
    if (stagingRemoved) parts.push("staging");
    if (stateSourcesUpdated > 0) parts.push(`${stateSourcesUpdated} source state(s)`);
    const icon = dryRun ? chalk.blue("~") : ICON_SUCCESS;
    const verb = dryRun ? "would remove" : "removed";
    console.log(`  ${icon} Skill '${name}' — ${verb} from ${parts.join(" + ")}`);
  }

  // A skills folder can link to the staging dir, which is gone by now.
  result.keptFolders = kept.filter((path) => existsSync(path));
  for (const path of result.keptFolders) reportKeptFolder(path);

  result.skillsRemoved = agentCount;
  result.sourceRemoved = result.sourceRemoved || stagingRemoved;
  result.turnedOff = turnedOff;
}

/** Why `clean` leaves this command file. */
function keptReason(path: string, manifest: ReturnType<typeof loadManifest>): string {
  if (lstatSync(path).isSymbolicLink()) return "It is a link";
  return manifest.hashes[path] ? "It differs from what agentbrew wrote" : "agentbrew has no record of writing it";
}

/** Remove a command from all agents and print result. */
function cleanCommand(
  name: string,
  dryRun: boolean,
  manifest: ReturnType<typeof loadManifest>,
  result: CleanResult,
): void {
  const { removed: agentCount, kept } = cleanCommandFromAgents(name, dryRun, manifest);
  result.keptFiles = kept;
  for (const path of kept) {
    console.log(`  ! Kept your file ${path}. ${keptReason(path, manifest)}. Delete it yourself if you want it gone.`);
  }
  const sourceRemoved = cleanCommandSource(name, dryRun, manifest);

  if (agentCount > 0 || sourceRemoved) {
    const parts: string[] = [];
    if (agentCount > 0) parts.push(`${agentCount} agent(s)`);
    if (sourceRemoved) parts.push("source");
    const icon = dryRun ? chalk.blue("~") : ICON_SUCCESS;
    const verb = dryRun ? "would remove" : "removed";
    console.log(`  ${icon} Command '${name}' — ${verb} from ${parts.join(" + ")}`);
  }

  result.commandsRemoved = agentCount;
  result.sourceRemoved = result.sourceRemoved || sourceRemoved;
}

/** Prompt user for confirmation. Returns false if cancelled. */
async function confirmClean(types: CleanItemType[], name: string): Promise<boolean> {
  try {
    return await confirm({
      message: `Remove ${types.join(" + ")} ${chalk.cyan(name)} from all agents?`,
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

/** Resolve which types to clean. Returns empty array if nothing found. */
function resolveCleanTypes(name: string, options?: CleanOptions): CleanItemType[] {
  if (options?.type && options.type !== "all") {
    return isOneFolderName(name) ? [options.type] : [];
  }
  return detectItemTypes(name);
}

/** Print final summary after cleaning. */
function printCleanSummary(result: CleanResult, dryRun: boolean): void {
  const total = result.skillsRemoved + result.commandsRemoved + (result.sourceRemoved || result.turnedOff ? 1 : 0);
  if (total > 0) {
    const verb = dryRun ? "Would remove" : "Done.";
    console.log(chalk.bold(`\n${verb}`), `${total} item(s) cleaned.\n`);
  } else {
    const kept = (result.keptFolders?.length ?? 0) + (result.keptFiles?.length ?? 0);
    const nothing = kept > 0 ? "Nothing was removed." : "Nothing found to clean.";
    console.log(chalk.dim(`\n  ${nothing}\n`));
  }
}

export async function clean(name: string, options?: CleanOptions): Promise<CleanResult> {
  const dryRun = options?.dryRun ?? false;
  const manifest = loadManifest();
  const result: CleanResult = { skillsRemoved: 0, commandsRemoved: 0, sourceRemoved: false };

  const types = resolveCleanTypes(name, options);

  if (types.length === 0) {
    suggestCleanAlternatives(name);
    return result;
  }

  console.log(chalk.bold(`\n${dryRun ? "Dry run — clean" : "Cleaning"} '${name}'...\n`));

  if (!dryRun && !(options?.yes ?? false)) {
    if (!(await confirmClean(types, name))) return result;
  }

  if (types.includes("skill")) cleanSkill(name, dryRun, result);
  if (types.includes("command")) cleanCommand(name, dryRun, manifest, result);

  if (!dryRun) saveManifest(manifest);
  printCleanSummary(result, dryRun);

  return result;
}

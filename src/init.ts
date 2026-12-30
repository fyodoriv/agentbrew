import chalk from "chalk";
import { generateAgentfile, globalAgentfileDir, writeAgentfile } from "./agentfile.js";
import { withAgentfileLock } from "./agentfile-edit.js";
import { setExclusionOwners } from "./agentfile-exclusions.js";
import { findAgentfilePath } from "./agentfile-mutate.js";
import { isLiveOwner } from "./agentfile-owners.js";
import { detectAgents, discoverAllSkills } from "./agents.js";
import { install } from "./catalog/install.js";
import { checkHookPrerequisites } from "./core/agent-runtime.js";
import { redactArgs } from "./core/secret-detector.js";
import { fetchSources } from "./fetch-sources.js";
import { discoverMcpServers } from "./mcp/mcp.js";
import { autoRepairOptedOut } from "./settings.js";
import { installShellHook, isShellHookInstalled } from "./shell-hook.js";
import {
  defaultState,
  getStatePath,
  invalidateState,
  isStateDamaged,
  loadState,
  moveDamagedStateAside,
  saveState,
} from "./state.js";
import { applySchemaMigrations, printMigrationHints } from "./state-migrations.js";
import { installAutoSync, isAutoSyncInstalled } from "./sync/auto-sync.js";
import { autoSync } from "./sync-runner.js";
import type { AgentBrewState, AgentConfig, McpServer, SkillInfo } from "./types.js";
import { ICON_SUCCESS, ICON_WARNING } from "./ui/output.js";
import { checkGitAvailable, checkPathConflicts } from "./utils.js";

interface InitResult {
  agents: AgentConfig[];
  detectedAgents: AgentConfig[];
  skills: Map<string, SkillInfo>;
  mcpServers: McpServer[];
}

/**
 * What `init` does with each state.yaml key. `rebuild` keys come from
 * detection and defaults; `keep` keys are user or sync choices copied from
 * the previous state. The `Record` type makes a new state key fail the
 * typecheck until it is listed here, so init cannot drop it by accident.
 */
const STATE_KEYS_ON_INIT: Record<keyof AgentBrewState, "rebuild" | "keep"> = {
  schemaVersion: "rebuild",
  agents: "rebuild",
  mcpServers: "rebuild", // merged with the previous list above
  catalogVersion: "rebuild",
  sources: "keep",
  declinedMcpServers: "keep",
  agentfileSkills: "keep",
  skillsOff: "keep",
  agentfileRuleOwners: "keep",
  agentfileRuleHashes: "keep",
  agentfileRuleSources: "keep",
  skillSourceDirs: "keep",
  agentSourceDirs: "keep",
  workSteps: "keep",
  commandSourceDirs: "keep",
  hooks: "keep",
  externalMcpServers: "keep",
  memory: "keep",
  organization: "keep",
  skillInstallMode: "keep",
  claudePermissions: "keep",
  autoRepair: "keep",
  scheduledRepairQueue: "keep",
  workMachinePickup: "keep",
  workMachinePickupWorkers: "keep",
  stuckWorkingMinutes: "keep",
  stuckBackgroundMinutes: "keep",
  stuckQueuedMinutes: "keep",
  stuckMaxAgeDays: "keep",
  builtinCommands: "keep",
  agentBoard: "keep",
  agentBoardPrivateDirs: "keep",
  hookDispatcher: "keep",
  plannerModel: "keep",
  plannerEffort: "keep",
  implementerModel: "keep",
  implementerEffort: "keep",
  implementerAgents: "keep",
  defaultModel: "keep",
  defaultEffort: "keep",
  modelOverrides: "keep",
  aiderReadSkills: "keep",
};

function detectAndSave(previousState?: AgentBrewState): InitResult | undefined {
  checkHookPrerequisites();
  const agents = detectAgents();
  const detectedAgents = agents.filter((a) => a.detected);

  if (detectedAgents.length === 0) {
    console.log(chalk.yellow("No AI coding agents detected."));
    console.log("Install at least one agent (Claude Code, Codex, Gemini CLI, etc.) and try again.");
    return undefined;
  }

  // Check git availability before persisting state — if git is missing, we must
  // not save state that makes subsequent `init` think it's already initialized.
  if (!checkGitAvailable()) {
    process.exitCode = 1;
    return undefined;
  }

  // Warn about stale PATH binaries that shadow the Node.js CLI
  const conflicts = checkPathConflicts();
  if (conflicts.length > 0) {
    console.log(chalk.bold("\nPATH conflict detected:\n"));
    for (const p of conflicts) {
      console.log(`  ${ICON_WARNING} ${p} is not a Node.js binary and may shadow agentbrew`);
    }
    console.log(chalk.dim(`\n  Remove the conflicting file(s) so the npm-installed CLI takes priority.\n`));
  }

  console.log(chalk.bold("\nDetecting agents...\n"));
  for (const agent of detectedAgents) {
    console.log(`  ${ICON_SUCCESS} ${agent.name}`);
  }

  console.log(chalk.bold("\nDiscovering existing config...\n"));
  const skills = discoverAllSkills(detectedAgents);
  const discoveredServers = discoverMcpServers(detectedAgents);

  console.log(`  Skills: ${chalk.bold(String(skills.size))} unique across ${detectedAgents.length} agents`);
  console.log(`  MCP servers: ${chalk.bold(String(discoveredServers.length))} unique`);

  const state = defaultState();
  // Strip non-serializable fields (commandTransform is a function) before persisting
  state.agents = agents.map(({ commandTransform, ...agent }) => {
    const previous = previousState?.agents.find((entry) => entry.name === agent.name);
    const owners = previous?.excludedByAgentfiles?.filter((file) => isLiveOwner(file));
    if (owners?.length) setExclusionOwners(agent, owners);
    return agent;
  });

  // Merge discovered MCP servers with any existing user-added servers
  const existingServers = previousState?.mcpServers ?? [];
  const discoveredNames = new Set(discoveredServers.map((s) => s.name));
  const preservedServers = existingServers.filter((s) => !discoveredNames.has(s.name));
  // A deployed project override is a copy. Its owners and personal fallback live in state.
  const owned = new Map(existingServers.filter((s) => s.declaredBy?.length).map((s) => [s.name, s]));
  state.mcpServers = [...discoveredServers.map((s) => owned.get(s.name) ?? s), ...preservedServers];

  // Preserve user configuration that detection doesn't touch
  if (previousState) {
    for (const key of Object.keys(STATE_KEYS_ON_INIT) as Array<keyof AgentBrewState>) {
      if (STATE_KEYS_ON_INIT[key] === "keep" && previousState[key] !== undefined) {
        (state as unknown as Record<string, unknown>)[key] = previousState[key];
      }
    }
  }

  // One-time migration hints fire when an upgraded user runs init/sync against
  // a state.yaml that still carries removed fields. Each removed field is
  // dropped on this save — saveState serialises the typed state only, so any
  // field TypeScript doesn't know about disappears from disk. See
  // `src/state-migrations.ts` for the registry and how to add a new migration.
  printMigrationHints(applySchemaMigrations(previousState));

  // A failed save has printed its reason. Do not go on and report it as saved.
  if (saveState(state) === false) return undefined;

  return { agents, detectedAgents, skills, mcpServers: state.mcpServers };
}

/** Install the recommended set. A failure sets the exit code, so clear it first to see only this step's. */
async function recommendedInstallFailed(): Promise<boolean> {
  console.log(chalk.bold("\nInstalling recommended skills + MCP servers...\n"));
  const priorExitCode = process.exitCode;
  process.exitCode = undefined;
  await install(undefined, { recommended: true });
  const failed = Number(process.exitCode ?? 0) !== 0;
  process.exitCode = failed ? 1 : priorExitCode;
  return failed;
}

type InitSummaryOptions = { skipInstall?: boolean; skipSync?: boolean; installFailed?: boolean; syncFailed?: boolean };

/** Name the next commands, or say that the setup is done. */
function printInitNextSteps(options: InitSummaryOptions = {}): void {
  const { skipInstall = false, skipSync = false } = options;
  if (skipInstall || skipSync) {
    console.log(chalk.bold("\n── Next steps ──────────────────────────────\n"));
    if (skipInstall) {
      console.log(`  ${chalk.cyan("agentbrew install --recommended")}   Install curated skills + MCP servers`);
      console.log(`  ${chalk.cyan("agentbrew sync")}                    Install the skills your Agentfiles list`);
    }
    if (skipSync && !skipInstall) {
      console.log(`  ${chalk.cyan("agentbrew sync")}                    Deploy everything to all agents`);
    }
    console.log(`  ${chalk.cyan("agentbrew catalog")}                 Browse the full catalog`);
    console.log(`  ${chalk.cyan("agentbrew status")}                  See what's configured`);
  } else if (options.installFailed || options.syncFailed) {
    const next = options.installFailed ? "agentbrew install --recommended" : "agentbrew sync";
    console.log(chalk.bold(`\n  Setup is not complete. Fix the error above, then run \`${next}\`.\n`));
  } else {
    console.log(chalk.bold("\n  Done! Run `agentbrew status` to see what's configured.\n"));
  }
}

/** Print post-init summary with discovered/installed counts. */
function printInitSummary(result: InitResult, options?: InitSummaryOptions): void {
  const skipInstall = options?.skipInstall ?? false;
  const skipSync = options?.skipSync ?? false;
  console.log(chalk.bold("\n── Summary ─────────────────────────────────\n"));
  console.log(`  ${ICON_SUCCESS} ${result.detectedAgents.length} agents detected`);
  console.log(`  ${ICON_SUCCESS} ${result.skills.size} skills discovered`);
  console.log(`  ${ICON_SUCCESS} ${result.mcpServers.length} MCP servers discovered`);
  if (options?.installFailed) {
    console.log(`  ${ICON_WARNING} Recommended setup incomplete. Run \`agentbrew install --recommended\` again.`);
  } else if (!skipInstall) console.log(`  ${ICON_SUCCESS} Recommended skills + MCP servers installed`);
  if (options?.syncFailed) {
    console.log(`  ${ICON_WARNING} Sync incomplete. Fix the error above, then run \`agentbrew sync\`.`);
  } else if (!skipSync) console.log(`  ${ICON_SUCCESS} Synced to all agents`);
  console.log(`  ${ICON_SUCCESS} State saved to ${getStatePath()}`);

  const globalDir = globalAgentfileDir();
  // Check and write under one lock, so an install at the same moment is not written over.
  const written = withAgentfileLock(() => {
    // A file that does not parse is still the person's file: never write over it.
    if (findAgentfilePath(globalDir)) return undefined;
    const content = generateAgentfile();
    return content ? writeAgentfile(globalDir, content) : undefined;
  });
  if (written) console.log(`  ${ICON_SUCCESS} Global Agentfile written to ${written}`);

  printInitNextSteps(options);
}

async function postInit(result: InitResult, options?: { skipInstall?: boolean; skipSync?: boolean }): Promise<void> {
  // Auto-install background drift repair (macOS: LaunchAgent, Linux: systemd/cron).
  // `autoRepair: off` in state.yaml (or AGENTBREW_NO_AUTO_SYNC=1 for one run)
  // and AGENTBREW_NO_SHELL_HOOK=1 honour a user's "no background job" /
  // "leave my shell rc alone" answers.
  if (!autoRepairOptedOut(loadState()) && !isAutoSyncInstalled()) {
    console.log(chalk.bold("\nSetting up auto-repair...\n"));
    await installAutoSync();
  }

  // Auto-install shell hook (cd detection for Agentfile/skills/MCP)
  if (process.env.AGENTBREW_NO_SHELL_HOOK !== "1" && !isShellHookInstalled()) {
    installShellHook();
  }

  // --skip-install (the installer's "no recommended" answer) means no
  // downloads: skip the catalog source fetch. `agentbrew install` adds a
  // source on first use, so nothing later depends on this fetch.
  if (!options?.skipInstall) {
    console.log(chalk.bold("\nFetching sources...\n"));
    await fetchSources();
  }

  // Always install recommended + sync — both are idempotent no-ops on a
  // fully-synced system (installRecommended returns early when `pending.total
  // === 0`; autoSync repairs drift or exits quietly). Dropping the previous
  // `isFirstRun` gate means `init` now fulfils its "set up everything" promise
  // for users with pre-existing config too, not just brand-new machines.
  const installFailed = !options?.skipInstall && (await recommendedInstallFailed());

  const syncFailed =
    !options?.skipSync &&
    (await autoSync({ installAgentfileItems: !options?.skipInstall, projectAgentfile: true, reportHeldBack: true })) ===
      false;

  printInitSummary(result, { ...options, installFailed, syncFailed });
}

/**
 * Move a damaged state.yaml aside, but only when this run can write a new one.
 * Returns false when it cannot; the file then stays where it is.
 */
function repairDamagedState(): boolean {
  if (!isStateDamaged()) return true;
  if (!detectAgents().some((agent) => agent.detected)) {
    console.error(
      "Cannot repair state.yaml: install an AI coding agent (Claude Code, Codex, Gemini CLI), then run this again.",
    );
  } else if (checkGitAvailable()) {
    moveDamagedStateAside();
    invalidateState();
    return true;
  }
  process.exitCode = 1;
  return false;
}

export async function init(options?: {
  skipInstall?: boolean;
  skipSync?: boolean;
  /** Set by the `init` command. A first-run `sync` must not reset a damaged file on its own. */
  moveDamagedState?: boolean;
}): Promise<void> {
  if (options?.moveDamagedState && !repairDamagedState()) return;
  const existingState = loadState();
  if (existingState) {
    console.log(chalk.dim(`Refreshing agentbrew (state file: ${getStatePath()})...\n`));
  }

  // Always run detection + postInit. When state exists, previousState is passed
  // so user-added mcpServers, sources, skillSourceDirs, etc. are preserved.
  // `init` is idempotent — re-running it refreshes recommended install + sync
  // instead of exiting with the old "already initialized" message. Users who
  // want to force full re-initialisation (including organization flag re-detection)
  // can still use `agentbrew init --force`.
  const result = detectAndSave(existingState);
  if (!result) return;

  console.log(chalk.bold("\nDiscovered MCP servers:\n"));
  if (result.mcpServers.length > 0) {
    for (const server of result.mcpServers) {
      console.log(`  ${chalk.cyan(server.name)} — ${redactArgs([server.command, ...server.args]).join(" ")}`);
    }
  } else {
    console.log("  (none found)");
  }

  console.log(chalk.bold("\nDiscovered skills:\n"));
  if (result.skills.size > 0) {
    for (const [name, skill] of result.skills) {
      console.log(`  ${chalk.cyan(name)} — from ${skill.source}`);
    }
  } else {
    console.log("  (none found)");
  }

  await postInit(result, options);
}

export async function initForce(options?: { skipInstall?: boolean; skipSync?: boolean }): Promise<void> {
  console.log(chalk.dim("Re-initializing agentbrew...\n"));
  if (!repairDamagedState()) return;
  invalidateState();

  const previousState = loadState();
  const result = detectAndSave(previousState);
  if (!result) return;

  await postInit(result, options);
}

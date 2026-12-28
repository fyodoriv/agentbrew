import chalk from "chalk";
import { getConfigServers, getStateSources } from "./agentfile.js";
import { checkRetiredModsDrift } from "./catalog/claude-plugin.js";
import { installedSkillClashes } from "./catalog/skill-owners.js";
import { builtCliRoot, checkCliBuildDrift, rebuildCli } from "./cli-build-health.js";
import { reportFinding } from "./core/events.js";
import { detectHosts, orcaHostCiLines, orcaHostLines } from "./core/hosts.js";
import type { DriftItem } from "./drift.js";
import {
  checkAgentDefsDrift,
  checkBarePlaceholdersDrift,
  checkBrokenSymlinks,
  checkCommandsDrift,
  checkHooksDrift,
  checkInstructionsDrift,
  checkLaunchAgentPathDrift,
  checkMcpDrift,
  checkMcpEnvVarsDrift,
  checkModelsDrift,
  checkRulesDrift,
  checkSkillsDrift,
  checkSkillsValidity,
  checkUserAddedMcpServers,
  checkUserCreatedCommands,
  checkUserCreatedSkills,
  formatDriftSummary,
} from "./drift.js";
import { checkClaudeDesktopMcpDrift } from "./drift-checks/claude-desktop-mcp.js";
import { classifyEnvHygiene } from "./drift-checks/env.js";
import { checkUserStatusLine } from "./drift-checks/statusline.js";
import { driftFix } from "./drift-fixes.js";
import { outdatedPinsInUnmanagedAgents } from "./mcp/catalog-pin-sweep.js";
import { findOrcaMcpDuplicates, orcaMcpWarningLines } from "./mcp/orca-ownership.js";
import { fix } from "./repair.js";
import { collectShadowingSkills } from "./shadowing-skills.js";
import { requireState } from "./state.js";
import { probeAutoRepairHealth } from "./sync/auto-repair-health.js";
import type { AgentBrewState } from "./types.js";
import { ICON_ERROR, ICON_WARNING } from "./ui/output.js";

export { fix };

/** Output health check results as JSON. */
function outputHealthJson(state: AgentBrewState, allDrift: DriftItem[], userAdditions: DriftItem[]): void {
  const detectedAgents = state.agents.filter((a) => a.detected);
  const hosts = detectHosts();
  const data = {
    agents: detectedAgents.length,
    mcpServers: getConfigServers().length,
    sources: getStateSources(state).length,
    driftCount: allDrift.length,
    status: allDrift.length === 0 ? "clean" : "drift",
    drift: allDrift,
    autoRepair: probeAutoRepairHealth(),
    // Apps that host agents and change their config homes (null when absent).
    hosts,
    orcaMcpDuplicateServers: hosts.orca ? findOrcaMcpDuplicates(state, hosts.orca.userDataPath) : undefined,
    // User-created skills/commands/MCP servers are NOT drift — they are
    // intentional additions agentbrew will never touch. Reported as a
    // separate field so JSON consumers can see them without inflating the
    // drift count. See `user-additions-not-drift` in git log for rationale.
    userAdditions,
    // Informational, not drift: the person's own folders that hide a shipped skill.
    shadowingSkills: collectShadowingSkills(state),
    // Informational, not drift: the later source's copy is installed on purpose.
    skillNameClashes: installedSkillClashes(getStateSources(state)),
    // Informational, not drift: agentbrew does not manage these agents' files.
    unmanagedOutdatedPins: outdatedPinsInUnmanagedAgents(state.agents).flatMap((result) =>
      result.findings.map((finding) => ({
        agent: result.agentName,
        file: result.path,
        entry: finding.path,
        from: finding.from,
        to: finding.to,
      })),
    ),
  };
  console.log(JSON.stringify(data, null, 2));
  if (allDrift.length > 0) reportFinding();
  else process.exitCode = 0;
}

function printOrcaMcpCi(duplicates: string[] | null): void {
  console.log(`orca-mcp-duplicate-servers=${duplicates?.length ?? "unknown"}`);
  const [warning, ...hints] = orcaMcpWarningLines(duplicates);
  if (warning) console.log(`warning: orca [mcp] ${warning}`);
  for (const hint of hints) console.log(hint);
}

/** Output health check results in CI-friendly format. */
function outputHealthCi(
  state: AgentBrewState,
  syncDrift: DriftItem[],
  allDrift: DriftItem[],
  userAdditions: DriftItem[],
): void {
  const detectedAgents = state.agents.filter((a) => a.detected);
  console.log(
    `agents=${detectedAgents.length} servers=${getConfigServers().length} sources=${getStateSources(state).length}`,
  );
  const { orca } = detectHosts();
  if (orca) {
    for (const line of orcaHostCiLines(orca)) console.log(line);
    for (const warning of orca.warnings) console.log(`warning: orca [host] ${warning}`);
    printOrcaMcpCi(findOrcaMcpDuplicates(state, orca.userDataPath));
  }
  if (userAdditions.length > 0) {
    // Informational only — never fails CI, never counted as drift.
    console.log(`user-additions=${userAdditions.length}`);
  }
  if (allDrift.length === 0) {
    console.log("drift=0 status=clean");
    process.exitCode = 0;
  } else {
    console.error(`drift=${allDrift.length} status=failed`);
    for (const item of allDrift) {
      console.error(`  ${item.agent} [${item.type}] ${item.detail} — fix: ${driftFix(item)}`);
    }
    const repairHint =
      syncDrift.length === allDrift.length
        ? "fix: run `agentbrew sync` to repair drift"
        : "fix: inspect drift items above for repair commands";
    console.log(repairHint);
    reportFinding();
  }
}

/** Print human-readable health status header. */
function printHealthHeader(state: AgentBrewState): void {
  console.log(chalk.bold("\nHealth check\n"));
  const detectedAgents = state.agents.filter((a) => a.detected);
  console.log(`  Agents: ${detectedAgents.length} detected`);
  console.log(`  MCP servers: ${getConfigServers().length} registered`);
  console.log(`  Sources: ${getStateSources(state).length} tracked`);
  const { orca } = detectHosts();
  if (!orca) return;
  console.log(`  Host: ${orcaHostLines(orca).join("; ")}`);
  for (const warning of orca.warnings) console.log(chalk.yellow(`  ${ICON_WARNING} ${warning}`));
  for (const line of orcaMcpWarningLines(findOrcaMcpDuplicates(state, orca.userDataPath))) {
    console.log(chalk.yellow(`  ${ICON_WARNING} ${line}`));
  }
}

/** The fix for one drift item, dimmed, for human output. */
function fixSuffix(item: DriftItem): string {
  return chalk.dim(` — fix: ${driftFix(item)}`);
}

/** Print warning drift items with a title. */
function printWarningSection(title: string, items: DriftItem[], showAgent: boolean): void {
  if (items.length === 0) return;
  console.log(chalk.bold(`\n${title}\n`));
  for (const item of items) {
    const prefix = showAgent ? `${item.agent} — ` : "";
    console.error(`  ${ICON_WARNING} ${prefix}${item.detail}${fixSuffix(item)}`);
  }
}

/** Print the final drift status and optionally auto-repair. Returns true if handled (clean or auto-fixed). */
async function printDriftStatus(
  syncDrift: DriftItem[],
  allDrift: DriftItem[],
  userAddedDrift: DriftItem[],
  autoFix: boolean,
): Promise<boolean> {
  // User additions are not drift (see user-additions-not-drift in git log);
  // allDrift already excludes them. If user-added items are the ONLY thing
  // we noticed, still report clean but mention the informational section.
  if (allDrift.length === 0 && userAddedDrift.length > 0) {
    console.log(chalk.bold("\nDrift:"), chalk.green("clean ✓"), chalk.dim("(user additions are informational)"));
    console.log();
    process.exitCode = 0;
    return true;
  }

  if (allDrift.length === 0) {
    console.log(chalk.bold("\nDrift:"), chalk.green("clean ✓"));
    console.log();
    process.exitCode = 0;
    return true;
  }

  if (syncDrift.length > 0 && autoFix) {
    const breakdown = formatDriftSummary(syncDrift);
    console.log(
      chalk.bold(`\nDrift: ${chalk.yellow(`${syncDrift.length} issue(s)`)} ${breakdown} — auto-repairing...\n`),
    );
    for (const item of syncDrift) {
      console.error(`  ${ICON_WARNING} ${item.agent} [${item.type}] — ${item.detail}${fixSuffix(item)}`);
    }
    await fix();
    return true;
  }

  return false;
}

interface DriftSections {
  syncDrift: DriftItem[];
  mcpEnvDrift: DriftItem[];
  envHygieneDrift: DriftItem[];
  desktopMcpDrift: DriftItem[];
  skillValidity: DriftItem[];
  cliBuildDrift: DriftItem[];
  retiredModsDrift: DriftItem[];
  userAddedDrift: DriftItem[];
  allDrift: DriftItem[];
}

function printSkillValiditySection(skillValidity: DriftItem[]): void {
  if (skillValidity.length === 0) return;
  console.log(chalk.bold(`\nSkill validation: ${chalk.yellow(`${skillValidity.length} invalid skill(s)`)}\n`));
  for (const item of skillValidity) {
    console.error(`  ${ICON_WARNING} ${item.agent} — ${item.detail}${fixSuffix(item)}`);
  }
  console.log(chalk.dim(`\n  Fix skill frontmatter manually, then run ${chalk.white("agentbrew skills validate")}.\n`));
}

function printCliBuildDriftSection(cliBuildDrift: DriftItem[]): void {
  if (cliBuildDrift.length === 0) return;
  console.log(chalk.bold(`\nCLI build: ${chalk.yellow("stale")}\n`));
  for (const item of cliBuildDrift) {
    console.error(`  ${ICON_WARNING} ${item.detail}${fixSuffix(item)}`);
  }
}

function printUserAdditionsSection(userAddedDrift: DriftItem[], verbose: boolean): void {
  if (userAddedDrift.length === 0) return;
  console.log(chalk.bold(`\nUser additions: ${chalk.cyan(`${userAddedDrift.length} item(s)`)}\n`));
  if (verbose) {
    for (const item of userAddedDrift) {
      console.log(`  ${chalk.cyan("ℹ")} ${item.agent} — ${item.detail}`);
    }
  } else {
    const byType = new Map<string, Map<string, number>>();
    for (const item of userAddedDrift) {
      const type = item.type.replace(/-user-added$/, "") || item.type;
      const perAgent = byType.get(type) ?? new Map<string, number>();
      perAgent.set(item.agent, (perAgent.get(item.agent) ?? 0) + 1);
      byType.set(type, perAgent);
    }
    for (const [type, perAgent] of [...byType.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const total = [...perAgent.values()].reduce((sum, count) => sum + count, 0);
      const agentBits = [...perAgent.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([agent, count]) => (count > 1 ? `${agent} (${count})` : agent))
        .join(", ");
      console.log(`  ${chalk.cyan("ℹ")} ${type}: ${total} — ${agentBits}`);
    }
    console.log(chalk.dim(`  Run ${chalk.white("agentbrew status --fix --verbose")} to list every item.`));
  }
  console.log(
    chalk.dim(
      `\n  These are tracked but not managed by agentbrew. To share them across all your agents (optional), run ${chalk.white("agentbrew import")}.`,
    ),
  );
}

/** Display human-readable drift sections and set exit code. */
async function displayInteractiveDrift(sections: DriftSections, autoFix: boolean, verbose = false): Promise<void> {
  const {
    syncDrift,
    mcpEnvDrift,
    envHygieneDrift,
    desktopMcpDrift,
    skillValidity,
    cliBuildDrift,
    retiredModsDrift,
    userAddedDrift,
    allDrift,
  } = sections;
  // Show MCP env var warnings (not auto-fixable)
  printWarningSection(
    `MCP configuration: ${chalk.yellow(`${mcpEnvDrift.length} server(s) need setup`)}`,
    mcpEnvDrift,
    true,
  );
  if (mcpEnvDrift.length > 0) {
    console.log(chalk.dim(`\n  Run ${chalk.white("agentbrew setup")} to configure missing env vars.`));
  }

  // Show env hygiene warnings (not auto-fixable — user must unset env vars)
  printWarningSection(
    `Env hygiene: ${chalk.yellow(`${envHygieneDrift.length} var(s) could leak across agents`)}`,
    envHygieneDrift,
    false,
  );
  if (envHygieneDrift.length > 0) {
    console.log(chalk.dim(`\n  Run ${chalk.white("eval $(agentbrew env sanitize)")} to unset them.`));
  }

  // Claude Desktop startup failures (not auto-fixable — each item names its fix)
  printWarningSection(
    `Claude Desktop MCP: ${chalk.yellow(`${desktopMcpDrift.length} startup failure(s)`)}`,
    desktopMcpDrift,
    false,
  );

  if (!autoFix || syncDrift.length === 0) {
    printWarningSection(
      "Kept commands",
      allDrift.filter((item) => item.type === "commands-merge"),
      false,
    );
  }
  printSkillValiditySection(skillValidity);
  printCliBuildDriftSection(cliBuildDrift);
  printWarningSection("Retired Claude Code mods", retiredModsDrift, false);

  // Show user-added items (informational — never auto-repaired, never counted as drift)
  printUserAdditionsSection(userAddedDrift, verbose);

  const handled = await printDriftStatus(syncDrift, allDrift, userAddedDrift, autoFix);
  if (handled) return;

  if (syncDrift.length > 0) {
    const breakdown = formatDriftSummary(syncDrift);
    console.log(chalk.bold(`\nDrift: ${chalk.red(`${syncDrift.length} issue(s)`)} ${breakdown}\n`));
    for (const item of syncDrift) {
      console.error(`  ${ICON_ERROR} ${item.agent} [${item.type}] — ${item.detail}${fixSuffix(item)}`);
    }
    const repairCommand = syncDrift.some((item) => item.type === "rules-source")
      ? "agentbrew rules dedupe && agentbrew sync"
      : "agentbrew sync";
    console.log(chalk.dim(`\n  Run ${chalk.white(repairCommand)} to repair.\n`));
  }

  reportFinding();
}

/**
 * Run the health check: collect all drift, display results, and optionally auto-repair.
 * The json and ci options bypass chalk output for machine consumption.
 */
export async function healthCheck(options?: {
  autoFix?: boolean;
  approveCacheRepairs?: boolean;
  ci?: boolean;
  json?: boolean;
  verbose?: boolean;
  ignoreSessionEnv?: boolean;
}): Promise<void> {
  const autoFix = options?.autoFix ?? false;
  const ci = options?.ci ?? false;

  const state = requireState();
  if (!state) {
    if (ci) console.log("drift=0 status=error reason=not-initialized");
    process.exitCode = 1;
    return;
  }

  if (autoFix) {
    const { repairCacheDirs } = await import("./repair-cache-dirs.js");
    await repairCacheDirs(state, {
      approveCacheRepairs: options?.approveCacheRepairs,
      interactive: !ci && !options?.json,
    });
  }

  const mcpDrift = checkMcpDrift();
  const mcpEnvDrift = checkMcpEnvVarsDrift();
  const mcpBarePlaceholdersDrift = checkBarePlaceholdersDrift();
  // Session vars set by the calling agent are warnings; shell-startup exports stay drift (#348).
  const { drift: envHygieneDrift, sessionWarnings } = classifyEnvHygiene({
    ignoreSessionEnv: options?.ignoreSessionEnv,
  });
  const desktopMcpDrift = checkClaudeDesktopMcpDrift();
  const rulesDrift = checkRulesDrift();
  const skillsDrift = checkSkillsDrift();
  const brokenSymlinks = checkBrokenSymlinks();
  const skillValidity = checkSkillsValidity();
  const commandsDrift = checkCommandsDrift();
  const hooksDrift = checkHooksDrift();
  const launchagentDrift = checkLaunchAgentPathDrift();
  const instructionsDrift = checkInstructionsDrift();
  const userAddedMcp = checkUserAddedMcpServers();
  const userCreatedSkills = checkUserCreatedSkills();
  const userCreatedCommands = checkUserCreatedCommands();
  const agentDefsDrift = checkAgentDefsDrift();
  const modelsDrift = checkModelsDrift();
  const retiredModsDrift = checkRetiredModsDrift();
  let cliBuildDrift = checkCliBuildDrift();
  const cliRoot = builtCliRoot();
  if (autoFix && cliBuildDrift.length > 0 && cliRoot && rebuildCli(cliRoot)) {
    cliBuildDrift = checkCliBuildDrift();
  }
  // Sync drift = auto-fixable via `agentbrew sync`; skill-validity and env var drift = needs manual action
  const syncDrift = [
    ...mcpDrift,
    ...mcpBarePlaceholdersDrift,
    ...rulesDrift,
    ...skillsDrift,
    ...brokenSymlinks,
    ...commandsDrift.filter((item) => item.type !== "commands-merge"),
    ...hooksDrift,
    ...launchagentDrift,
    ...instructionsDrift,
    ...agentDefsDrift,
    ...modelsDrift,
  ];
  // User-added items are informational — never auto-repaired, never counted as drift.
  // They surface in their own `User additions` section in the human-readable output
  // and as a separate `userAdditions` field in JSON/CI modes.
  const userAddedDrift = [...userAddedMcp, ...userCreatedSkills, ...userCreatedCommands, ...checkUserStatusLine()];
  const allDrift = [
    ...syncDrift,
    ...commandsDrift.filter((item) => item.type === "commands-merge"),
    ...skillValidity,
    ...mcpEnvDrift,
    ...envHygieneDrift,
    ...desktopMcpDrift,
    ...cliBuildDrift,
    ...retiredModsDrift,
  ];

  if (options?.json) {
    outputHealthJson(state, allDrift, userAddedDrift);
    return;
  }

  for (const item of sessionWarnings) {
    const line = `warning: ${item.agent} [${item.type}] ${item.detail}`;
    console.log(ci ? line : chalk.yellow(`  ${line}`));
  }

  if (ci) {
    outputHealthCi(state, syncDrift, allDrift, userAddedDrift);
    return;
  }

  printHealthHeader(state);
  await displayInteractiveDrift(
    {
      syncDrift,
      mcpEnvDrift,
      envHygieneDrift,
      desktopMcpDrift,
      skillValidity,
      cliBuildDrift,
      retiredModsDrift,
      userAddedDrift,
      allDrift,
    },
    autoFix,
    options?.verbose ?? false,
  );
}

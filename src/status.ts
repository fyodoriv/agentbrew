import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import chalk from "chalk";
import { AGENTFILE_NAMES, getConfigServers, getStateServers, getStateSources } from "./agentfile.js";
import { checkRetiredModsDrift } from "./catalog/claude-plugin.js";
import { getSourceCacheDir, parseFrontmatter, resolveDefinitionFile } from "./catalog/index-source.js";
import { catalogRuleDrift } from "./catalog/install-other.js";
import { isInstalledSkillCurrent } from "./catalog/install-skill.js";
import { type InstalledSkillClash, installedSkillClashes } from "./catalog/skill-owners.js";
import { SOURCE_LEASE_RECOVERY_URL } from "./catalog/source-checkout-lease.js";
import { loadCatalog } from "./catalog/types.js";
import { checkCliBuildDrift, checkPathBuildDrift } from "./cli-build-health.js";
import { type AgentRuntime, inspectAgentRuntime, unmanagedAgentSkills } from "./core/agent-runtime.js";
import { checkEnvHygiene } from "./core/env-sanitize.js";
import { ConfigError, loadSyncErrors } from "./core/errors.js";
import { detectOrcaHost, orcaHostLines } from "./core/hosts.js";
import { logSkipped } from "./core/logger.js";
import { redactUrlCredentials } from "./core/redact-url.js";
import { UnreadableFileError } from "./core/unreadable-file.js";
import { checkBrokenSymlinks, checkMcpEnvVarsDrift } from "./drift.js";
import { readDesktopMcpFailures } from "./drift-checks/claude-desktop-mcp.js";
import { type MissingDeclaredHook, missingDeclaredHooks } from "./drift-checks/declared-hooks.js";
import { checkMcpmLiteralPlaceholders } from "./drift-checks/mcp.js";
import { loadManifestFile, overlayManifestPath } from "./hooks/manifest.js";
import { silentLintCounts } from "./lint.js";
import { readLock } from "./lock.js";
import { loadManifest, type Manifest } from "./manifest.js";
import { formatUnmanagedPinLines, outdatedPinsInUnmanagedAgents } from "./mcp/catalog-pin-sweep.js";
import { knownGitCheckoutLag } from "./mcp/git-checkout-lag.js";
import {
  healDeferredMcpEntries,
  loadMcpHealthSnapshot,
  mcpLoginCommand,
  needsLoginMcpEntries,
  unhealthyMcpEntries,
} from "./mcp/health-snapshot.js";
import { findOrcaMcpDuplicates, orcaMcpWarningLines } from "./mcp/orca-ownership.js";
import { COMMANDS_DIR } from "./paths.js";
import { enabledRuleReport } from "./plugins/contributions.js";
import { pluginUpdateWarnings } from "./plugins/known-tags.js";
import { inspectNativePublicationStatus, type NativePublicationStatus } from "./plugins/native-publication-lock.js";
import { pluginsRoot } from "./plugins/store.js";
import { collectShadowingSkills, skillAgents } from "./shadowing-skills.js";
import { matchOffNames, offSkillKeys } from "./skills-off.js";
import { getStatePath, loadState, requireState } from "./state.js";
import { type AutoRepairDescription, describeAutoRepair, probeAutoRepairHealth } from "./sync/auto-repair-health.js";
import {
  getCanonicalInstructionsPath,
  helperScriptStatus,
  inspectInstructionsPath,
  isInstructionsUpToDate,
  loadInstructions,
  usesAgentsMdStandardPath,
} from "./sync/instructions-sync.js";
import { formatModelLabel, resolveTargetModel } from "./sync/model-sync.js";
import { agentNameClashes, commandNameClashes, formatNameClash, type NameClash } from "./sync/name-clashes.js";
import { collectSkills, getSkillSources, selectedSkillPaths } from "./sync/skills-sync.js";
import { isAgentbrewProvidedSkillSource } from "./sync/soft-update.js";
import type { Source } from "./types.js";
import { AGENT_DEFINITIONS } from "./types.js";
import { ICON_ERROR, ICON_SUCCESS, ICON_WARNING } from "./ui/output.js";
import { expandHome, formatAge } from "./utils.js";

/** Find the Agentfile path in a directory, or undefined if none exists. */
function findAgentfile(directory: string): string | undefined {
  for (const name of AGENTFILE_NAMES) {
    const path = join(directory, name);
    if (existsSync(path)) return path;
  }
  return undefined;
}

export function getSourcesFreshness(sources: Source[]): string | undefined {
  const indexed = sources.filter((s) => s.indexedAt);
  if (indexed.length === 0) return sources.length > 0 ? "never fetched" : undefined;

  const latest = Math.max(...indexed.map((s) => new Date(s.indexedAt ?? "").getTime()));
  const latestIso = new Date(latest).toISOString();
  const age = formatAge(latestIso);
  return age === "just now" ? "fetched just now" : `fetched ${age}`;
}

interface StatusData {
  agentRuntime: AgentRuntime[];
  unmanagedSkills: Array<{ agent: string; directory: string; names: string[] }>;
  agents: Array<{ name: string; detected: boolean }>;
  mcpServers: Array<{ name: string; source: string }>;
  sources: Array<{ url: string; type: string; installed: number; available: number; origin?: string }>;
  skillDescriptionBudget: ReturnType<typeof descriptionBudget>;
  skillInventoryStatus: "complete" | "partial" | "unavailable";
  skills: Array<{ source: string; names: string[] }>;
  commands: { count: number; deployedTo: number; totalTargets: number };
  instructions: { targets: number; upToDate: number; outOfDate: number; notDeployed: number; kept: number } | undefined;
  sourceWarnings?: Array<{ source: string; checkoutId: string; recoveryUrl: string }>;
  syncErrors: Array<{ module?: string; message: string }> | undefined;
  mcpHealth: { failing: number; generatedAt?: string } | undefined;
  skillNameClashes: InstalledSkillClash[];
  commandNameClashes: NameClash[];
  agentNameClashes: NameClash[];
  statePath: string;
  nativePublication?: NativePublicationStatus;
  pluginUpdateWarnings?: string[];
  missingHooks?: MissingDeclaredHook[];
  deployOnlyHooks?: string[];
}

// ── Shared helpers (private) ─────────────────────────────────────────────────

type AgentbrewState = NonNullable<ReturnType<typeof requireState>>;

function toneColor(tone: AutoRepairDescription["tone"]): (text: string) => string {
  if (tone === "ok") return chalk.green;
  return tone === "error" ? chalk.red : chalk.yellow;
}

function formatPreview(names: string[]): string {
  if (names.length <= 6) return names.join(", ");
  return `${names.slice(0, 5).join(", ")} +${names.length - 5} more`;
}

function computeInstructionsStatus(): StatusData["instructions"] {
  const content = loadInstructions();
  if (!content) return undefined;
  const targets = AGENT_DEFINITIONS.filter((a) => a.rulesFile !== undefined);
  const canonicalPath = getCanonicalInstructionsPath();
  let kept = 0;
  let upToDate = 0;
  let outOfDate = 0;
  let notDeployed = 0;
  for (const agent of targets) {
    const targetPath = expandHome(agent.rulesFile ?? "");
    if (usesAgentsMdStandardPath(targetPath) && inspectInstructionsPath(targetPath, canonicalPath) === "separate") {
      kept++;
      continue;
    }
    if (!existsSync(targetPath)) {
      notDeployed++;
      continue;
    }
    try {
      const deployed = readFileSync(targetPath, "utf-8");
      // Use isInstructionsUpToDate so user-content + managed rules sections + heading deduplication
      // don't produce false-positive drift. Raw `deployed === content` is never true for deployed
      // files (which wrap the template in markers and append a managed rules block).
      if (isInstructionsUpToDate(deployed, content)) upToDate++;
      else outOfDate++;
    } catch (e) {
      logSkipped("status/readFileSync", e);
      notDeployed++;
    }
  }
  return { targets: targets.length, upToDate, outOfDate, notDeployed, kept };
}

/** Skill paths without the ones `skillsOff:` turns off. */
function onSkillPaths(paths: string[], off: ReadonlySet<string>): string[] {
  return paths.filter((path) => !off.has(basename(path).toLowerCase()));
}

function statusSkillSources() {
  try {
    return { skillSources: getSkillSources(), partial: false };
  } catch (error) {
    if (!(error instanceof UnreadableFileError)) throw error;
    return { skillSources: getSkillSources([]), partial: true };
  }
}

// Checked 2026-12-29. Claude Code uses 1% of the model window or a fixed override.
// https://code.claude.com/docs/en/skills#skill-descriptions-are-cut-short
// Status has no live model window. Use Codex's unknown-window fallback as an estimate.
// https://learn.chatgpt.com/docs/build-skills#context-budget-for-the-initial-skill-list
const UNKNOWN_WINDOW_CHARACTERS = 8_000;

function failedBudget(paths: string[], partial = false) {
  return {
    partial: true,
    unreadable: paths,
    error: `Cannot read ${paths.join(", ") || "skill sources"}. Restore missing files or check read access, then run agentbrew status.`,
    pluginSkillsExcluded: partial,
  };
}

function descriptionBudget(
  sources: Array<{ label: string; skillPaths: string[] }>,
  partial: boolean,
  failures: Set<string>,
) {
  const override = Number(process.env.SLASH_COMMAND_TOOL_CHAR_BUDGET);
  const estimated = !(Number.isSafeInteger(override) && override > 0);
  const limit = estimated ? UNKNOWN_WINDOW_CHARACTERS : override;
  const totals = new Map<string, number>();
  let characters = 0;
  let readAny = false;
  for (const skill of collectSkills(sources).skills.values()) {
    const file = resolveDefinitionFile(skill.sourcePath, ".") ?? join(skill.sourcePath, "SKILL.md");
    try {
      const size = parseFrontmatter(readFileSync(file, "utf8")).description?.length ?? 0;
      readAny = true;
      if (!size) continue;
      characters += size;
      totals.set(skill.sourceLabel, (totals.get(skill.sourceLabel) ?? 0) + size);
    } catch {
      failures.add(file);
    }
  }
  const failure = failures.size ? failedBudget([...failures], partial) : undefined;
  if (failure && !readAny) return failure;
  const topSources = Array.from(totals, ([source, characters]) => ({ source, characters }))
    .sort((a, b) => b.characters - a.characters || a.source.localeCompare(b.source))
    .slice(0, 3);
  return { characters, limit, estimated, partial, pluginSkillsExcluded: partial, topSources, ...failure };
}

function printDescriptionBudget(budget: ReturnType<typeof descriptionBudget>) {
  const prefix = `  ${ICON_WARNING} Skill descriptions:`;
  if (!("characters" in budget)) {
    console.log(`${prefix} ${budget.error}`);
    return;
  }
  const { characters, limit, estimated, topSources, error, partial } = budget;
  const overflow = characters > limit;
  if (!overflow && !error) return;
  const sources = topSources.map(({ source, characters }) => `${source} ${characters}`).join(", ");
  const total = `${characters}/${limit} characters${partial ? " (partial)" : ""}${estimated ? " (estimated limit)" : ""}.`;
  const advice = overflow
    ? ` Largest sources: ${sources}. Turn off unused built-ins with agentbrew remove <skill> or list unused skills under skillsOff in your Agentfile and run agentbrew sync.`
    : "";
  console.log(`${prefix} ${total}${error ? ` ${error}` : ""}${advice}`);
}

function scanStatusSkills() {
  const { skillSources, partial } = statusSkillSources();
  const off = offSkillKeys(loadState());
  const failures = new Set<string>();
  const scanned = skillSources.map((source) => {
    let paths: string[] = [];
    try {
      paths = source.scanner(
        source.path,
        (error) => failures.add((error.cause as NodeJS.ErrnoException | undefined)?.path ?? source.path),
        source.label === "agentbrew" ? undefined : (path) => failures.add(path),
      );
    } catch {
      failures.add(source.path);
    }
    const listed = onSkillPaths(paths, off);
    return { label: source.label, paths, listed, skillPaths: selectedSkillPaths(listed, source.installedSkillNames) };
  });
  // Missing descriptions affect the character total. Missing source entries also
  // make it impossible to rule out a skill name, including a disabled one.
  const incomplete = partial || failures.size > 0;
  const skillInventoryStatus: StatusData["skillInventoryStatus"] = !incomplete
    ? "complete"
    : scanned.some((source) => source.paths.length > 0)
      ? "partial"
      : "unavailable";
  return { scanned, skillInventoryStatus, skillDescriptionBudget: descriptionBudget(scanned, partial, failures) };
}

function collectSkillsData() {
  const skills: StatusData["skills"] = [];
  try {
    const { scanned, skillInventoryStatus, skillDescriptionBudget } = scanStatusSkills();
    for (const { label, listed } of scanned) {
      if (listed.length > 0) {
        skills.push({ source: label, names: listed.map((s) => basename(s)).sort() });
      }
    }
    return { skills, skillInventoryStatus, skillDescriptionBudget };
  } catch (e) {
    logSkipped("status/push", e);
    return {
      skills,
      skillInventoryStatus: "unavailable" as const,
      skillDescriptionBudget: failedBudget([]),
    };
  }
}

function collectCommandsInfo(): StatusData["commands"] {
  try {
    const commandsDir = expandHome(COMMANDS_DIR);
    if (!existsSync(commandsDir)) return { count: 0, deployedTo: 0, totalTargets: 0 };
    const commandFiles = readdirSync(commandsDir).filter((f) => f.endsWith(".md"));
    const targets = AGENT_DEFINITIONS.filter((a) => a.commandsDir !== undefined);
    const deployedCount = targets.filter((a) => existsSync(expandHome(a.commandsDir ?? ""))).length;
    return { count: commandFiles.length, deployedTo: deployedCount, totalTargets: targets.length };
  } catch (e) {
    logSkipped("status/filter", e);
    return { count: 0, deployedTo: 0, totalTargets: 0 };
  }
}

/**
 * Count unique skills across all known sources, deduplicated by skill name
 * (first source wins). The sync summary lists this inventory separately from
 * the number of skill links written across target directories.
 *
 *   - `unique` — distinct skill names available across sources.
 *   - `sources` — number of sources that contributed at least one unique
 *     skill (matches the count of entries in sync's per-source breakdown).
 *
 * Two definitions are deliberately NOT exposed here because they cause the
 * 152-vs-125 / 9-vs-8 confusion the user reported:
 *   - "raw scanner sum" (would re-double-count duplicates across sources)
 *   - "sources tracked in state" (includes sources with zero skills)
 *
 * Both legitimate metrics live elsewhere — `getStateSources(state).length`
 * for tracked-source count, and the verbose `agentbrew status --verbose`
 * output for per-source breakdown.
 */
function countDeployedSkills() {
  try {
    const { scanned, skillInventoryStatus, skillDescriptionBudget } = scanStatusSkills();
    const scannedSources = scanned.map(({ label, listed }) => ({ label, skillPaths: listed }));
    const { skills, bySource } = collectSkills(scannedSources);
    const unique = skills.size;
    const sources = Object.keys(bySource).length;
    return {
      unique,
      sources,
      skillDescriptionBudget,
      skillInventoryStatus,
    };
  } catch (e) {
    logSkipped("status/filter", e);
    return {
      skillDescriptionBudget: failedBudget([]),
      unique: 0,
      sources: 0,
      skillInventoryStatus: "unavailable" as const,
    };
  }
}

function getCommandFileCount(): number | undefined {
  try {
    const commandsDir = expandHome(COMMANDS_DIR);
    if (!existsSync(commandsDir)) return undefined;
    return readdirSync(commandsDir).filter((f) => f.endsWith(".md")).length;
  } catch (e) {
    logSkipped("status/readdirSync", e);
    return undefined;
  }
}

/** Prints the status Config line from the same counts `agentbrew lint` reports. */
export function printCompactConfigLine(): void {
  try {
    const counts = silentLintCounts();
    if (counts.errors > 0) {
      console.log(`  Config:       ${chalk.red(`${counts.errors} error(s)`)} ${chalk.dim("— run `agentbrew lint`")}`);
    } else if (counts.warnings > 0) {
      console.log(
        `  Config:       ${chalk.green("valid")} ${chalk.dim(`(${counts.warnings} warning(s) — run \`agentbrew lint\`)`)}`,
      );
    } else {
      console.log(`  Config:       ${chalk.green("valid")}`);
    }
  } catch (e) {
    logSkipped("status/log", e);
    /* lint unavailable */
  }
}

function printAgentfileLines(prefix: string): void {
  const globalDir = expandHome("~/.config/agentbrew");
  const globalAgentfile = findAgentfile(globalDir);
  const projectAgentfile = findAgentfile(process.cwd());
  if (globalAgentfile) {
    console.log(chalk.dim(`\n${prefix}Agentfile: ${globalAgentfile} (global)`));
  }
  if (projectAgentfile) {
    console.log(chalk.dim(`${prefix}Project:   ${projectAgentfile}`));
  } else {
    console.log(chalk.dim(`${prefix}Project:   no Agentfile — ask your agent to create one (agentfile-init skill)`));
  }
}

// ── Verbose display helpers (private) ────────────────────────────────────────

/** Agents that are detected (home dir exists) but whose MCP config file is missing. */
function getUnconfiguredAgents(state: AgentbrewState): Array<{ name: string; mcpConfig: string }> {
  const detectedNames = new Set(state.agents.filter((a) => a.detected).map((a) => a.name));
  return AGENT_DEFINITIONS.filter((def) => {
    if (!def.mcpConfig || !detectedNames.has(def.name)) return false;
    return !existsSync(expandHome(def.mcpConfig));
  }).map((def) => ({ name: def.name, mcpConfig: def.mcpConfig ?? "" }));
}

function collectAgentRuntime(state: AgentbrewState, details = false): AgentRuntime[] {
  return state.agents
    .filter((agent) => agent.detected)
    .flatMap((agent) => {
      const runtime = inspectAgentRuntime(agent.name, { details });
      return runtime ? [runtime] : [];
    });
}

function collectUnmanagedSkills(state: AgentbrewState): StatusData["unmanagedSkills"] {
  const shadowing = collectShadowingSkills(state);
  return skillAgents(state).flatMap((agent) => {
    // A copy that hides a built-in skill has its own line, with its own command.
    const names = unmanagedAgentSkills(expandHome(agent.skillsDir)).filter(
      (name) => !shadowing.some((skill) => skill.name === name && skill.directory === agent.skillsDir),
    );
    return names.length ? [{ agent: agent.name, directory: agent.skillsDir, names }] : [];
  });
}

/** Report only. `status` never moves or changes a copy. */
function printShadowingSkills(state: AgentbrewState): void {
  const shadowing = collectShadowingSkills(state);
  for (const { name, directory, command } of shadowing) {
    console.log(
      `  ${ICON_WARNING} ${name}: your own copy in ${directory} hides the built-in skill — move ${directory}/${name} aside, then run \`${command}\` (a skill source of yours with the same name can win over the built-in one)`,
    );
  }
  if (shadowing.length > 0) {
    console.log("    Or replace all unedited copies at once: `agentbrew sync --replace-old-copies`");
  }
}

function printAgentRuntime(state: AgentbrewState, details = false): void {
  for (const runtime of collectAgentRuntime(state, details)) {
    if (!runtime.available) {
      console.log(
        `  ${ICON_WARNING} ${runtime.agent} — binary missing from PATH (${runtime.binary}); synced config does not install the agent`,
      );
    } else if (details) {
      console.log(
        `  ${runtime.agent} runtime: ${runtime.version ?? "version unavailable"}${runtime.login ? `; ${runtime.login}` : ""}`,
      );
    }
    if (runtime.desktopInstalled === false)
      console.log(
        `  ${ICON_WARNING} ChatGPT.app missing — install the Codex desktop host with \`brew install --cask chatgpt\``,
      );
  }
  printShadowingSkills(state);
  for (const item of collectUnmanagedSkills(state)) {
    console.log(
      `  ${ICON_WARNING} ${item.agent} has unmanaged skill folders: ${formatPreview(item.names)} — adopt these folders into a source outside agent directories to share them`,
    );
  }
}

/** Print the Orca host lines: version, user data dir, and both Codex homes. */
function printHostLines(state: AgentbrewState, prefix: string): void {
  const orca = detectOrcaHost();
  if (!orca) return;
  const [first, ...rest] = orcaHostLines(orca);
  console.log(`${prefix}Host:         ${chalk.green(first)}`);
  for (const line of rest) console.log(`${prefix}              ${chalk.dim(line)}`);
  for (const warning of orca.warnings) console.log(`${prefix}${ICON_WARNING} ${chalk.yellow(warning)}`);
  for (const line of orcaMcpWarningLines(findOrcaMcpDuplicates(state, orca.userDataPath))) {
    console.log(`${prefix}${ICON_WARNING} ${chalk.yellow(line)}`);
  }
}

function printVerboseAgentsSection(state: AgentbrewState): void {
  const detectedAgents = state.agents.filter((a) => a.detected);
  const experimentalNames = new Set(AGENT_DEFINITIONS.filter((a) => a.experimental).map((a) => a.name));
  const stableCount = detectedAgents.filter((a) => !experimentalNames.has(a.name)).length;
  const experimentalCount = detectedAgents.length - stableCount;
  const countParts = [`${stableCount} stable`];
  if (experimentalCount > 0) countParts.push(`${experimentalCount} experimental`);

  console.log(`${chalk.bold("\nAgents")} (${detectedAgents.length} detected — ${countParts.join(", ")})\n`);
  for (const agent of state.agents) {
    if (agent.detected) {
      const badge = experimentalNames.has(agent.name) ? chalk.dim(" (experimental)") : "";
      console.log(`  ${ICON_SUCCESS} ${agent.name}${badge}`);
    }
  }

  const unconfigured = getUnconfiguredAgents(state);
  if (unconfigured.length > 0) {
    console.log(chalk.bold(`\n  Needs setup (${unconfigured.length}):\n`));
    for (const agent of unconfigured) {
      console.log(`  ${ICON_WARNING} ${agent.name} — open the app once to create ${agent.mcpConfig}, then re-sync`);
    }
  }
}

function printVerboseModelSection(state: AgentbrewState): void {
  if (!state.defaultModel) return;
  console.log(`${chalk.bold("\nDefault Model")} (${formatModelLabel(state.defaultModel, state.defaultEffort)})\n`);
  const detectedNames = new Set(state.agents.filter((a) => a.detected).map((a) => a.name));
  for (const def of AGENT_DEFINITIONS) {
    if (!def.modelConfig || !detectedNames.has(def.name)) continue;
    const effective = resolveTargetModel(def.name, state.defaultModel, state.modelOverrides);
    if (effective === undefined) {
      console.log(`  ${def.name} — ${chalk.dim("skipped (override: keep agent's own model)")}`);
    } else {
      console.log(`  ${def.name} — ${chalk.green(effective)} ${chalk.dim(`(${def.modelConfig.file})`)}`);
    }
  }
}

function printVerboseServersSection(state: AgentbrewState): void {
  const servers = getStateServers(state);
  console.log(`${chalk.bold("\nMCP Servers")} (${servers.length})\n`);
  if (servers.length > 0) {
    for (const server of servers) {
      const age = server.addedAt ? chalk.dim(` — added ${formatAge(server.addedAt)}`) : "";
      console.log(`  ${chalk.cyan(server.name)} — ${server.source}${age}`);
    }
  } else {
    console.log("  (none)");
  }
}

function printMcpHealthSummary(prefix: string): void {
  const snapshot = loadMcpHealthSnapshot();
  printMcpFailingLine(prefix, unhealthyMcpEntries(snapshot));
  printMcpHealDeferredLine(prefix, healDeferredMcpEntries(snapshot));
  for (const entry of needsLoginMcpEntries(snapshot)) {
    const hint =
      entry.status === "needs_auth"
        ? "probe runs separately. Check sign-in in this agent."
        : `needs login — run \`${mcpLoginCommand(entry.name)}\``;
    console.log(`${prefix}MCP login:    ${chalk.yellow(`${entry.name}/${entry.agent}`)} ${chalk.dim(hint)}`);
  }
  printClaudeDesktopMcpSummary(prefix);
}

/**
 * Verbose only: pairs whose heal history was trimmed, with their total attempt
 * count, so a pair that churns tick after tick is visible.
 */
function printMcpHealChurnLines(prefix: string): void {
  const churning = (loadMcpHealthSnapshot()?.servers ?? []).filter(
    (entry) => (entry.healAttemptCount ?? 0) > entry.healHistory.length,
  );
  for (const entry of churning) {
    console.log(
      `${prefix}MCP heal:     ${chalk.yellow(`${entry.name}/${entry.agent}`)} ${chalk.dim(`${entry.healAttemptCount} heal attempts (last ${entry.healHistory.length} kept)`)}`,
    );
  }
}

function printClaudeDesktopMcpSummary(prefix: string): void {
  for (const failure of readDesktopMcpFailures()) {
    console.log(`${prefix}Desktop MCP: ${chalk.red(failure.name)} ${chalk.dim(`failed at startup — ${failure.fix}`)}`);
  }
}

function printMcpHealDeferredLine(prefix: string, deferred: ReturnType<typeof healDeferredMcpEntries>): void {
  if (deferred.length === 0) return;
  const names = deferred.map((entry) => `${entry.name}/${entry.agent}`).join(", ");
  const reason = deferred[0].healDeferred?.reason ?? "high load";
  console.log(
    `${prefix}MCP heal:     ${chalk.yellow(`${deferred.length} deferred`)} ${chalk.dim(`${names} — ${reason}; retried next tick`)}`,
  );
}

function printMcpFailingLine(prefix: string, unhealthy: ReturnType<typeof unhealthyMcpEntries>): void {
  if (unhealthy.length === 0) return;
  const preview = unhealthy
    .slice(0, 3)
    .map((entry) => `${entry.name}/${entry.agent}`)
    .join(", ");
  const suffix = unhealthy.length > 3 ? `, +${unhealthy.length - 3}` : "";
  const oldestUnhealthyAt = unhealthy
    .map((entry) => entry.lastOkAt ?? entry.lastCheckedAt)
    .filter((timestamp): timestamp is string => Boolean(timestamp))
    .sort()[0];
  const unhealthyFor = oldestUnhealthyAt ? ` unhealthy for ${formatAge(oldestUnhealthyAt).replace(/ ago$/, "")}` : "";
  console.log(
    `${prefix}MCP Health:   ${chalk.red(`${unhealthy.length} failing`)} ${chalk.dim(`${preview}${suffix}${unhealthyFor} — run \`agentbrew mcp probe --deep\``)}`,
  );
}

// A checkout left by swapPluginDir may be the only copy. Never remove it here.
function printKeptPluginFolders(): void {
  const root = pluginsRoot();
  if (!existsSync(root)) return;
  try {
    const pinned = new Set(readLock().plugins?.map((entry) => entry.name));
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const match = /^\.(replaced|recovered)-([a-z0-9][a-z0-9-]{0,63})-\d+-\d+$/.exec(entry.name);
      if (!entry.isDirectory() || !match?.[2]) continue;
      // A pinned backup may be the only checkout that recovery can restore.
      if (match[1] === "replaced" && pinned.has(match[2])) continue;
      const path = join(root, entry.name).replaceAll("'", "'\\''");
      console.log(
        `  ${ICON_WARNING} Kept plugin folder. After checking the installed copy, delete with: rm -r -- '${path}'`,
      );
    }
  } catch (error) {
    logSkipped("status/keptPluginFolders", error);
  }
}

function printPluginAndLinkWarnings(state: AgentbrewState): void {
  const links = checkBrokenSymlinks();
  for (const { agent, detail } of links) console.log(`  ${ICON_WARNING} ${agent}: ${chalk.yellow(detail)}`);
  try {
    for (const clash of commandNameClashes(state))
      console.log(`  Name clash:   ${chalk.yellow(formatNameClash("command", clash))}`);
    for (const warning of pluginUpdateWarnings()) console.log(`  ${ICON_WARNING} ${chalk.yellow(warning)}`);
    printKeptPluginFolders();
  } catch (error) {
    if (!(error instanceof UnreadableFileError)) throw error;
    if (!links.some(({ detail }) => detail === error.message)) console.log(`  ${ICON_WARNING} ${error.message}`);
  }
}

function printCliBuildSummary(prefix: string): void {
  for (const item of [...checkCliBuildDrift(), ...checkPathBuildDrift()]) {
    console.log(`${prefix}CLI build:    ${chalk.red("stale")} ${chalk.dim(item.detail)}`);
  }
}

function sourceOriginLabel(origin?: string): string {
  if (origin === "agentfile") return chalk.magenta(" [agentfile]");
  if (origin === "global") return chalk.magenta(" [global]");
  if (origin === "catalog") return chalk.magenta(" [catalog]");
  if (typeof origin === "string" && origin.startsWith("team:")) return chalk.magenta(` [${origin}]`);
  return "";
}

function sourceManagedLabel(source: { type: string; origin?: string }): string {
  if (isAgentbrewProvidedSkillSource(source as Source)) {
    return chalk.dim(" — agentbrew-managed, always-fresh on sync");
  }
  if (source.type === "github" || source.type === "url") {
    return chalk.dim(" — remote (refresh on `agentbrew sync --pull`)");
  }
  return "";
}

/** Format a single source entry for verbose display. */
function formatSourceEntry(source: {
  url: string;
  type: string;
  availableItems?: Array<{ name: string }>;
  skillsInstalled: string[];
  origin?: string;
}): string {
  const available = source.availableItems?.length ?? 0;
  const installed = source.skillsInstalled.length;
  const counts = available > 0 ? `${installed}/${available} installed` : `${installed} skills`;
  return `  ${source.url} (${counts})${sourceManagedLabel(source)}${sourceOriginLabel(source.origin)}`;
}

function printVerboseSourcesSection(state: AgentbrewState): void {
  const stateSources = getStateSources(state);
  const freshness = getSourcesFreshness(stateSources);
  console.log(`${chalk.bold("\nSources")} (${stateSources.length})${freshness ? chalk.dim(` — ${freshness}`) : ""}\n`);
  if (stateSources.length > 0) {
    for (const source of stateSources) {
      console.log(formatSourceEntry(source));
    }
  } else {
    console.log("  (none)");
  }
}

function printVerboseSkillsSection(): void {
  let sources: ReturnType<typeof scanStatusSkills>;
  try {
    sources = scanStatusSkills();
  } catch (e) {
    logSkipped("status/getSkillSources", e);
    console.log(`${chalk.bold("\nSkills")} (unavailable)`);
    printDescriptionBudget(failedBudget([]));
    printSkillsOff([], true);
    return;
  }
  const { scanned, skillInventoryStatus, skillDescriptionBudget } = sources;
  const listed = scanned.map(({ label, listed }) => ({ label, paths: listed }));
  let totalSkills = 0;
  const sourceBreakdown: string[] = [];
  for (const source of listed) {
    if (source.paths.length > 0) {
      totalSkills += source.paths.length;
      sourceBreakdown.push(`${source.paths.length} from ${source.label}`);
    }
  }
  const breakdown = sourceBreakdown.length > 0 ? chalk.dim(` — ${sourceBreakdown.join(", ")}`) : "";
  const incomplete = skillInventoryStatus !== "complete";
  const count = skillInventoryStatus === "unavailable" ? "unavailable" : totalSkills;
  const partialSuffix = skillInventoryStatus === "partial" ? " (partial)" : "";
  const pluginSuffix = skillDescriptionBudget.pluginSkillsExcluded ? ", plugin skills not counted" : "";
  console.log(`${chalk.bold("\nSkills")} (${count})${breakdown}${pluginSuffix}${partialSuffix}\n`);
  printDescriptionBudget(skillDescriptionBudget);
  if (totalSkills === 0 && !incomplete) console.log("  (none)");
  for (const source of listed) {
    if (source.paths.length === 0) continue;
    const names = source.paths.map((s) => basename(s)).sort();
    console.log(`  ${source.label}: ${chalk.dim(formatPreview(names))}`);
  }
  printSkillsOff(
    scanned.flatMap((source) => source.paths.map((path) => basename(path))),
    incomplete,
  );
}

/** Every off skill with its reason, so a person or agent can turn one on. */
function printSkillsOff(skillNames: string[], partial: boolean): void {
  const off = Object.entries(loadState()?.skillsOff ?? {});
  if (off.length === 0) return;
  console.log(`\n  Off (${off.length}): ${chalk.dim("delete the line under skillsOff: in your Agentfile, then sync")}`);
  // An unreadable source may contain any unmatched name.
  const unmatched = new Set(partial ? [] : matchOffNames(loadState(), skillNames).unmatched);
  for (const [name, reason] of off) {
    const note = unmatched.has(name) ? " (matches no skill)" : "";
    console.log(`    ${name} ${chalk.dim(`— ${reason}${note}`)}`);
  }
}

function printVerboseCommandsSection(): void {
  try {
    const commandsDir = expandHome(COMMANDS_DIR);
    if (!existsSync(commandsDir)) return;
    const commandFiles = readdirSync(commandsDir).filter((f) => f.endsWith(".md"));
    const targets = AGENT_DEFINITIONS.filter((a) => a.commandsDir !== undefined);
    const deployedCount = targets.filter((a) => existsSync(expandHome(a.commandsDir ?? ""))).length;
    console.log(
      `${chalk.bold("\nCommands")} (${commandFiles.length})${chalk.dim(` — deployed to ${deployedCount}/${targets.length} agents`)}\n`,
    );
    if (commandFiles.length > 0) {
      const names = commandFiles.map((f) => basename(f, ".md")).sort();
      console.log(`  ${chalk.dim(formatPreview(names))}`);
    } else {
      console.log("  (none)");
    }
  } catch (e) {
    logSkipped("status/log", e);
    // commands scan unavailable
  }
}

function printVerboseInstructionsSection(): void {
  try {
    const instructionsStatus = computeInstructionsStatus();
    if (!instructionsStatus) return;
    const parts: string[] = [];
    if (instructionsStatus.upToDate > 0) parts.push(chalk.green(`${instructionsStatus.upToDate} up to date`));
    if (instructionsStatus.outOfDate > 0)
      parts.push(chalk.yellow(`${instructionsStatus.outOfDate} out of date — run \`agentbrew sync\``));
    if (instructionsStatus.kept > 0) parts.push(chalk.dim(`${instructionsStatus.kept} kept separate`));
    if (instructionsStatus.notDeployed > 0) parts.push(chalk.dim(`${instructionsStatus.notDeployed} not deployed`));
    console.log(
      `${chalk.bold("\nInstructions")} (${instructionsStatus.targets} targets)${parts.length > 0 ? ` — ${parts.join(", ")}` : ""}\n`,
    );
  } catch (e) {
    logSkipped("status/bold", e);
    // instructions scan unavailable
  }
}

/** Installed catalog rule blocks whose body differs from src/catalog.yaml. */
function printVerboseCatalogRulesSection(): void {
  let drift: { kept: string[]; refreshable: string[] };
  try {
    drift = catalogRuleDrift(loadCatalog().rules);
  } catch (e) {
    logSkipped("status/catalog-rules", e);
    return;
  }
  if (drift.kept.length === 0 && drift.refreshable.length === 0) return;
  console.log(chalk.bold("\nCatalog Rules"));
  for (const name of drift.kept) {
    console.log(
      `  ${ICON_WARNING} ${name} ${chalk.dim("kept — edited or unrecorded; `agentbrew install --refresh-rules` replaces it")}`,
    );
  }
  for (const name of drift.refreshable) {
    console.log(
      `  ${ICON_WARNING} ${name} ${chalk.dim("refreshable — differs from the catalog; `agentbrew install --refresh-rules` updates it")}`,
    );
  }
}

/** Core rules that installed plugins turn on (`contributes.enableRules`). */
function printVerbosePluginRulesSection(): void {
  let lines: string[];
  try {
    lines = enabledRuleReport();
  } catch (e) {
    logSkipped("status/plugin-rules", e);
    return;
  }
  if (lines.length === 0) return;
  console.log(chalk.bold("\nPlugin Rules"));
  for (const line of lines) console.log(`  ${line}`);
}

const HELPER_SCRIPT_PROBLEMS: Readonly<Record<string, string>> = {
  "kept-user-file": "kept — agentbrew did not write this file, so sync leaves it",
  installed: "missing — run `agentbrew sync`",
  updated: "outdated — run `agentbrew sync`",
};

/** Helper scripts that sync kept (not agentbrew's) or that are missing or outdated, with their paths. */
function printVerboseHelperScriptsSection(): void {
  let results: ReturnType<typeof helperScriptStatus>;
  try {
    results = helperScriptStatus();
  } catch (e) {
    logSkipped("status/helper-scripts", e);
    return;
  }
  const problems = results.filter((r) => HELPER_SCRIPT_PROBLEMS[r.action]);
  if (problems.length === 0) return;
  console.log(chalk.bold("\nHelper Scripts"));
  for (const r of problems) {
    console.log(`  ${ICON_WARNING} ${r.target} ${chalk.dim(HELPER_SCRIPT_PROBLEMS[r.action])}`);
  }
}

function printVerboseSyncSection(): void {
  const errorLog = loadSyncErrors();
  if (!errorLog) return;
  if (errorLog.errors.length > 0) {
    console.log(chalk.bold.red("\nSync Errors") + chalk.dim(` (last sync: ${formatAge(errorLog.lastSyncAt)})\n`));
    for (const entry of errorLog.errors.slice(0, 10)) {
      const module = entry.module ? chalk.dim(`[${entry.module}] `) : "";
      console.error(`  ${ICON_ERROR} ${module}${entry.message}`);
    }
    if (errorLog.errors.length > 10) {
      console.log(chalk.dim(`  ... and ${errorLog.errors.length - 10} more`));
    }
    console.log(chalk.dim(`\n  Run ${chalk.white("agentbrew sync")} to retry.\n`));
  } else {
    console.log(
      chalk.bold("\nLast Sync") + chalk.dim(` — ${formatAge(errorLog.lastSyncAt)}`) + chalk.green(" ✓ no errors"),
    );
  }
}

function sourceCheckoutWarnings(state: AgentbrewState): NonNullable<StatusData["sourceWarnings"]> {
  return getStateSources(state).flatMap((source) =>
    source.skippedCheckoutId
      ? [
          {
            source: redactUrlCredentials(source.url),
            checkoutId: source.skippedCheckoutId,
            recoveryUrl: SOURCE_LEASE_RECOVERY_URL,
          },
        ]
      : [],
  );
}

function printSourceCheckoutWarnings(state: AgentbrewState): void {
  for (const { source, checkoutId, recoveryUrl } of sourceCheckoutWarnings(state)) {
    console.log(
      `  ${ICON_WARNING} Source lease needs verification for ${JSON.stringify(source)}. Checkout ID ${checkoutId}. See ${recoveryUrl}`,
    );
  }
}

/** `stderr: true` prints the "not initialized" hint on stderr so JSON callers keep a clean stdout. */
export function collectStatusData(options?: { stderr?: boolean }): StatusData | undefined {
  const state = requireState(options?.stderr ? { stderr: true } : undefined);
  if (!state) return undefined;

  const agents = state.agents.map((a) => ({ name: a.name, detected: !!a.detected }));
  const mcpServers = getStateServers(state).map((s) => ({ name: s.name, source: s.source }));
  const sources = getStateSources(state).map((s) => ({
    url: s.url,
    type: s.type,
    installed: s.skillsInstalled.length,
    available: s.availableItems?.length ?? 0,
    origin: s.origin,
  }));

  const { skills, skillInventoryStatus, skillDescriptionBudget } = collectSkillsData();
  const commands = collectCommandsInfo();

  let instructions: StatusData["instructions"];
  try {
    instructions = computeInstructionsStatus();
  } catch (e) {
    logSkipped("status/computeInstructionsStatus", e);
    /* unavailable */
  }

  let syncErrors: StatusData["syncErrors"];
  const errorLog = loadSyncErrors();
  if (errorLog && errorLog.errors.length > 0) {
    syncErrors = errorLog.errors.map((e) => ({ module: e.module, message: e.message }));
  }
  const snapshot = loadMcpHealthSnapshot();
  const unhealthy = unhealthyMcpEntries(snapshot);
  const sourceWarnings = sourceCheckoutWarnings(state);
  const missingHooks = missingDeclaredHooks();
  const deployOnlyHooks = deployOnlyHookIds();

  let pluginWarnings: string[];
  let commandClashes: NameClash[] = [];
  try {
    pluginWarnings = pluginUpdateWarnings();
    commandClashes = commandNameClashes(state);
  } catch (error) {
    if (!(error instanceof UnreadableFileError)) throw error;
    pluginWarnings = [error.message];
  }
  return {
    agents,
    ...(pluginWarnings.length ? { pluginUpdateWarnings: pluginWarnings } : {}),
    agentRuntime: collectAgentRuntime(state),
    unmanagedSkills: collectUnmanagedSkills(state),
    mcpServers,
    sources,
    skills,
    skillInventoryStatus,
    skillDescriptionBudget,
    commands,
    instructions,
    syncErrors,
    ...(sourceWarnings.length ? { sourceWarnings } : {}),
    ...(missingHooks.length ? { missingHooks } : {}),
    ...(deployOnlyHooks.length ? { deployOnlyHooks } : {}),
    mcpHealth: snapshot ? { failing: unhealthy.length, generatedAt: snapshot.generatedAt } : undefined,
    skillNameClashes: currentSkillClashes(getStateSources(state)),
    commandNameClashes: commandClashes,
    agentNameClashes: agentNameClashes(state),
    statePath: getStatePath(),
    nativePublication: inspectNativePublicationStatus(),
  };
}

function deployOnlyHookIds(): string[] {
  try {
    // Report the configured IDs without running machine detection during status.
    return [...new Set(loadManifestFile(overlayManifestPath())?.deploy_only)];
  } catch (err) {
    logSkipped("status/deployOnlyHookIds", err);
    return [];
  }
}

/** Show intentional omissions separately from missing project hooks (#2782). */
function printHookStatus(indent: string): void {
  const ids = deployOnlyHookIds();
  if (ids.length) console.log(`${indent}Deploy-only hooks: ${ids.join(", ")}`);
  for (const hook of missingDeclaredHooks()) {
    const where = `${hook.synced ? "declared in" : "not synced yet, declared in"} ${hook.folder}; not in ${hook.agents.join(", ")}`;
    console.log(
      `${indent}Missing hook: ${chalk.yellow(`${hook.event}:${hook.matcher} runs \`${hook.command}\``)} ${chalk.dim(`(${where}). Read it first: \`agentbrew sync\` there installs it for every folder.`)}`,
    );
  }
}

/** One line per outdated catalog pin in an agent agentbrew does not manage. */
function printUnmanagedOutdatedPins(state: AgentbrewState, indent: string): void {
  for (const line of formatUnmanagedPinLines(outdatedPinsInUnmanagedAgents(state.agents))) {
    console.log(`${indent}Outdated pin: ${chalk.yellow(line)}`);
  }
}

/** A newly added source can claim a name before its first successful refresh.
 * Check only disputed names, without fetching or updating any checkout. */
function currentSkillClashes(sources: Source[]): InstalledSkillClash[] {
  return installedSkillClashes(sources).map((clash) => {
    const candidates = [clash.owner, ...clash.skipped];
    try {
      const owner = candidates.find((url) => {
        const source = sources.find((entry) => entry.url === url);
        return source && isInstalledSkillCurrent(getSourceCacheDir(source), clash.skill);
      });
      if (owner && owner !== clash.owner)
        return { skill: clash.skill, owner, skipped: candidates.filter((url) => url !== owner) };
    } catch (error) {
      logSkipped("status/currentSkillClashes", error);
    }
    return clash;
  });
}

/** Print one line per skill, command, or agent name that two or more sources ship. */
function printSkillNameClashes(state: AgentbrewState, indent: string): void {
  for (const clash of currentSkillClashes(getStateSources(state))) {
    console.log(
      `${indent}Name clash:   ${chalk.yellow(clash.skill)} ${chalk.dim(`installed from ${clash.owner}; skipped from ${clash.skipped.join(", ")}`)}`,
    );
  }
  for (const clash of agentNameClashes(state))
    console.log(`${indent}Name clash:   ${chalk.yellow(formatNameClash("agent", clash))}`);
}

/** Print the compact default-model line when the Agentfile manages one. */
function printCompactModelLine(state: NonNullable<ReturnType<typeof requireState>>): void {
  if (!state.defaultModel) return;
  const overrideCount = Object.keys(state.modelOverrides ?? {}).length;
  const overrideNote = overrideCount > 0 ? chalk.dim(` (${overrideCount} per-agent override(s))`) : "";
  const label = formatModelLabel(state.defaultModel, state.defaultEffort);
  console.log(`  Model:        ${chalk.green(label)} default${overrideNote}`);
}

/** Name the servers whose last mcpm setup failed, with the clients that miss them. */
function printMcpmBridgeFailures(): void {
  let failed: Manifest["mcpmBridgeFailed"];
  try {
    failed = loadManifest().mcpmBridgeFailed;
  } catch (error) {
    // A damaged manifest stops a sync. Status names it and still shows the rest.
    if (!(error instanceof ConfigError)) throw error;
    console.log(`  Manifest:     ${chalk.red(error.message)}`);
    return;
  }
  const registered = new Set(getConfigServers().map((server) => server.name));
  for (const { server, clients } of failed ?? []) {
    if (!registered.has(server)) continue;
    console.log(`  MCPM bridge:  ${chalk.yellow(server)} ${chalk.dim(`— not set up for ${clients.join(", ")}`)}`);
  }
}

/** Print MCP readiness line — shows how many servers need env var setup. */
function printMcpReadiness(): void {
  printMcpmBridgeFailures();
  // MCPM gives ${VAR} to the server as text, so such a server starts with a wrong value.
  for (const item of checkMcpmLiteralPlaceholders()) {
    console.log(`  MCPM file:    ${chalk.yellow(item.agent)} ${chalk.dim(`— ${item.detail}; run \`agentbrew sync\``)}`);
  }
  const envDrift = checkMcpEnvVarsDrift();
  if (envDrift.length === 0) return;
  const total = getConfigServers().length;
  const ready = total - envDrift.length;
  console.log(
    `  MCP Ready:    ${ready}/${total} ${chalk.yellow(`(${envDrift.length} need setup)`)} ${chalk.dim("— run `agentbrew setup`")}`,
  );
}

function projectSkillSuffix(): string {
  const dir = join(process.cwd(), ".agentbrew", "skills");
  try {
    const count = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
    return count > 0 ? `, ${count} local` : "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    return `, local count unavailable. Cannot read ${dir}. Check read access and rerun agentbrew status.`;
  }
}

function printCompactSkills(): void {
  const {
    unique: uniqueSkills,
    sources: sourceCount,
    skillInventoryStatus,
    skillDescriptionBudget,
  } = countDeployedSkills();
  // "in library" (not "deployed from") because this counts unique skill names
  // across sources, not symlinks placed in agent dirs. The per-agent deploy
  // counts are surfaced by `agentbrew sync`'s summary line — this same number
  // is what sync prints, so the two displays now agree on a single quantity.
  // See `countDeployedSkills`'s JSDoc for the canonical definitions.
  const count =
    skillInventoryStatus === "unavailable"
      ? "unavailable"
      : `${chalk.green(String(uniqueSkills))} in library across ${sourceCount} sources${skillInventoryStatus === "partial" ? " (partial)" : ""}`;
  const pluginSuffix = skillDescriptionBudget.pluginSkillsExcluded ? ", plugin skills not counted" : "";
  console.log(`  Skills:       ${count}${pluginSuffix}${projectSkillSuffix()}`);

  printDescriptionBudget(skillDescriptionBudget);
}

export async function status(options?: { json?: boolean; verbose?: boolean }): Promise<void> {
  if (options?.json) {
    const data = collectStatusData();
    if (data) console.log(JSON.stringify(data, null, 2));
    return;
  }

  const state = requireState();
  if (!state) return;

  if (options?.verbose) {
    await statusVerbose(state);
    return;
  }

  // Compact status (default): fits on one screen
  const detectedAgents = state.agents.filter((a) => a.detected);
  const agentNames = detectedAgents
    .slice(0, 3)
    .map((a) => a.name)
    .join(", ");
  const agentExtra = detectedAgents.length > 3 ? `, +${detectedAgents.length - 3}` : "";

  console.log(chalk.bold("\nagentbrew status\n"));
  console.log(`  Agents:       ${chalk.green(String(detectedAgents.length))} detected (${agentNames}${agentExtra})`);

  printAgentRuntime(state);
  printHostLines(state, "  ");
  const unconfigured = getUnconfiguredAgents(state);
  if (unconfigured.length > 0) {
    const names = unconfigured.map((a) => a.name).join(", ");
    console.log(
      `  Needs setup:  ${chalk.yellow(String(unconfigured.length))} ${chalk.dim(`(${names}) — open the app once, then re-sync`)}`,
    );
  }

  printCompactModelLine(state);

  console.log(`  MCP Servers:  ${chalk.green(String(getConfigServers().length))} registered`);
  printMcpReadiness();
  printMcpHealthSummary("  ");
  printCliBuildSummary("  ");
  printPluginAndLinkWarnings(state);
  for (const item of checkRetiredModsDrift()) {
    console.log(`  Mods:         ${chalk.yellow(item.detail)}`);
  }

  printCompactSkills();
  const commandCount = getCommandFileCount();
  if (commandCount !== undefined) {
    console.log(`  Commands:     ${chalk.green(String(commandCount))} deployed`);
  }

  const freshness = getSourcesFreshness(getStateSources(state));
  console.log(
    `  Sources:      ${getStateSources(state).length} tracked${freshness ? chalk.dim(` (${freshness})`) : ""}`,
  );
  printSkillNameClashes(state, "  ");
  printUnmanagedOutdatedPins(state, "  ");
  printSourceCheckoutWarnings(state);

  // Sync errors. Note: this line reports ONLY whether the last `agentbrew
  // sync` invocation completed without errors — it does NOT imply zero drift.
  // The compact label used to say "clean" which led users to read "no
  // problems" while the Drift line on the same screen showed N issues.
  // "no errors" mirrors the verbose-mode label and matches what's actually
  // being checked. (Sub-issue 1 of `sync-idempotent-and-complete` —
  // disambiguates "the sync command ran successfully" from "the deployed
  // state matches the declared state".)
  const errorLog = loadSyncErrors();
  if (errorLog?.errors.length) {
    console.log(
      `  Last Sync:    ${chalk.red(`${errorLog.errors.length} error(s)`)} ${chalk.dim(`(${formatAge(errorLog.lastSyncAt)}) — run \`agentbrew sync\` to retry`)}`,
    );
  } else if (errorLog) {
    console.log(`  Last Sync:    ${chalk.green("no errors")} ${chalk.dim(`(${formatAge(errorLog.lastSyncAt)})`)}`);
  }

  // Config validation summary
  printCompactConfigLine();
  printHookStatus("  ");

  const autoRepair = describeAutoRepair(probeAutoRepairHealth());
  const autoRepairDetail = autoRepair.tone === "ok" ? `(${autoRepair.detail})` : `— ${autoRepair.detail}`;
  console.log(`  Auto-repair:  ${toneColor(autoRepair.tone)(autoRepair.summary)} ${chalk.dim(autoRepairDetail)}`);

  // Env hygiene
  const envWarnings = checkEnvHygiene();
  if (envWarnings.length > 0) {
    const varNames = envWarnings.map((w) => w.variable).join(", ");
    console.log(
      `  Env:          ${chalk.yellow(`${envWarnings.length} var(s) may leak`)} ${chalk.dim(`(${varNames})`)}`,
    );
  }

  // Agentfile context
  printAgentfileLines("  ");
  console.log(chalk.dim("  Run `agentbrew status --verbose` for full details.\n"));
}

async function statusVerbose(state: NonNullable<ReturnType<typeof requireState>>): Promise<void> {
  printVerboseAgentsSection(state);
  printAgentRuntime(state, true);
  printHostLines(state, "  ");
  printVerboseModelSection(state);
  printVerboseServersSection(state);
  printMcpmBridgeFailures();
  for (const { name, behind } of knownGitCheckoutLag()) {
    console.log(`  Cached MCP checkout ${JSON.stringify(name)} — ${behind} behind its saved upstream`);
  }
  printMcpHealthSummary("  ");
  printMcpHealChurnLines("  ");
  printCliBuildSummary("  ");
  printPluginAndLinkWarnings(state);
  for (const item of checkRetiredModsDrift()) {
    console.log(`  Mods:         ${chalk.yellow(item.detail)}`);
  }
  printVerboseSourcesSection(state);
  printSkillNameClashes(state, "  ");
  printUnmanagedOutdatedPins(state, "  ");
  printSourceCheckoutWarnings(state);
  printHookStatus("  ");
  printVerboseSkillsSection();
  printVerboseCommandsSection();
  printVerboseInstructionsSection();
  printVerboseCatalogRulesSection();
  printVerbosePluginRulesSection();
  printVerboseHelperScriptsSection();
  printVerboseSyncSection();

  const nativePublication = inspectNativePublicationStatus();
  if (nativePublication === "owner-record-present") {
    console.log("  Native publication: owner record present. Review before recovery.");
  } else if (nativePublication === "unavailable") {
    console.log("  Native publication: owner record could not be verified.");
  }

  const autoRepair = describeAutoRepair(probeAutoRepairHealth());
  const mark = autoRepair.tone === "ok" ? "✓" : "✗";
  console.log(
    chalk.bold("\nDrift Repair") +
      toneColor(autoRepair.tone)(` ${mark} ${autoRepair.summary}`) +
      chalk.dim(` — ${autoRepair.detail}`),
  );

  // Agentfile context
  printAgentfileLines("");
  console.log();
}

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import yaml from "js-yaml";
import {
  type AgentBloatFinding,
  collectAgentBloatFindings,
  lintCommandBloat,
  summarizeAgentBloat,
} from "./agent-bloat-lint.js";
import { AGENTFILE_NAMES, getStateServers, getStateSources, loadAgentfile, validateAgentfileMcp } from "./agentfile.js";
import { isBuiltInSkill, missingBuiltInSkillsDir } from "./catalog/builtin-skill.js";
import { renderDeployRules } from "./catalog/covered-rules.js";
import { loadCatalog } from "./catalog/types.js";
import { errorMessage } from "./core/errors.js";
import { logSkipped } from "./core/logger.js";
import { MCP_INTERSECTION_AGENTS } from "./core/mcp-agent-map.js";
import { detectSecretsInServers } from "./core/secret-detector.js";
import { bareSkillMentions } from "./docs/optional-skill-mentions.js";
import {
  explainGlobalInstructionsSize,
  type InstructionsOwnerKind,
  type InstructionsWriterBytes,
  measureWriterBytes,
} from "./global-instructions-size.js";
import { lintPins } from "./lint-pins.js";
import { getAdapter } from "./mcp/adapters.js";
import { sweepCatalogPins } from "./mcp/catalog-pin-sweep.js";
import { sweepPlaywrightIsolated } from "./mcp/playwright-isolated-sweep.js";
import { sweepMcpConfigs } from "./mcp/resilient-sweep.js";
import { COMMANDS_DIR, SHARED_RULES_PATH } from "./paths.js";
import {
  lintRuleConflicts,
  REPO_GUIDE_BYTE_BUDGET,
  RULE_CONFLICT,
  type RuleSource,
  readRuleSource,
  unmanagedText,
} from "./rules-conflict-lint.js";
import {
  AGENTBREW_WRITTEN_BYTE_BUDGET,
  DEPLOYED_RULES_FILE_BYTE_LIMIT,
  DEPLOYED_RULES_FILE_CHAR_BUDGET,
  findSharedRulesBloat,
  GLOBAL_INSTRUCTIONS_BYTE_BUDGET,
  projectedDeployedRulesSize,
  SHARED_RULES_GROWTH_CHAR_THRESHOLD,
  type SharedRulesBloatFinding,
  sectionTokenBudgetForHeading,
  stripManagedSharedRulesBlocks,
} from "./rules-hygiene.js";
import { offSkillKeys } from "./skills-off.js";
import { getStatePath, loadState } from "./state.js";
import { DEFAULT_TOKEN_WARNING_THRESHOLD, estimateTokens, measureSections } from "./sync/instructions-content.js";
import {
  getCanonicalInstructionsPath,
  getInstructionsSourcePath,
  inspectInstructionsPath,
} from "./sync/instructions-sync.js";
import { getRulesFileTargets } from "./sync/rules-sync.js";
import { findRuleSkillsNotDeployed, getSkillSources } from "./sync/skills-sync.js";
import { AGENT_DEFINITIONS } from "./types.js";
import { ICON_ERROR, ICON_INFO, ICON_SUCCESS, ICON_WARNING } from "./ui/output.js";
import { expandHome } from "./utils.js";

const AGENTFILE_KNOWN_KEYS = new Set([
  "mcp",
  "skills",
  "skillsOff",
  "sources",
  "commands",
  "agents",
  "rules",
  "hooks",
  "recommended",
  "excludeAgents",
  "workSteps",
  "workCheckouts",
  "defaultModel",
  "defaultEffort",
  "modelOverrides",
  "aiderReadSkills",
  "task_backend",
  "repo",
  "project",
  "jira_project",
]);

function findUnknownAgentfileKeys(raw: Record<string, unknown> | undefined): string[] {
  return raw ? Object.keys(raw).filter((key) => !AGENTFILE_KNOWN_KEYS.has(key)) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function catalogYamlPath(): string {
  const agentBrewDir = process.env.AGENTBREW_DIR ?? resolve(join(import.meta.dirname, ".."));
  return join(agentBrewDir, "src", "catalog.yaml");
}

function printSharedRulesBloatFinding(finding: SharedRulesBloatFinding): void {
  if (finding.kind === "duplicate-heading") {
    console.error(
      `  ${ICON_ERROR} shared-rules.md — duplicate ## heading "${finding.heading}" at lines ${finding.lines.join(", ")}; merge into line ${finding.lines[0]}`,
    );
    return;
  }
  if (finding.kind === "repeated-subsection") {
    console.error(
      `  ${ICON_ERROR} shared-rules.md — repeated subsection marker "${finding.marker}" in "${finding.section}" at lines ${finding.lines.join(", ")}; merge into line ${finding.lines[0]}`,
    );
    return;
  }
  const budget = sectionTokenBudgetForHeading(finding.heading);
  console.error(
    `  ${ICON_ERROR} shared-rules.md — section over token budget "${finding.heading}" at line ${finding.line}: ${finding.tokens} tokens > ${budget}`,
  );
}

/** Validate AGENTS.md exists. */
function lintAgentsMd(): { errors: number } {
  const agentsMdPath = getInstructionsSourcePath();
  if (existsSync(agentsMdPath)) {
    console.log(`  ${ICON_SUCCESS} AGENTS.md`);
    return { errors: 0 };
  }
  console.error(`  ${ICON_ERROR} AGENTS.md — not found at ${agentsMdPath}`);
  return { errors: 1 };
}

const OWNER_LABELS: Readonly<Record<InstructionsOwnerKind, string>> = {
  "shared-rules": "shared rules",
  template: "agentbrew template",
  "user-text": "your text outside the agentbrew markers",
};

/** Print which file owns each part of an oversized rules file and its largest sections. */
function printGlobalInstructionsOwners(content: string, targetPath: string): void {
  const { parts, sections } = explainGlobalInstructionsSize(content, {
    "shared-rules": expandHome(SHARED_RULES_PATH),
    template: getInstructionsSourcePath(),
    "user-text": targetPath,
  });
  console.error("      Owners (edit the owner file, then run `agentbrew sync`):");
  for (const part of parts) {
    console.error(`        ${String(part.bytes).padStart(6)} bytes  ${OWNER_LABELS[part.owner]}: ${part.path}`);
  }
  if (sections.length === 0) return;
  console.error("      Largest sections. Move each rule into an on-demand file or a skill, leave a one-line pointer:");
  for (const section of sections) {
    console.error(
      `        ${String(section.bytes).padStart(6)} bytes  ## ${section.heading} (${OWNER_LABELS[section.owner]})`,
    );
  }
}

/** Split a deployed file by writer; only agentbrew's own text has a budget. */
function writerBytes(content: string): InstructionsWriterBytes & { written: number } {
  const names = new Set(loadCatalog().rules.map((rule) => rule.name));
  const bytes = measureWriterBytes(content, names);
  return { ...bytes, written: bytes.instructions + bytes.catalogRules };
}

/** Where the bytes of a deployed file come from. Printed on pass and on failure. */
function printWriterSizes(agentName: string, path: string, bytes: InstructionsWriterBytes): void {
  const parts = [
    `template ${bytes.instructions}`,
    `catalog rules ${bytes.catalogRules}`,
    `owner rules ${bytes.ownerShared}`,
    ...bytes.overlayBlocks.map((block) => `overlay ${block.id} ${block.bytes}`),
    `personal text ${bytes.ownerPersonal}`,
  ];
  console.log(`  ${ICON_INFO} ${agentName} instructions, bytes: ${parts.join(", ")} (${path})`);
}

interface MeasuredInstructions {
  path: string;
  content: string;
  written: number;
  agentNames: Set<string>;
}

/** Read one deployed file and print its sizes, once for each distinct text. */
function measureInstructions(
  agentName: string | undefined,
  path: string,
  measured: Map<string, MeasuredInstructions>,
): void {
  if (!statSync(path, { throwIfNoEntry: false })) return;
  const content = readFileSync(path, "utf-8");
  let file = measured.get(content);
  if (!file) {
    const bytes = writerBytes(content);
    printWriterSizes(agentName ?? "canonical", path, bytes);
    file = { path, content, written: bytes.written, agentNames: new Set() };
    measured.set(content, file);
  }
  if (agentName) file.agentNames.add(agentName);
}

/** Print the one `rule-byte-budget` result of a distinct file, if it has one. */
function reportByteBudget(file: MeasuredInstructions): "error" | "own-error" | "warning" | undefined {
  const bytes = Buffer.byteLength(file.content);
  const reasons: string[] = [];
  if (bytes > DEPLOYED_RULES_FILE_BYTE_LIMIT) {
    reasons.push(`${bytes} bytes > limit ${DEPLOYED_RULES_FILE_BYTE_LIMIT}`);
  }
  if (file.written > AGENTBREW_WRITTEN_BYTE_BUDGET) {
    reasons.push(`agentbrew wrote ${file.written} bytes > ${AGENTBREW_WRITTEN_BYTE_BUDGET}`);
  }
  const level = reasons.length > 0 ? "error" : bytes > GLOBAL_INSTRUCTIONS_BYTE_BUDGET ? "warning" : undefined;
  if (!level) return undefined;
  if (level === "warning") reasons.push(`${bytes} bytes > goal ${GLOBAL_INSTRUCTIONS_BYTE_BUDGET}`);
  const agents = [...file.agentNames].join(", ");
  const icon = level === "error" ? ICON_ERROR : ICON_WARNING;
  console.error(
    `  ${icon} ${file.path} [${RULE_CONFLICT.BYTE_BUDGET}] ${reasons.join("; ")}${agents ? ` (read by ${agents})` : ""}`,
  );
  printGlobalInstructionsOwners(file.content, file.path);
  // Over the total only: the excess is the person's text, not what agentbrew wrote.
  return level === "error" && file.written <= AGENTBREW_WRITTEN_BYTE_BUDGET ? "own-error" : level;
}

/**
 * Size of the deployed global instructions: one result for each distinct text,
 * however many agents read it.
 */
function lintGlobalInstructionBytes(): { errors: number; warnings: number; ownContent: number } {
  const counts = { errors: 0, warnings: 0, ownContent: 0 };
  const state = loadState();
  const targets = [
    { agentName: undefined, expandedPath: getCanonicalInstructionsPath() },
    // lintStateYaml reports malformed state; the canonical file is still measured.
    ...(state && !Array.isArray(state.agents) ? [] : getRulesFileTargets(state)),
  ];
  const measured = new Map<string, MeasuredInstructions>();
  for (const { agentName, expandedPath } of targets) {
    try {
      measureInstructions(agentName, expandedPath, measured);
    } catch {
      console.error(`  ${ICON_ERROR} Cannot measure ${agentName ?? "canonical"} global instructions`);
      counts.errors++;
    }
  }
  for (const file of measured.values()) {
    const level = reportByteBudget(file);
    if (level === "error" || level === "own-error") counts.errors++;
    if (level === "own-error") counts.ownContent++;
    if (level === "warning") counts.warnings++;
  }
  return counts;
}

/** Validate catalog.yaml is valid YAML. */
function lintCatalogYaml(): { errors: number } {
  const catalogPath = catalogYamlPath();
  if (!existsSync(catalogPath)) return { errors: 0 };
  try {
    const content = readFileSync(catalogPath, "utf-8");
    yaml.load(content);
    console.log(`  ${ICON_SUCCESS} src/catalog.yaml`);
    return { errors: 0 };
  } catch (error) {
    const message = errorMessage(error);
    console.error(`  ${ICON_ERROR} src/catalog.yaml — invalid YAML`);
    console.log(`    ${message}`);
    return { errors: 1 };
  }
}

function readCatalogYamlSilent(): unknown | undefined {
  const catalogPath = catalogYamlPath();
  if (!existsSync(catalogPath)) return undefined;
  try {
    return yaml.load(readFileSync(catalogPath, "utf-8"));
  } catch (error) {
    logSkipped("lint/catalog-smoke", error);
    return undefined;
  }
}

function hasValidSmokeCall(value: unknown): boolean {
  return isRecord(value) && typeof value.tool === "string" && value.tool.trim().length > 0;
}

/**
 * A `probeSuppression` states that this server's probe cannot pass and why —
 * Figma, for instance, authenticates per client, so agentbrew's unauthenticated
 * probe never gets past `initialize` and a smoke tool would never be reached.
 * Demanding one anyway would contradict the entry the catalog already carries.
 */
function hasDocumentedProbeSuppression(value: unknown): boolean {
  return isRecord(value) && typeof value.reason === "string" && value.reason.trim().length > 0;
}

function catalogSmokeCallErrors(): string[] {
  const catalog = readCatalogYamlSilent();
  if (!isRecord(catalog) || !Array.isArray(catalog.mcp_servers)) return [];
  const errors: string[] = [];
  for (const server of catalog.mcp_servers) {
    if (!isRecord(server) || server.recommended !== true) continue;
    if (hasValidSmokeCall(server.smokeCall) || hasDocumentedProbeSuppression(server.probeSuppression)) continue;
    const name = typeof server.name === "string" && server.name.trim() ? server.name : "(unnamed MCP)";
    errors.push(`${name}: recommended catalog MCP is missing smokeCall.tool`);
  }
  return errors;
}

function lintCatalogSmokeCalls(): { errors: number } {
  const errors = catalogSmokeCallErrors();
  if (!existsSync(catalogYamlPath())) return { errors: 0 };
  if (errors.length === 0) {
    console.log(`  ${ICON_SUCCESS} catalog MCP smokeCall metadata`);
    return { errors: 0 };
  }
  for (const error of errors) {
    console.error(`  ${ICON_ERROR} src/catalog.yaml — ${error}`);
  }
  return { errors: errors.length };
}

/** Validate Agentfile in cwd if present. */
function lintAgentfile(): { errors: number; warnings: number } {
  const agentfileName = AGENTFILE_NAMES.find((name) => existsSync(join(process.cwd(), name)));
  if (!agentfileName) return { errors: 0, warnings: 0 };

  const agentfilePath = join(process.cwd(), agentfileName);
  try {
    const agentfile = loadAgentfile(process.cwd());
    if (!agentfile) {
      console.error(`  ${ICON_ERROR} ${agentfileName} — failed to parse`);
      return { errors: 1, warnings: 0 };
    }
    const raw = yaml.load(readFileSync(agentfilePath, "utf-8")) as Record<string, unknown> | undefined;
    const unknownKeys = findUnknownAgentfileKeys(raw);
    if (unknownKeys.length > 0) {
      console.log(`  ${ICON_INFO} ${agentfileName} — unknown keys: ${unknownKeys.join(", ")}`);
      return { errors: 0, warnings: 1 };
    }
    const serverCount = agentfile.mcp?.length ?? 0;
    console.log(`  ${ICON_SUCCESS} ${agentfileName} (${serverCount} MCP server(s))`);
    return { errors: 0, warnings: 0 };
  } catch (error) {
    const message = errorMessage(error);
    console.error(`  ${ICON_ERROR} ${agentfileName} — invalid YAML`);
    console.log(`    ${message}`);
    return { errors: 1, warnings: 0 };
  }
}

/** Validate state.yaml structure. */
function lintStateYaml(): { errors: number } {
  const statePath = getStatePath();
  if (!existsSync(statePath)) {
    console.log(`  ${ICON_INFO} state.yaml — not initialized`);
    return { errors: 0 };
  }
  const state = loadState();
  if (!state) {
    console.error(`  ${ICON_ERROR} state.yaml — failed to parse`);
    return { errors: 1 };
  }
  const stateErrors: string[] = [];
  const servers = getStateServers(state);
  if (!Array.isArray(state.agents)) stateErrors.push("agents must be an array");
  if (!Array.isArray(getStateSources(state))) stateErrors.push("sources must be an array");
  if (!Array.isArray(servers)) stateErrors.push("mcpServers must be an array");

  if (stateErrors.length === 0) {
    console.log(`  ${ICON_SUCCESS} state.yaml (${state.agents.length} agents, ${servers.length} MCP servers)`);
    return { errors: 0 };
  }
  console.error(`  ${ICON_ERROR} state.yaml — ${stateErrors.join("; ")}`);
  return { errors: 1 };
}

/** Validate command files in commands dir. */
function lintCommands(): { errors: number; warnings: number } {
  const commandsDir = expandHome(COMMANDS_DIR);
  if (!existsSync(commandsDir)) return { errors: 0, warnings: 0 };

  console.log("");
  console.log(chalk.bold("Commands\n"));
  let commandErrors = 0;
  let commandWarnings = 0;
  try {
    const files = readdirSync(commandsDir).filter((f) => f.endsWith(".md"));
    for (const file of files) {
      const filePath = join(commandsDir, file);
      try {
        const content = readFileSync(filePath, "utf-8");
        if (content.trim().length === 0) {
          console.log(`  ${ICON_INFO} ${file} — empty`);
          commandWarnings++;
          continue;
        }
        for (const finding of lintCommandBloat(content, filePath)) {
          printAgentBloatFinding(finding, file);
          if (finding.severity === "error") commandErrors++;
          else commandWarnings++;
        }
      } catch (e) {
        logSkipped("lint/log", e);
        console.error(`  ${ICON_ERROR} ${file} — unreadable`);
        commandErrors++;
      }
    }
    if (commandErrors === 0) {
      console.log(`  ${ICON_SUCCESS} ${files.length} command(s)`);
    }
  } catch (e) {
    logSkipped("lint/log", e);
    console.error(`  ${ICON_ERROR} commands dir — unreadable`);
    commandErrors++;
  }
  return { errors: commandErrors, warnings: commandWarnings };
}

function printAgentBloatFinding(finding: AgentBloatFinding, label?: string): void {
  const icon = finding.severity === "error" ? ICON_ERROR : ICON_WARNING;
  const target = label ?? finding.path;
  const print = finding.severity === "error" ? console.error : console.log;
  print(`  ${icon} ${target} — ${finding.message}`);
}

/** Lint repo-owned skills, and rule templates for bloat. */
function lintAgentBloat(): { errors: number; warnings: number } {
  console.log("");
  console.log(chalk.bold("Agent bloat\n"));

  const agentBrewDir = process.env.AGENTBREW_DIR ?? resolve(join(import.meta.dirname, ".."));
  const findings = collectAgentBloatFindings({ repoRoot: agentBrewDir });

  if (findings.length === 0) {
    console.log(`  ${ICON_SUCCESS} no bloat findings`);
    return { errors: 0, warnings: 0 };
  }

  const bySeverity = [...findings].sort((a, b) => {
    if (a.severity === b.severity) return a.path.localeCompare(b.path);
    return a.severity === "error" ? -1 : 1;
  });
  for (const finding of bySeverity) printAgentBloatFinding(finding);
  return summarizeAgentBloat(findings);
}

/**
 * Validate MCP config files per agent.
 *
 * Skips agents in {@link MCP_INTERSECTION_AGENTS} — those are mcpm-managed
 * (slice 4a of `delegate-mcp-to-mcpm`); their configs are validated by
 * `mcpm doctor` instead. Only carve-out agents (overlay-desktop,
 * copilot, opencode, kiro, amp) get an agentbrew-side MCP config check.
 */
function lintMcpConfigs(): { errors: number } {
  console.log("");
  console.log(chalk.bold("MCP configs\n"));
  let mcpErrors = 0;
  const mcpAgents = AGENT_DEFINITIONS.filter((a) => a.mcpConfig !== undefined && !MCP_INTERSECTION_AGENTS.has(a.name));
  for (const agent of mcpAgents) {
    if (!agent.mcpConfig) continue;
    const configPath = expandHome(agent.mcpConfig);
    if (!existsSync(configPath)) continue;
    try {
      const adapter = getAdapter(agent);
      adapter.readEntries(configPath, agent.mcpKey ?? "mcpServers");
      console.log(`  ${ICON_SUCCESS} ${agent.name}`);
    } catch (error) {
      const message = errorMessage(error);
      console.error(`  ${ICON_ERROR} ${agent.name} — ${message}`);
      mcpErrors++;
    }
  }
  return { errors: mcpErrors };
}

function lintDeployedSizeBudget(sharedRules: string): { errors: number; warnings: number } {
  const instructionsPath = getInstructionsSourcePath();
  let instructions = "";
  try {
    instructions = existsSync(instructionsPath) ? readFileSync(instructionsPath, "utf-8") : "";
  } catch (e) {
    logSkipped("lint/deployed-size-instructions", e);
  }
  const deployRules = renderDeployRules(sharedRules);
  const projected = projectedDeployedRulesSize(instructions, deployRules);
  if (projected <= DEFAULT_TOKEN_WARNING_THRESHOLD) return { errors: 0, warnings: 0 };

  const overHardBudget = projected > DEPLOYED_RULES_FILE_CHAR_BUDGET;
  const print = overHardBudget ? console.error : console.log;
  const icon = overHardBudget ? ICON_ERROR : ICON_WARNING;
  const budget = overHardBudget
    ? `> ${DEPLOYED_RULES_FILE_CHAR_BUDGET.toLocaleString()} char budget (agents warn/degrade above this)`
    : `> ${DEFAULT_TOKEN_WARNING_THRESHOLD.toLocaleString()} chars (soft target)`;
  print(`  ${icon} deployed rules file projected at ~${projected.toLocaleString()} chars ${budget}`);
  const sections = measureSections(deployRules).slice(0, 3);
  for (const section of sections) {
    print(`      ${section.heading.padEnd(40)} ~${estimateTokens(section.chars).toLocaleString()} tokens`);
  }
  print(
    chalk.dim(
      "      Trim shared rules / Agentfile rules: blocks, run `agentbrew rules dedupe`, or move detail into skills.",
    ),
  );
  return overHardBudget ? { errors: 1, warnings: 0 } : { errors: 0, warnings: 1 };
}

function hasOpenContextTrimTask(tasksContent: string): boolean {
  const lines = tasksContent.split("\n");
  let inOpen = false;
  for (const line of lines) {
    if (/^- \[ \]/.test(line)) inOpen = true;
    if (/^- \[x\]/i.test(line)) inOpen = false;
    if (inOpen && /(trim-|context-budget|token-budget)/i.test(line)) return true;
  }
  return false;
}

/** Error text that names the fix: commit the baseline or trim, plus a trim task only where a TASKS.md exists. */
function sharedRulesGrowthErrorMessage(delta: number, hasTasksFile: boolean): string {
  const deployed = expandHome(SHARED_RULES_PATH);
  const fix = `if the growth is intended, copy ${deployed} to docs/shared-rules.md in the agentbrew repo and commit it; otherwise trim it`;
  const trimTask = hasTasksFile ? ", or add an open trim/context-budget task in TASKS.md" : "";
  return `shared-rules.md grew ~${estimateTokens(delta).toLocaleString()} tokens vs docs/shared-rules.md; ${fix}${trimTask}`;
}

function lintSharedRulesBaselineGrowth(content: string): { errors: number; warnings: number } {
  const agentBrewDir = process.env.AGENTBREW_DIR ?? resolve(join(import.meta.dirname, ".."));
  const baselinePath = join(agentBrewDir, "docs", "shared-rules.md");
  const tasksPath = join(agentBrewDir, "TASKS.md");
  if (!existsSync(baselinePath)) return { errors: 0, warnings: 0 };

  let baseline = "";
  try {
    baseline = readFileSync(baselinePath, "utf-8");
  } catch (e) {
    logSkipped("lint/shared-rules-baseline", e);
    return { errors: 0, warnings: 0 };
  }

  const delta =
    Buffer.byteLength(stripManagedSharedRulesBlocks(content), "utf-8") -
    Buffer.byteLength(stripManagedSharedRulesBlocks(baseline), "utf-8");
  if (delta <= SHARED_RULES_GROWTH_CHAR_THRESHOLD) return { errors: 0, warnings: 0 };

  let tasksContent: string | undefined;
  if (existsSync(tasksPath)) {
    tasksContent = "";
    try {
      tasksContent = readFileSync(tasksPath, "utf-8");
    } catch (e) {
      logSkipped("lint/tasks-md", e);
    }
  }

  if (tasksContent !== undefined && hasOpenContextTrimTask(tasksContent)) {
    console.log(
      `  ${ICON_WARNING} shared-rules.md grew ~${estimateTokens(delta).toLocaleString()} tokens vs docs/shared-rules.md baseline — open context-budget trim task linked`,
    );
    return { errors: 0, warnings: 1 };
  }

  console.error(`  ${ICON_ERROR} ${sharedRulesGrowthErrorMessage(delta, tasksContent !== undefined)}`);
  return { errors: 1, warnings: 0 };
}

/** Validate shared rules file. */
function lintSharedRules(): { errors: number; warnings: number } {
  console.log("");
  console.log(chalk.bold("Shared rules\n"));
  const sharedRulesPath = expandHome(SHARED_RULES_PATH);
  if (!existsSync(sharedRulesPath)) {
    console.log(`  ${chalk.dim("○")} shared-rules.md — not found`);
    return { errors: 0, warnings: 0 };
  }
  try {
    const content = readFileSync(sharedRulesPath, "utf-8");
    if (content.trim().length === 0) {
      console.log(`  ${ICON_INFO} shared-rules.md — empty`);
      return { errors: 0, warnings: 1 };
    }
    const bloatFindings = findSharedRulesBloat(content);
    const statusIcon = bloatFindings.length > 0 ? ICON_INFO : ICON_SUCCESS;
    console.log(`  ${statusIcon} shared-rules.md (${content.split("\n").length} lines)`);
    for (const finding of bloatFindings) printSharedRulesBloatFinding(finding);
    const budgetResult = lintDeployedSizeBudget(content);
    const growthResult = lintSharedRulesBaselineGrowth(content);
    return {
      errors: bloatFindings.length + budgetResult.errors + growthResult.errors,
      warnings: budgetResult.warnings + growthResult.warnings,
    };
  } catch (e) {
    logSkipped("lint/log", e);
    console.error(`  ${ICON_ERROR} shared-rules.md — unreadable`);
    return { errors: 1, warnings: 0 };
  }
}

/** Agent rules files that are separate files, not links to the canonical one. */
function separateInstructionCopies(
  canonical: RuleSource,
  canonicalPath: string,
): { canonical: RuleSource; copy: RuleSource }[] {
  const files = [...new Set(AGENT_DEFINITIONS.map((agent) => agent.rulesFile).filter((f): f is string => !!f))];
  return files
    .filter((file) => inspectInstructionsPath(expandHome(file), canonicalPath) === "separate")
    .map((file) => readRuleSource(file))
    .filter((copy): copy is RuleSource => !!copy && unmanagedText(copy.content) !== "")
    .map((copy) => ({ canonical, copy }));
}

/**
 * One owner per rule: duplicates, one-owner topics, missing paths, retired
 * names, byte budgets, and drift between deployed copies. See
 * docs/rule-ownership.md.
 */
export function lintRuleOwnership(cwd = process.cwd()): { errors: number; warnings: number } {
  const { errors, warnings } = ownershipCounts(cwd);
  return { errors, warnings };
}

/** `ownContent`: the errors that come only from the person's own long instructions. */
function ownershipCounts(cwd: string): { errors: number; warnings: number; ownContent: number } {
  console.log("");
  console.log(chalk.bold("Rule conflicts\n"));
  const canonicalPath = getCanonicalInstructionsPath();
  const bytes = lintGlobalInstructionBytes();
  const pins = lintPins(cwd);
  for (const message of pins) console.error(message);
  bytes.errors += pins.length;
  const canonical = readRuleSource(canonicalPath, { homePaths: true });
  const sources: RuleSource[] = canonical ? [canonical] : [];
  const repoGuide = readRuleSource(join(cwd, "AGENTS.md"), { budgetBytes: REPO_GUIDE_BYTE_BUDGET, repoRoot: cwd });
  if (repoGuide && resolve(repoGuide.path) !== canonicalPath) sources.push(repoGuide);
  const copies = canonical ? separateInstructionCopies(canonical, canonicalPath) : [];
  if (sources.length === 0) {
    console.log(`  ${chalk.dim("○")} no deployed instructions found`);
    return bytes;
  }
  const findings = lintRuleConflicts(sources, { copies });
  if (findings.length === 0) {
    console.log(`  ${ICON_SUCCESS} ${sources.length + copies.length} file(s): each rule has one owner`);
    return bytes;
  }
  for (const f of findings) {
    console.error(`  ${ICON_ERROR} ${f.path}${f.line ? `:${f.line}` : ""} [${f.ruleId}] ${f.message}`);
  }
  return { ...bytes, errors: bytes.errors + findings.length };
}

/** Fail when a rule names a built-in skill that sync would not deploy; warn for other skills. */
function lintRuleSkillNames(): { errors: number; warnings: number } {
  const catalogNames = loadCatalog().skills.map((skill) => skill.name);
  const state = loadState() ?? undefined;
  const missing = findRuleSkillsNotDeployed(state, catalogNames);
  const root = process.env.AGENTBREW_DIR ?? resolve(join(import.meta.dirname, ".."));
  let pointerWarnings = 0;
  try {
    for (const pointer of bareSkillMentions(root, [...offSkillKeys(state)].filter(Boolean))) {
      console.log(`  ${ICON_WARNING} skillsOff: add an "if installed" fallback at ${pointer}`);
      pointerWarnings++;
    }
  } catch (error) {
    logSkipped("lint/skills-off-pointers", error);
    console.log(`  ${ICON_WARNING} Could not check instructions for skillsOff pointers`);
    pointerWarnings++;
  }
  let errors = 0;
  for (const name of missing) {
    const builtIn = isBuiltInSkill(name);
    if (builtIn) errors++;
    const icon = builtIn ? ICON_ERROR : ICON_WARNING;
    console.log(`  ${icon} rules name the skill \`${name}\`, but no source installs it — agentbrew install ${name}`);
  }
  return { errors: errors + lintBuiltInSkillsDir(), warnings: pointerWarnings + missing.length - errors };
}

/** Fail when this install lacks the built-in skills folder; returns the error count. */
function lintBuiltInSkillsDir(): number {
  const lost = missingBuiltInSkillsDir();
  if (!lost) return 0;
  console.log(`  ${ICON_ERROR} the built-in skills folder is missing: ${lost} — reinstall agentbrew`);
  return 1;
}

/** Validate skill sources are accessible. */
function lintSkillSources(): void {
  console.log("");
  console.log(chalk.bold("Skill sources\n"));
  const sources = getSkillSources();
  for (const source of sources) {
    const sourcePath = source.path;
    if (existsSync(sourcePath)) {
      const skills = source.scanner(sourcePath);
      console.log(`  ${ICON_SUCCESS} ${source.label} (${skills.length} skills)`);
    } else {
      console.log(`  ${chalk.dim("○")} ${source.label} — not found`);
    }
  }
}

/**
 * Scan every detected agent's MCP config for bare `${VAR}` placeholders.
 *
 * Mirrors the drift check (`checkBarePlaceholdersDrift`) but runs as part of `agentbrew
 * lint` so CI / `npm run verify` fail when bare placeholders are present. Doesn't
 * auto-fix — that's the drift+sync path. Lint's job is to fail loudly so a regression
 * (e.g. a new catalog entry written without `:-` default by a future tool) shows up
 * in the verify gate before it lands.
 *
 * Why dry-run: lint must be side-effect-free per AGENTS.md "Verify gate" semantics.
 */
function lintBarePlaceholders(): { errors: number } {
  console.log("");
  console.log(chalk.bold("Resilient placeholders\n"));
  const state = loadState();
  if (!state) {
    console.log(`  ${chalk.dim("○")} state.yaml — not initialized`);
    return { errors: 0 };
  }
  // Defensive: lintStateYaml already reports malformed state, so just skip this section
  // when agents isn't an array. Avoids cascading the same "state.yaml malformed" error
  // through every downstream section.
  if (!Array.isArray(state.agents)) {
    console.log(`  ${chalk.dim("○")} skipped — state.yaml structural issues reported above`);
    return { errors: 0 };
  }
  const detected = state.agents.filter((a) => a.detected);
  const sweep = sweepMcpConfigs({ dryRun: true, detected });
  if (sweep.length === 0) {
    console.log(`  ${ICON_SUCCESS} no bare \${VAR} placeholders in any detected agent's MCP config`);
    return { errors: 0 };
  }
  let total = 0;
  for (const result of sweep) {
    const uniqueVars = Array.from(new Set(result.findings.map((f) => f.varName))).sort();
    console.error(
      `  ${ICON_ERROR} ${chalk.yellow(result.agentName)} — ${result.findings.length} bare \${VAR} placeholder(s) [${uniqueVars.join(", ")}]`,
    );
    total += result.findings.length;
  }
  console.log(
    chalk.dim(
      `\n  Strict env-var interpolators importing agent MCP configs crash on bare \${VAR} when the var is unset.\n  Run ${chalk.white("agentbrew sync")} to rewrite ${total} placeholder(s) to the resilient \${VAR:-} form.\n`,
    ),
  );
  return { errors: sweep.length };
}

/**
 * Scan every detected agent's MCP config for Playwright entries missing `--isolated`.
 *
 * Mirrors the drift check (`checkPlaywrightIsolatedDrift`) but runs as part of `agentbrew
 * lint` so CI / `npm run verify` fail when an entry is missing the flag. Doesn't
 * auto-fix — that's the drift+sync path. Lint's job is to fail loudly so a regression
 * (e.g. a new project gets a playwright entry via Claude Code's UI without `--isolated`)
 * shows up in the verify gate before it bites a user.
 */
function lintPlaywrightIsolated(): { errors: number } {
  console.log("");
  console.log(chalk.bold("Playwright --isolated\n"));
  const state = loadState();
  if (!state) {
    console.log(`  ${chalk.dim("○")} state.yaml — not initialized`);
    return { errors: 0 };
  }
  if (!Array.isArray(state.agents)) {
    console.log(`  ${chalk.dim("○")} skipped — state.yaml structural issues reported above`);
    return { errors: 0 };
  }
  const detected = state.agents.filter((a) => a.detected);
  const sweep = sweepPlaywrightIsolated({ dryRun: true, detected });
  if (sweep.length === 0) {
    console.log(`  ${ICON_SUCCESS} every detected agent's Playwright MCP entries use --isolated`);
    return { errors: 0 };
  }
  let total = 0;
  for (const result of sweep) {
    console.error(
      `  ${ICON_ERROR} ${chalk.yellow(result.agentName)} — ${result.findings.length} Playwright MCP entr${result.findings.length === 1 ? "y" : "ies"} missing --isolated`,
    );
    total += result.findings.length;
  }
  console.log(
    chalk.dim(
      `\n  Persistent Playwright profiles collide when multiple agents run concurrently in the same repo (playwright #40419).\n  Run ${chalk.white("agentbrew sync")} to append --isolated to ${total} entr${total === 1 ? "y" : "ies"}.\n`,
    ),
  );
  return { errors: sweep.length };
}

function lintCatalogPins(): { errors: number } {
  console.log("");
  console.log(chalk.bold("Catalog MCP pins\n"));
  const state = loadState();
  if (!state) {
    console.log(`  ${chalk.dim("○")} state.yaml — not initialized`);
    return { errors: 0 };
  }
  if (!Array.isArray(state.agents)) {
    console.log(`  ${chalk.dim("○")} skipped — state.yaml structural issues reported above`);
    return { errors: 0 };
  }
  const detected = state.agents.filter((agent) => agent.detected);
  const sweep = sweepCatalogPins({ dryRun: true, detected });
  if (sweep.length === 0) {
    console.log(`  ${ICON_SUCCESS} every detected agent's catalog MCP entries are on the catalog's pin`);
    return { errors: 0 };
  }
  let total = 0;
  for (const result of sweep) {
    console.error(
      `  ${ICON_ERROR} ${chalk.yellow(result.agentName)} — ${result.findings.length} outdated catalog MCP entr${result.findings.length === 1 ? "y" : "ies"}`,
    );
    total += result.findings.length;
  }
  console.log(
    chalk.dim(
      `\n  Run ${chalk.white("agentbrew sync")} to re-pin ${total} catalog MCP entr${total === 1 ? "y" : "ies"}.\n`,
    ),
  );
  return { errors: sweep.length };
}

/** Scan state.yaml MCP servers for hardcoded secrets that should use placeholders. */
function lintSecrets(): { errors: number } {
  console.log("");
  console.log(chalk.bold("Secrets\n"));
  const statePath = getStatePath();
  if (!existsSync(statePath)) {
    console.log(`  ${chalk.dim("○")} state.yaml — not initialized`);
    return { errors: 0 };
  }
  const state = loadState();
  if (!state) {
    console.log(`  ${chalk.dim("○")} state.yaml — could not load`);
    return { errors: 0 };
  }
  const servers = getStateServers(state);
  if (!Array.isArray(servers) || servers.length === 0) {
    console.log(`  ${ICON_SUCCESS} no MCP servers to scan`);
    return { errors: 0 };
  }
  const findings = detectSecretsInServers(servers);
  if (findings.length === 0) {
    console.log(`  ${ICON_SUCCESS} no hardcoded secrets detected`);
    return { errors: 0 };
  }
  for (const finding of findings) {
    console.error(`  ${ICON_WARNING} ${chalk.yellow(finding.location)}.${finding.field} — ${finding.pattern}`);
  }
  console.log(chalk.dim(`\n  Use \${VAR} placeholders instead of hardcoded secrets.`));
  console.log(chalk.dim(`  Run ${chalk.white("agentbrew setup")} to configure secrets via env vars or Keychain.\n`));
  return { errors: findings.length };
}

/**
 * The agentbrew lint counts without any output, for snapshots and status lines
 * that must match `agentbrew lint`. Console output is muted only for the
 * duration of this call (call scope) and restored afterward.
 */
export function silentLintCounts(): { errors: number; warnings: number } {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  const mute = () => {};
  console.log = mute;
  console.warn = mute;
  console.error = mute;
  try {
    return lintCounts();
  } finally {
    console.log = saved.log;
    console.warn = saved.warn;
    console.error = saved.error;
  }
}

/** Run every lint check, print the results, and return the error and warning counts. */
export function lintCounts(): { errors: number; warnings: number } {
  const { errors, warnings } = runLint();
  return { errors, warnings };
}

function runLint(): { errors: number; warnings: number; ownContent: number } {
  let errors = 0;
  let warnings = 0;

  console.log(chalk.bold("\nValidating agentbrew config...\n"));

  errors += lintAgentsMd().errors;
  errors += lintCatalogYaml().errors;
  errors += lintCatalogSmokeCalls().errors;

  const agentfileResult = lintAgentfile();
  errors += agentfileResult.errors;
  warnings += agentfileResult.warnings;

  errors += lintStateYaml().errors;
  errors += lintMcpConfigs().errors;

  const rulesResult = lintSharedRules();
  errors += rulesResult.errors;
  warnings += rulesResult.warnings;

  const ownershipResult = ownershipCounts(process.cwd());
  errors += ownershipResult.errors;
  warnings += ownershipResult.warnings;

  const commandsResult = lintCommands();
  errors += commandsResult.errors;
  warnings += commandsResult.warnings;

  lintSkillSources();

  const ruleSkillResult = lintRuleSkillNames();
  errors += ruleSkillResult.errors;
  warnings += ruleSkillResult.warnings;

  const bloatResult = lintAgentBloat();
  errors += bloatResult.errors;
  warnings += bloatResult.warnings;

  errors += lintBarePlaceholders().errors;
  errors += lintCatalogPins().errors;
  errors += lintPlaywrightIsolated().errors;
  const secretErrors = lintSecrets().errors;
  errors += secretErrors;
  const ownContent = ownershipResult.ownContent + secretErrors;

  console.log("");
  if (errors === 0 && warnings === 0) {
    console.log(chalk.green("All config valid"));
  } else if (errors === 0) {
    console.log(chalk.yellow(`${warnings} warning(s), no errors`));
  } else {
    console.error(chalk.red(`${errors} error(s), ${warnings} warning(s)`));
  }

  return { errors, warnings, ownContent };
}

/**
 * Run every lint check and print the results; true when there are no errors.
 * `ownContentWarns` is for the installer: findings in the person's own files
 * (a literal token, long instructions) are not a broken install.
 */
export function lint(options: { ownContentWarns?: boolean } = {}): boolean {
  const { errors, ownContent } = runLint();
  if (errors === 0) return true;
  if (!options.ownContentWarns || errors > ownContent) return false;
  console.log(
    chalk.yellow("These are in your own files, so they do not fail this check. Fix them, then run `agentbrew lint`."),
  );
  return true;
}

/**
 * Validate MCP configs silently, returning error messages.
 *
 * Mirrors {@link lintMcpConfigs} — skips intersection agents because they're
 * validated by `mcpm doctor` (slice 4a of `delegate-mcp-to-mcpm`).
 */
function validateMcpConfigs(): string[] {
  const errors: string[] = [];
  const mcpAgents = AGENT_DEFINITIONS.filter((a) => a.mcpConfig !== undefined && !MCP_INTERSECTION_AGENTS.has(a.name));
  for (const agent of mcpAgents) {
    if (!agent.mcpConfig) continue;
    const configPath = expandHome(agent.mcpConfig);
    if (!existsSync(configPath)) continue;
    try {
      const adapter = getAdapter(agent);
      adapter.readEntries(configPath, agent.mcpKey ?? "mcpServers");
    } catch (e) {
      logSkipped("lint/readEntries", e);
      errors.push(`${agent.name} MCP config invalid`);
    }
  }
  return errors;
}

/** Validate Agentfile in cwd silently, returning errors and warnings. */
function validateAgentfileSilent(): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const agentfileName = AGENTFILE_NAMES.find((name) => existsSync(join(process.cwd(), name)));
  if (!agentfileName) return { errors, warnings };
  try {
    const agentfile = loadAgentfile(process.cwd());
    if (!agentfile) {
      errors.push(`${agentfileName} failed to parse`);
    } else {
      const raw = yaml.load(readFileSync(join(process.cwd(), agentfileName), "utf-8")) as
        | Record<string, unknown>
        | undefined;
      const unknownKeys = findUnknownAgentfileKeys(raw);
      if (unknownKeys.length > 0) {
        warnings.push(`${agentfileName} has unknown keys: ${unknownKeys.join(", ")}`);
      }

      // Validate MCP entries against catalog
      const mcpWarnings = validateAgentfileMcp(agentfile);
      for (const w of mcpWarnings) {
        warnings.push(w.message);
      }
    }
  } catch (e) {
    logSkipped("lint/push", e);
    errors.push(`${agentfileName} invalid YAML`);
  }
  return { errors, warnings };
}

/** Scan state.yaml MCP servers for hardcoded secrets silently, returning errors. */
function validateSecretsSilent(): string[] {
  const statePath = getStatePath();
  if (!existsSync(statePath)) return [];
  const state = loadState();
  if (!state) return [];
  const servers = getStateServers(state);
  if (!Array.isArray(servers)) return [];
  return detectSecretsInServers(servers).map(
    (f) => `${f.location}.${f.field}: possible ${f.pattern} — use \${VAR} placeholder`,
  );
}

/** Scan detected agents' MCP configs for bare `${VAR}` silently, returning errors. */
function validateBarePlaceholdersSilent(): string[] {
  const state = loadState();
  if (!state || !Array.isArray(state.agents)) return [];
  const detected = state.agents.filter((a) => a.detected);
  return sweepMcpConfigs({ dryRun: true, detected }).map(
    (r) => `${r.agentName}: ${r.findings.length} bare \${VAR} placeholder(s) — strict importers crash on missing vars`,
  );
}

/** Scan detected agents' MCP configs for Playwright entries missing --isolated, returning errors. */
function validatePlaywrightIsolatedSilent(): string[] {
  const state = loadState();
  if (!state || !Array.isArray(state.agents)) return [];
  const detected = state.agents.filter((a) => a.detected);
  return sweepPlaywrightIsolated({ dryRun: true, detected }).map(
    (r) =>
      `${r.agentName}: ${r.findings.length} Playwright MCP entr${r.findings.length === 1 ? "y" : "ies"} missing --isolated — persistent profile collides under concurrent multi-agent use`,
  );
}

function validateCatalogPinsSilent(): string[] {
  const state = loadState();
  if (!state || !Array.isArray(state.agents)) return [];
  const detected = state.agents.filter((agent) => agent.detected);
  return sweepCatalogPins({ dryRun: true, detected }).map(
    (result) =>
      `${result.agentName}: ${result.findings.length} outdated catalog MCP entr${result.findings.length === 1 ? "y" : "ies"}`,
  );
}

/** Lightweight config validation — returns error/warning counts without printing. */
export function validateConfig(): { errors: number; warnings: number; details: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  const statePath = getStatePath();
  if (existsSync(statePath)) {
    const state = loadState();
    if (!state) errors.push("state.yaml failed to parse");
  }

  const agentfileResult = validateAgentfileSilent();
  errors.push(...agentfileResult.errors);
  warnings.push(...agentfileResult.warnings);

  errors.push(...validateMcpConfigs());
  errors.push(...catalogSmokeCallErrors());
  errors.push(...validateSecretsSilent());
  errors.push(...validateBarePlaceholdersSilent());
  errors.push(...validateCatalogPinsSilent());
  errors.push(...validatePlaywrightIsolatedSilent());

  return {
    errors: errors.length,
    warnings: warnings.length,
    details: [...errors, ...warnings],
  };
}

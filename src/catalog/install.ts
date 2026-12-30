import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { select } from "@inquirer/prompts";
import chalk from "chalk";
import { mcpRegistryEnabled, resolveRegistryServer } from "../adapters/mcp-registry.js";
import { getStateSources, installToProject } from "../agentfile.js";
import { cliNotFound } from "../core/cli-error.js";
import { redactUrlCredentials } from "../core/redact-url.js";
import { COMMANDS_DIR } from "../paths.js";
import { loadState, requireState, saveState } from "../state.js";
import { formatSuggestion } from "../suggest.js";
import {
  extractManagedSection,
  getRulesTargets,
  getSharedRulesPath,
  loadSharedRules,
  saveSharedRules,
} from "../sync/rules-sync.js";
import { indexSourceNow } from "../sync/soft-update.js";
import type { AgentBrewState, Source } from "../types.js";
import { ICON_INFO, ICON_SUCCESS } from "../ui/output.js";
import { refreshInstalledSkills } from "../update.js";
import { expandHome } from "../utils.js";
import { isBuiltInSkill } from "./builtin-skill.js";
import { findBundle, missingBundleMembers } from "./bundles.js";
import { installClaudePlugin } from "./claude-plugin.js";
import {
  addRuleToSharedRules,
  installCliTool,
  installMcpServer,
  installRule,
  refreshRecommendedCatalogRules,
} from "./install-other.js";
import { installFromSource, installSkill, isAlreadyInstalled } from "./install-skill.js";
import type {
  Catalog,
  CatalogCliTool,
  CatalogDeprecation,
  CatalogMcpServer,
  CatalogRule,
  CatalogSkill,
} from "./types.js";
import { type CatalogBundle, loadCatalog } from "./types.js";

/**
 * Stderr-warn at install time when a catalog entry carries a `deprecated:`
 * marker. Names the deprecation date + reason and (when available) the
 * replacement id-or-URL so the user can switch in one step. Quiet for
 * current (non-deprecated) entries — they're the common path.
 *
 * Stderr (not stdout) so the warning shows even when stdout is piped to
 * another tool, and so structured-output consumers see it on a distinct
 * channel from the install's per-step messages.
 *
 * Surfaced 2026-05-25 ecosystem audit (subagent report § 14) — see
 * `CatalogDeprecation` JSDoc in src/catalog/types.ts.
 */
export function warnIfDeprecated(name: string, kind: string, entry: { deprecated?: CatalogDeprecation }): void {
  if (!entry.deprecated) return;
  const { since, reason, replacement } = entry.deprecated;
  const header = chalk.yellow(`⚠  ${kind} '${name}' is deprecated (since ${since})`);
  console.error(header);
  console.error(`   ${chalk.dim("Reason:")} ${reason}`);
  if (replacement) {
    console.error(`   ${chalk.dim("Replacement:")} ${chalk.cyan(replacement)}`);
  } else {
    console.error(`   ${chalk.dim("Replacement: none available — entry is being removed")}`);
  }
}

/** Max characters shown when previewing a catalog item description. */
const DESCRIPTION_PREVIEW_LENGTH = 60;

/**
 * Truncate a description to `max` chars, adding "…" when truncation happens,
 * and preferring to break at a word boundary. Keeps the UI honest — users
 * know there's more, and they don't see `hypothesize → f` mid-word.
 */
function previewDescription(description: string, max: number = DESCRIPTION_PREVIEW_LENGTH): string {
  const text = description.trim();
  if (text.length <= max) return text;
  // Reserve 1 char for the ellipsis.
  const limit = max - 1;
  // Find the last whitespace at or before `limit` to break on a word.
  const slice = text.slice(0, limit);
  const lastSpace = slice.lastIndexOf(" ");
  // If breaking on a word would eat more than ~30% of the budget, fall back to
  // a hard char cut (prevents cases like a 60-char single word collapsing to 10).
  const wordCut = lastSpace > limit * 0.7 ? slice.slice(0, lastSpace).trimEnd() : slice.trimEnd();
  return `${wordCut}…`;
}

// ── Install summary collector ────────────────────────────────────────────────
// Accumulates repeated messages across batch installs for a single summary line.

export interface InstallSummary {
  /** Skills that were already installed (batched for a single summary line). */
  alreadyInstalled: string[];
  /** Source URLs that failed -> number of skills skipped from each. */
  failedSourceSkips: Map<string, number>;
}

export const installSummary: InstallSummary = {
  alreadyInstalled: [],
  failedSourceSkips: new Map(),
};

/** Reset the install summary so independent `install()` calls don't leak state. */
function resetInstallSummary(): void {
  installSummary.alreadyInstalled.length = 0;
  installSummary.failedSourceSkips.clear();
}

export function flushInstallSummary(): void {
  if (installSummary.alreadyInstalled.length > 0) {
    const count = installSummary.alreadyInstalled.length;
    console.log(`  ${ICON_SUCCESS} ${count} skill${count > 1 ? "s" : ""} already installed (skipped)`);
    installSummary.alreadyInstalled.length = 0;
  }
  for (const [url, count] of installSummary.failedSourceSkips) {
    if (count > 0) {
      console.error(
        chalk.yellow(
          `  ⚠ ${redactUrlCredentials(url)}: ${count} skill${count > 1 ? "s" : ""} skipped (source unreachable)`,
        ),
      );
    }
  }
  installSummary.failedSourceSkips.clear();
}

/** Displays popular catalog items when no install name is provided. */
function showPopularItems(catalog: Catalog): void {
  const recommendedSkills = catalog.skills.filter((s) => s.recommended).slice(0, 5);
  const recommendedMcp = catalog.mcp_servers.filter((s) => s.recommended).slice(0, 3);

  console.log(chalk.bold("\nPopular skills:\n"));
  for (const skill of recommendedSkills) {
    console.log(
      `  ${chalk.cyan(skill.name)} ${chalk.yellow("★")}  ${chalk.dim(previewDescription(skill.description))}`,
    );
  }

  if (recommendedMcp.length > 0) {
    console.log(chalk.bold("\nPopular MCP servers:\n"));
    for (const server of recommendedMcp) {
      console.log(
        `  ${chalk.cyan(server.name)} ${chalk.yellow("★")}  ${chalk.dim(previewDescription(server.description))}`,
      );
    }
  }

  console.log(chalk.bold("\nInstall:\n"));
  console.log("  agentbrew install <name>            Install one item");
  console.log("  agentbrew install --recommended      Install all recommended");
  console.log("  agentbrew catalog                    Browse everything");
  console.log();
}

/** Handles install from a specific source specified via --from flag. */
async function installFromSpecificSource(
  state: NonNullable<ReturnType<typeof requireState>>,
  name: string,
  from: string,
  dryRun: boolean,
): Promise<void> {
  const source = getStateSources(state).find((s) => s.url === from);
  if (!source) {
    cliNotFound(
      redactUrlCredentials(from),
      "in registered sources",
      "Run `agentbrew status` to list available sources.",
    );
    return;
  }
  const item = (source.availableItems ?? []).find((i) => i.type === "skill" && i.name === name);
  if (!item) {
    cliNotFound(
      name,
      `in source '${redactUrlCredentials(from)}'`,
      "Run `agentbrew sync --pull` to refresh the source index.",
    );
    return;
  }
  if (dryRun) {
    showSimpleDryRun("skill", name, `from ${redactUrlCredentials(source.url)}`);
    return;
  }
  await installFromSource(source, name, installSummary);
}

/** Displays dry-run output for an MCP server install, including env vars. */
function showMcpDryRun(server: CatalogMcpServer): void {
  console.log(chalk.bold("\nDry run — install\n"));
  console.log(`  ${chalk.blue("~")} Would install MCP server ${chalk.cyan(server.name)}`);
  // stdio entries print `command args`; http-transport entries print the url.
  const transportLine = server.url ?? `${server.command ?? ""} ${(server.args ?? []).join(" ")}`.trim();
  console.log(chalk.dim(`    ${transportLine}`));
  if (Object.keys(server.env ?? {}).length > 0) {
    console.log(chalk.dim(`    env: ${Object.keys(server.env ?? {}).join(", ")}`));
  }
  console.log();
}

/** Displays a simple dry-run message for skill, rule, or CLI tool installs. */
function showSimpleDryRun(type: string, name: string, suffix?: string): void {
  console.log(chalk.bold("\nDry run — install\n"));
  console.log(`  ${chalk.blue("~")} Would install ${type} ${chalk.cyan(name)}${suffix ? ` ${suffix}` : ""}`);
  console.log();
}

/** Searches all cached sources for a skill and installs it, or shows not-found suggestions. */
async function searchAndInstallFromSources(
  state: NonNullable<ReturnType<typeof requireState>>,
  catalog: Catalog,
  name: string,
  dryRun: boolean,
): Promise<void> {
  const matches = findInAllSources(state, name);
  if (dryRun && matches.length > 0) {
    for (const { source } of matches) {
      showSimpleDryRun("skill", name, `from ${redactUrlCredentials(source.url)}`);
    }
    return;
  }
  if (matches.length === 1) {
    await installFromSource(matches[0].source, name, installSummary);
    return;
  }
  if (matches.length > 1) {
    console.log(chalk.yellow(`\n'${name}' found in ${matches.length} sources:\n`));
    const chosen = await select({
      message: `Install '${name}' from which source?`,
      choices: matches.map((m) => ({
        name: `${redactUrlCredentials(m.source.url)} — ${m.item.description || "no description"}`,
        value: m.source.url,
      })),
    });
    const match = matches.find((m) => m.source.url === chosen);
    if (match) {
      await installFromSource(match.source, name, installSummary);
    }
    return;
  }
  const allNames = [
    ...catalog.skills.map((s) => s.name),
    ...catalog.mcp_servers.map((s) => s.name),
    ...catalog.rules.map((r) => r.name),
    ...(catalog.cli_tools ?? []).map((t) => t.name),
    ...findInAllSources(state, "").map((m) => m.item.name),
  ];
  console.error(chalk.red(`'${name}' not found in catalog or sources.`));
  const suggestion = formatSuggestion(name, allNames);
  if (suggestion) {
    console.log(suggestion);
  }
  console.log(chalk.dim("  Run `agentbrew catalog` to see available items."));
  process.exitCode = 1;
}

/** Look up a catalog item by name and show dry-run output. Returns true if item was found. */
function showCatalogDryRun(catalog: ReturnType<typeof loadCatalog>, name: string, local?: string): boolean {
  const skill = catalog.skills.find((s) => s.name === name);
  if (skill) {
    showSimpleDryRun("skill", skill.name, `from ${skill.source}${local ? " (local)" : ""}`);
    return true;
  }
  const mcp = catalog.mcp_servers.find((s) => s.name === name);
  if (mcp) {
    showMcpDryRun(mcp);
    return true;
  }
  const rule = catalog.rules.find((r) => r.name === name);
  if (rule) {
    showSimpleDryRun("rule", rule.name);
    return true;
  }
  const cli = (catalog.cli_tools ?? []).find((t) => t.name === name);
  if (cli) {
    showSimpleDryRun("CLI tool", cli.name);
    return true;
  }
  const plugin = (catalog.claude_plugins ?? []).find((p) => p.name === name);
  if (plugin) {
    const at = `${plugin.plugin}@${plugin.marketplace} from ${plugin.repo} at ${plugin.commit.slice(0, 12)}`;
    showSimpleDryRun("Claude Code plugin", plugin.name, at);
    return true;
  }
  return false;
}

/**
 * Opt-in (`AGENTBREW_MCP_REGISTRY=1`): resolve a name the local catalog lacks
 * through the official MCP Registry. A local catalog entry with the same
 * server name wins. Returns false when the registry has nothing to install,
 * so the caller continues with the source search.
 */
async function tryInstallFromRegistry(
  catalog: Catalog,
  name: string,
  dryRun: boolean,
  local?: string,
): Promise<boolean> {
  if (!mcpRegistryEnabled()) return false;
  const resolved = await resolveRegistryServer(name);
  if (!resolved.ok) {
    if (resolved.reason === "unreachable") {
      console.warn(chalk.yellow(`MCP Registry unreachable (${resolved.detail}); using the local catalog only.`));
    } else if (resolved.reason !== "not-found") {
      console.log(chalk.dim(`  MCP Registry: ${resolved.detail}`));
    }
    return false;
  }
  const server = catalog.mcp_servers.find((s) => s.name === resolved.server.name) ?? resolved.server;
  if (dryRun) {
    showMcpDryRun(server);
    console.log(
      chalk.dim(`  source: ${server === resolved.server ? `MCP Registry ${resolved.registryName}` : "local catalog"}`),
    );
    return true;
  }
  await installMcpServerScoped(server, local);
  return true;
}

/**
 * `--local` refusal for a kind that has no project scope yet. It installs
 * nothing, so a project install never lands in the global state (#2019).
 */
export function refuseLocalInstall(what: string): void {
  console.error(
    chalk.red(
      `Cannot install ${what} with --local yet: only skills and MCP servers install to a project. ` +
        "Run the command without --local to install it globally.",
    ),
  );
  process.exitCode = 1;
}

/** Install an MCP server globally, or with `local` to the project Agentfile only. */
async function installMcpServerScoped(server: CatalogMcpServer, local?: string): Promise<void> {
  if (!local) {
    await installMcpServer(server);
    return;
  }
  installToProject(local, {
    name: server.name,
    command: server.command ?? "",
    args: server.args ?? [],
    env: server.env ?? {},
    source: "catalog",
    ...(server.url ? { url: server.url } : {}),
    ...(server.headers ? { headers: server.headers } : {}),
  });
}

/** The kind label of a catalog item that `--local` cannot install, if `name` is one. */
function globalOnlyCatalogKind(catalog: Catalog, name: string): string | undefined {
  if (catalog.skills.some((s) => s.name === name)) return undefined;
  if (catalog.mcp_servers.some((s) => s.name === name)) return undefined;
  if (catalog.rules.some((r) => r.name === name)) return "rule";
  if ((catalog.cli_tools ?? []).some((t) => t.name === name)) return "CLI tool";
  if ((catalog.claude_plugins ?? []).some((p) => p.name === name)) return "Claude Code plugin";
  return undefined;
}

/**
 * Refuse a global-only catalog item under `--local`, or print the dry run.
 * True when either one handled `name`, so nothing else must install it.
 */
function refusedOrPreviewed(catalog: Catalog, name: string, dryRun: boolean, local?: string): boolean {
  const kind = local ? globalOnlyCatalogKind(catalog, name) : undefined;
  if (kind) {
    refuseLocalInstall(`${kind} '${name}'`);
    return true;
  }
  return dryRun && showCatalogDryRun(catalog, name, local);
}

async function installFromCatalog(
  state: NonNullable<ReturnType<typeof requireState>>,
  catalog: ReturnType<typeof loadCatalog>,
  name: string,
  dryRun: boolean,
  opts: { local?: string; skillOnly?: boolean } = {},
): Promise<void> {
  const { local, skillOnly = false } = opts;
  // An Agentfile `skills:` entry names a skill: never a bundle, MCP server,
  // rule, or CLI tool that happens to share the name.
  if (skillOnly) {
    await installSkillByName(state, catalog, name, { dryRun, local });
    return;
  }
  const bundle = findBundle(catalog, name);
  if (bundle) {
    await installBundle(state, catalog, bundle, dryRun, local);
    return;
  }
  if (refusedOrPreviewed(catalog, name, dryRun, local)) return;

  const skill = catalog.skills.find((s) => s.name === name);
  if (skill) {
    warnIfDeprecated(name, "skill", skill);
    await installSkill(skill, installSummary, local);
    return;
  }
  const mcpServer = catalog.mcp_servers.find((s) => s.name === name);
  if (mcpServer) {
    warnIfDeprecated(name, "MCP server", mcpServer);
    await installMcpServerScoped(mcpServer, local);
    return;
  }
  const rule = catalog.rules.find((r) => r.name === name);
  if (rule) {
    warnIfDeprecated(name, "rule", rule);
    if (installRule(rule) === "no-rules-file") {
      process.exitCode = 1;
      return;
    }
    if (isBuiltInSkill(name)) {
      console.log(
        chalk.dim(`  ${name} is also a built-in skill; agentbrew always deploys it, so only the rule was installed.`),
      );
    }
    return;
  }
  const cliTool = (catalog.cli_tools ?? []).find((t) => t.name === name);
  if (cliTool) {
    warnIfDeprecated(name, "CLI tool", cliTool);
    await installCliTool(cliTool);
    return;
  }
  const claudePlugin = (catalog.claude_plugins ?? []).find((p) => p.name === name);
  if (claudePlugin) {
    warnIfDeprecated(name, "Claude Code plugin", claudePlugin);
    const record = installClaudePlugin(claudePlugin);
    console.log(
      chalk.green(`  ${ICON_SUCCESS} ${record.key} installed at ${record.commit.slice(0, 12)} (${record.dir})`),
    );
    return;
  }
  await installSkillByName(state, catalog, name, { dryRun, local, checkCatalog: false });
}

/** Resolve `name` as a skill: catalog skill, then built-in, then registry, then sources. */
async function installSkillByName(
  state: NonNullable<ReturnType<typeof requireState>>,
  catalog: ReturnType<typeof loadCatalog>,
  name: string,
  opts: { dryRun: boolean; local?: string; checkCatalog?: boolean },
): Promise<void> {
  const { dryRun, local, checkCatalog = true } = opts;
  const skill = checkCatalog ? catalog.skills.find((s) => s.name === name) : undefined;
  if (skill) {
    if (dryRun) {
      showSimpleDryRun("skill", skill.name, `from ${skill.source}${local ? " (local)" : ""}`);
      return;
    }
    warnIfDeprecated(name, "skill", skill);
    await installSkill(skill, installSummary, local);
    return;
  }
  // A built-in skill resolves to its built-in copy only: a registry or a
  // source that ships the same name must never replace it.
  if (isBuiltInSkill(name)) {
    installSummary.alreadyInstalled.push(name);
    return;
  }
  if (await tryInstallFromRegistry(catalog, name, dryRun, local)) return;
  if (local && findInAllSources(state, name).length > 0) {
    refuseLocalInstall(`'${name}' from a registered source`);
    return;
  }
  await searchAndInstallFromSources(state, catalog, name, dryRun);
}

/** Install every member of a bundle; refuse the whole bundle when a member is not in the catalog. */
async function installBundle(
  state: NonNullable<ReturnType<typeof requireState>>,
  catalog: ReturnType<typeof loadCatalog>,
  bundle: CatalogBundle,
  dryRun: boolean,
  local?: string,
): Promise<void> {
  const missing = missingBundleMembers(catalog, bundle);
  if (missing.length > 0) {
    console.error(
      chalk.red(
        `Bundle '${bundle.name}' lists items that are not in the catalog: ${missing.join(", ")}. Nothing installed.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  // Refuse before any member installs, so `--local` never leaves half a bundle.
  const globalOnly = local ? bundle.members.filter((m) => globalOnlyCatalogKind(catalog, m)) : [];
  if (globalOnly.length > 0) {
    refuseLocalInstall(`bundle '${bundle.name}' (global-only members: ${globalOnly.join(", ")})`);
    return;
  }
  console.log(chalk.bold(`\nInstalling bundle: ${bundle.name}`) + chalk.dim(` (${bundle.members.join(", ")})`));
  for (const member of bundle.members) {
    await installFromCatalog(state, catalog, member, dryRun, { local });
  }
}

/** Rules-only refresh: replaces edited catalog rule blocks and installs nothing else. */
export const RULES_REFRESH_HINT_COMMAND = "agentbrew install --refresh-rules";

export async function install(
  name?: string,
  options?: {
    recommended?: boolean;
    yes?: boolean;
    from?: string;
    dryRun?: boolean;
    local?: string;
    refreshRules?: boolean;
    /** The name comes from an Agentfile `skills:` list: resolve it as a skill only. */
    skillOnly?: boolean;
  },
): Promise<void> {
  resetInstallSummary();
  const state = requireState();
  if (!state) {
    process.exitCode = 1;
    return;
  }

  const catalog = loadCatalog();

  if (options?.refreshRules && !options.recommended && !name) {
    // Rules only: never install recommended skills, MCP servers, or CLI tools,
    // so items the Agentfile removed stay removed.
    refreshRecommendedRules(catalog, options.dryRun ?? false, true);
    return;
  }

  if (options?.recommended) {
    await installRecommended(catalog, options.dryRun ?? false, options.refreshRules ?? false);
    return;
  }

  if (!name) {
    showPopularItems(catalog);
    return;
  }

  if (await installKnownSourceUrl(state, name, options?.dryRun ?? false)) return;

  if (options?.from) {
    await installFromSpecificSource(state, name, options.from, options.dryRun ?? false);
    flushInstallSummary();
    return;
  }

  await installFromCatalog(state, catalog, name, options?.dryRun ?? false, {
    local: options?.local,
    skillOnly: options?.skillOnly,
  });
  flushInstallSummary();
}

const normalizeSourceUrl = (url: string): string => url.replace(/\/+$/, "").replace(/\.git$/, "");

/**
 * `agentbrew install <url>` for a source already in state (for example a team
 * overlay source): index it now and deploy with the sync rules (#295).
 */
async function installKnownSourceUrl(state: AgentBrewState, name: string, dryRun: boolean): Promise<boolean> {
  const sources = getStateSources(state);
  const source = sources.find((s) => normalizeSourceUrl(s.url) === normalizeSourceUrl(name));
  if (!source) return false;
  if (dryRun) {
    console.log(`Would index source ${redactUrlCredentials(source.url)}`);
    return true;
  }
  if (!indexSourceNow(state, source)) {
    console.error(chalk.red(`Could not fetch ${redactUrlCredentials(source.url)}.`));
    process.exitCode = 1;
    return true;
  }
  saveState(state);
  refreshInstalledSkills([source], undefined, [], sources);
  const skills = source.availableItems.filter((i) => i.type === "skill").length;
  console.log(
    `${ICON_SUCCESS} ` +
      chalk.green(
        `Indexed ${redactUrlCredentials(source.url)}: ${skills} skills available, ${source.skillsInstalled.length} installed.`,
      ),
  );
  return true;
}

/** Install multiple catalog skills with one summary flush (used by Agentfile sync). */
export async function installSkills(names: readonly string[]): Promise<void> {
  if (names.length === 0) return;
  resetInstallSummary();
  const state = requireState();
  if (!state) return;
  const catalog = loadCatalog();
  for (const name of names) {
    await installFromCatalog(state, catalog, name, false, { skillOnly: true });
  }
}

export function findInAllSources(
  state: { sources?: Source[] },
  name: string,
): Array<{ source: Source; item: { name: string; description: string } }> {
  const matches: Array<{ source: Source; item: { name: string; description: string } }> = [];
  for (const source of state.sources ?? []) {
    const item = (source.availableItems ?? []).find((i) => i.type === "skill" && i.name === name);
    if (item) matches.push({ source, item });
  }
  return matches;
}

/** True when an MCP server from the catalog is already registered in state. */
function isMcpServerRegistered(server: CatalogMcpServer): boolean {
  const state = loadState();
  return Boolean(state?.mcpServers?.some((s) => s.name === server.name));
}

/** True when a catalog rule's marker already lives in shared-rules.md. */
function isRuleInSharedRules(rule: CatalogRule): boolean {
  const existing = loadSharedRules();
  if (existing === undefined) return false;
  return existing.includes(`<!-- rule: ${rule.name} -->`);
}

/** True when every `.md` file the CLI tool ships already exists in the commands dir. */
function areCliToolCommandsInstalled(tool: CatalogCliTool): boolean {
  const commandsDir = expandHome(COMMANDS_DIR);
  return tool.commands.every((cmd) => {
    const filename = cmd.endsWith(".md") ? cmd : `${cmd}.md`;
    return existsSync(join(commandsDir, filename));
  });
}

interface RecommendedItems {
  skills: CatalogSkill[];
  mcp: CatalogMcpServer[];
  rules: CatalogRule[];
  cliTools: CatalogCliTool[];
}

/** Partition recommended items by pending vs. already-installed so each section can be suppressed independently on a no-op sync. */
interface PendingRecommended {
  skills: CatalogSkill[];
  mcp: CatalogMcpServer[];
  rules: CatalogRule[];
  cliTools: CatalogCliTool[];
  total: number;
}

function computePendingRecommended(items: RecommendedItems): PendingRecommended {
  const skills = items.skills.filter((s) => !isAlreadyInstalled(s));
  const declined = new Set(loadState()?.declinedMcpServers ?? []);
  const mcp = items.mcp.filter((s) => !declined.has(s.name) && !isMcpServerRegistered(s));
  const rules = items.rules.filter((r) => !isRuleInSharedRules(r));
  const cliTools = items.cliTools.filter((t) => !areCliToolCommandsInstalled(t));
  return {
    skills,
    mcp,
    rules,
    cliTools,
    total: skills.length + mcp.length + rules.length + cliTools.length,
  };
}

/** Print the per-rule status line for a recommended rule after attempting to add it. */
function logRuleStatus(rule: CatalogRule, status: ReturnType<typeof addRuleToSharedRules>): void {
  if (status === "added") {
    console.log(`  ${ICON_SUCCESS} ${rule.name} — added to shared-rules.md`);
  } else if (status === "already-present") {
    // Disambiguate from the drift "rules — managed section out of date"
    // message: this status is about the snippet being in the
    // source-of-truth `shared-rules.md`, not about agent-side deployed
    // copies (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, …) which are
    // tracked by `checkRulesDrift` under the `[rules]` drift type.
    console.log(`  ${ICON_SUCCESS} ${rule.name} — already in shared-rules.md`);
  } else {
    console.log(`  ${ICON_INFO} ${rule.name} — skipped (no shared-rules.md; run \`agentbrew rules init\`)`);
  }
}

function logPendingRecommended(pending: PendingRecommended): void {
  console.log(chalk.bold("\nInstalling recommended items:\n"));
  if (pending.skills.length > 0) console.log(`  Skills: ${pending.skills.map((s) => s.name).join(", ")}`);
  if (pending.mcp.length > 0) console.log(`  MCP servers: ${pending.mcp.map((s) => s.name).join(", ")}`);
  if (pending.rules.length > 0) console.log(`  Rules: ${pending.rules.map((r) => r.name).join(", ")}`);
  if (pending.cliTools.length > 0) console.log(`  CLI tools: ${pending.cliTools.map((t) => t.name).join(", ")}`);
  console.log();
}

/** Total skills skipped in this run because their source already failed. */
function failedSourceSkipCount(): number {
  let total = 0;
  for (const count of installSummary.failedSourceSkips.values()) total += count;
  return total;
}

/**
 * Run one recommended installer and return true when it failed.
 *
 * Installers report a failure in two ways: `cliError` sets
 * `process.exitCode`, and a skill from an already-failed source only adds to
 * `failedSourceSkips`. The exit code is cleared before the run so an earlier
 * failure is not blamed on this item. It is restored (or set to 1) after.
 */
async function recommendedItemFailed(run: () => Promise<void>): Promise<boolean> {
  const priorExitCode = process.exitCode;
  const priorSkips = failedSourceSkipCount();
  let failed = false;
  process.exitCode = undefined;
  try {
    await run();
    failed = Number(process.exitCode ?? 0) !== 0 || failedSourceSkipCount() > priorSkips;
  } finally {
    process.exitCode = failed ? 1 : priorExitCode;
  }
  return failed;
}

/** Install every pending recommended item. Returns the names of the items that failed. */
async function installPendingRecommended(items: RecommendedItems, pending: PendingRecommended): Promise<string[]> {
  const failed: string[] = [];
  const track = async (name: string, run: () => Promise<void>): Promise<void> => {
    if (await recommendedItemFailed(run)) failed.push(name);
  };
  for (const skill of items.skills) await track(skill.name, () => installSkill(skill, installSummary));
  for (const server of pending.mcp) await track(server.name, () => installMcpServer(server));
  for (const tool of pending.cliTools) await track(tool.name, () => installCliTool(tool));

  if (pending.rules.length > 0) {
    console.log(chalk.bold("\nRules\n"));
    for (const rule of pending.rules) logRuleStatus(rule, addRuleToSharedRules(rule));
  }
  return failed;
}

function printRuleDiff(before: string, after: string): void {
  for (const line of before.split("\n")) console.log(chalk.red(`    - ${line}`));
  for (const line of after.split("\n")) console.log(chalk.green(`    + ${line}`));
}

function refreshRecommendedRules(catalog: Catalog, dryRun: boolean, force: boolean): void {
  const { refreshed, preserved, wouldRefresh } = refreshRecommendedCatalogRules(catalog.rules, { dryRun, force });
  if (refreshed.length > 0) {
    console.log(
      chalk.dim(`\n  Refreshed ${refreshed.length} catalog rule(s) from catalog.yaml: ${refreshed.join(", ")}\n`),
    );
  }
  for (const change of wouldRefresh) {
    console.log(chalk.bold(`\n  Would refresh rule ${change.name}:`));
    printRuleDiff(change.before, change.after);
  }
  if (preserved.length > 0) {
    console.log(
      chalk.yellow(
        `\n  Kept ${preserved.length} edited or unrecorded catalog rule(s): ${preserved.join(", ")}. ` +
          `Run \`${RULES_REFRESH_HINT_COMMAND}\` (add --dry-run to preview) to replace them.\n`,
      ),
    );
  }
}

/**
 * A new machine has no shared-rules.md, so create it. Not when an agent file
 * already holds a managed block: an almost empty file would replace it on sync.
 */
function ensureSharedRules(): boolean {
  if (existsSync(expandHome(getSharedRulesPath()))) return true;
  const managed = getRulesTargets().some(({ path }) => {
    const file = expandHome(path);
    return existsSync(file) && extractManagedSection(readFileSync(file, "utf-8")) !== undefined;
  });
  if (managed) return false;
  saveSharedRules("# Shared Agent Rules\n");
  return true;
}

async function installRecommended(catalog: Catalog, dryRun = false, refreshRules = false): Promise<void> {
  const items: RecommendedItems = {
    skills: catalog.skills.filter((s) => s.recommended),
    mcp: catalog.mcp_servers.filter((s) => s.recommended),
    rules: catalog.rules.filter((r) => r.recommended),
    cliTools: (catalog.cli_tools ?? []).filter((t) => t.recommended),
  };

  refreshRecommendedRules(catalog, dryRun, refreshRules);

  // Issue 2 of `sync-idempotent-and-complete`: quiet no-op on a
  // fully-synced system. Header, per-category listing, each installer
  // call, the rules section, and the "✓ Recommended setup complete"
  // footer are each suppressed when the matching category has zero
  // pending items. When EVERY category has zero pending, `installRecommended`
  // prints nothing. This keeps `agentbrew sync` silent when nothing changed
  // while preserving the full verbose output on a first install.
  const pending = computePendingRecommended(items);
  if (pending.total === 0) return;

  logPendingRecommended(pending);
  if (dryRun) {
    console.log(chalk.bold("Dry run — no changes made.\n"));
    return;
  }

  // Skills go through installSkill even when "already installed" (it has
  // its own quiet-skip path via installSummary) — pass the full list so
  // the summary-line message ("N skills already installed") still fires.
  // MCP / CLI tools / rules only get invoked for pending entries because
  // the underlying installers are unconditionally chatty when called.
  const rulesBlocked = pending.rules.length > 0 && !ensureSharedRules();
  const failed = await installPendingRecommended(items, pending);

  flushInstallSummary();
  if (failed.length > 0) {
    // Never print the success banner after a failed item (agentbrew#2025).
    process.exitCode = 1;
    console.error(chalk.red(`\n✗ Recommended setup incomplete. ${failed.length} item(s) failed: ${failed.join(", ")}`));
    console.log(chalk.dim("  Fix the errors above, then run `agentbrew install --recommended` again.\n"));
    return;
  }
  if (rulesBlocked) {
    console.log(
      chalk.yellow("\n! Rules not installed: run `agentbrew rules init`, then `agentbrew install --recommended`.\n"),
    );
    return;
  }
  console.log(chalk.bold("\n✓ Recommended setup complete.\n"));
}

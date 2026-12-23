import { existsSync } from "node:fs";
import chalk from "chalk";
import { getStateSources } from "../agentfile.js";
import { loadAgentDefinitions } from "../core/agents.js";
import { showSources } from "../sources.js";
import { loadState } from "../state.js";
import type { AgentBrewState } from "../types.js";
import { ORCA_SKILL_SOURCE, orcaSkillPath } from "./orca-skills.js";
import type {
  Catalog,
  CatalogClaudePlugin,
  CatalogCliTool,
  CatalogData,
  CatalogMcpServer,
  CatalogRule,
  CatalogSkill,
  DisplaySkill,
  OutputFormat,
} from "./types.js";
import { getSourceSkills, loadCatalog, matchesSearch } from "./types.js";

/**
 * Filter predicate: drop deprecated entries unless `includeDeprecated` is true.
 *
 * Phase 2 of `catalog-deprecation-markers` (Phase 1 added the schema field +
 * install-time warning in PR #1076). Default: `agentbrew catalog` omits
 * entries whose `deprecated:` field is set so the listing reflects current
 * tools only. Opt-in `--include-deprecated` shows them all (still flagged
 * by the install-time warning if you actually try to install one).
 */
function isVisibleByDeprecation(entry: { deprecated?: unknown }, includeDeprecated: boolean): boolean {
  return includeDeprecated || !entry.deprecated;
}

function matchesBuiltinSkill(skill: CatalogSkill, search?: string): boolean {
  return !search || matchesSearch(`${skill.name} ${skill.description} ${skill.category}`, search);
}

function matchesSourceSkill(skill: DisplaySkill, search?: string): boolean {
  return !search || matchesSearch(`${skill.name} ${skill.description} ${skill.source}`, search);
}

function collectFilteredBuiltinSkills(
  skills: CatalogSkill[],
  installedBySource: Map<string, Set<string>>,
  search: string | undefined,
  includeDeprecated: boolean,
): DisplaySkill[] {
  return skills
    .filter((s) => isVisibleByDeprecation(s, includeDeprecated) && matchesBuiltinSkill(s, search))
    .map((s) => ({
      ...s,
      installed:
        s.source === ORCA_SKILL_SOURCE
          ? existsSync(orcaSkillPath(s.name))
          : (installedBySource.get(s.source)?.has(s.name) ?? false),
    }));
}

function collectFilteredSourceSkills(
  uniqueSourceSkills: DisplaySkill[],
  search: string | undefined,
  includeDeprecated: boolean,
): DisplaySkill[] {
  return uniqueSourceSkills.filter(
    (s) => isVisibleByDeprecation(s, includeDeprecated) && matchesSourceSkill(s, search),
  );
}

/** Collects and filters skills from both builtin catalog and source skills. */
function collectFilteredSkills(
  catalog: Catalog,
  uniqueSourceSkills: DisplaySkill[],
  installedBySource: Map<string, Set<string>>,
  search: string | undefined,
  includeDeprecated: boolean,
): DisplaySkill[] {
  return [
    ...collectFilteredBuiltinSkills(catalog.skills, installedBySource, search, includeDeprecated),
    ...collectFilteredSourceSkills(uniqueSourceSkills, search, includeDeprecated),
  ];
}

/** Filters MCP servers by an optional search term. */
function collectFilteredMcpServers(
  mcpServers: CatalogMcpServer[],
  search: string | undefined,
  includeDeprecated: boolean,
): CatalogMcpServer[] {
  const visible = mcpServers.filter((s) => isVisibleByDeprecation(s, includeDeprecated));
  if (search) {
    return visible.filter((s) => matchesSearch(`${s.name} ${s.description}`, search));
  }
  return visible;
}

/** Filters catalog rules by an optional search term. */
function collectFilteredRules(
  rules: CatalogRule[],
  search: string | undefined,
  includeDeprecated: boolean,
): CatalogRule[] {
  const visible = rules.filter((r) => isVisibleByDeprecation(r, includeDeprecated));
  if (search) {
    return visible.filter((r) => matchesSearch(`${r.name} ${r.description}`, search));
  }
  return visible;
}

/** Filters CLI tools by an optional search term. */
function collectFilteredCliTools(
  cliTools: CatalogCliTool[] | undefined,
  search: string | undefined,
  includeDeprecated: boolean,
): CatalogCliTool[] {
  const all = (cliTools ?? []).filter((t) => isVisibleByDeprecation(t, includeDeprecated));
  if (search) {
    return all.filter((t) => matchesSearch(`${t.name} ${t.description} ${t.category}`, search));
  }
  return all;
}

/** Filters Claude Code plugins by an optional search term. */
function collectFilteredClaudePlugins(
  plugins: CatalogClaudePlugin[] | undefined,
  search: string | undefined,
  includeDeprecated: boolean,
): CatalogClaudePlugin[] {
  const all = (plugins ?? []).filter((p) => isVisibleByDeprecation(p, includeDeprecated));
  return search ? all.filter((p) => matchesSearch(`${p.name} ${p.description} ${p.category}`, search)) : all;
}

function collectUniqueSourceSkills(catalog: Catalog, state: AgentBrewState | undefined): DisplaySkill[] {
  const sourceSkills = state ? getSourceSkills(getStateSources(state)) : [];
  const builtinNames = new Set(catalog.skills.map((s) => s.name));
  return sourceSkills.filter((s) => !builtinNames.has(s.name));
}

// A builtin catalog skill is installed if its source URL appears in state.sources
// with that skill name in skillsInstalled.
function buildInstalledBySource(state: AgentBrewState | undefined): Map<string, Set<string>> {
  const installedBySource = new Map<string, Set<string>>();
  for (const source of state?.sources ?? []) {
    installedBySource.set(source.url, new Set(source.skillsInstalled));
  }
  return installedBySource;
}

/** Aggregates the full catalog — builtins, state-sourced skills, and MCP/rule/CLI entries — into a single CatalogData object filtered and searched per the provided options. */
export function getCatalogData(options: {
  skills?: boolean;
  mcp?: boolean;
  rules?: boolean;
  cli?: boolean;
  search?: string;
  includeDeprecated?: boolean;
}): CatalogData {
  const catalog = loadCatalog();
  const state = loadState();
  const showAll = !options.skills && !options.mcp && !options.rules && !options.cli;
  const search = options.search;
  // Default: omit deprecated entries from listings. Opt-in via
  // `--include-deprecated` so users who want to see sunset state for
  // migration planning can. See `isVisibleByDeprecation` above + the
  // install-time warning in `src/catalog/install.ts` (Phase 1).
  const includeDeprecated = options.includeDeprecated ?? false;

  const uniqueSourceSkills = collectUniqueSourceSkills(catalog, state);
  const installedBySource = buildInstalledBySource(state);

  const skills =
    showAll || options.skills
      ? collectFilteredSkills(catalog, uniqueSourceSkills, installedBySource, search, includeDeprecated)
      : [];
  const mcpServers =
    showAll || options.mcp ? collectFilteredMcpServers(catalog.mcp_servers, search, includeDeprecated) : [];
  const rules = showAll || options.rules ? collectFilteredRules(catalog.rules, search, includeDeprecated) : [];
  const cliTools = showAll || options.cli ? collectFilteredCliTools(catalog.cli_tools, search, includeDeprecated) : [];

  const claudePlugins = showAll ? collectFilteredClaudePlugins(catalog.claude_plugins, search, includeDeprecated) : [];

  return { skills, mcpServers, rules, cliTools, claudePlugins };
}

/** Serialises CatalogData to a JSON string for machine consumption (e.g. `--json` flag output). */
export function catalogToJson(data: CatalogData): string {
  const output = {
    skills: data.skills.map((s) => ({
      name: s.name,
      description: s.description,
      source: s.source,
      category: s.category,
      recommended: s.recommended,
      installed: s.installed,
    })),
    mcpServers: data.mcpServers.map((s) => ({
      name: s.name,
      description: s.description,
      command: s.command,
      args: s.args,
      category: s.category,
      recommended: s.recommended,
    })),
    rules: data.rules.map((r) => ({
      name: r.name,
      description: r.description,
      category: r.category,
      recommended: r.recommended,
    })),
    cliTools: data.cliTools.map((t) => ({
      name: t.name,
      description: t.description,
      category: t.category,
      recommended: t.recommended,
      commands: t.commands,
    })),
    claudePlugins: (data.claudePlugins ?? []).map((p) => ({
      name: p.name,
      description: p.description,
      category: p.category,
      recommended: p.recommended,
      repo: p.repo,
      commit: p.commit,
    })),
  };
  return JSON.stringify(output, null, 2);
}

/** Renders the skills section as a Markdown table. */
function renderSkillsMarkdownTable(skills: DisplaySkill[]): string[] {
  if (skills.length === 0) return [];
  return [
    "## Skills",
    "",
    "| Name | Description | Category | Recommended | Installed |",
    "|------|-------------|----------|-------------|-----------|",
    ...skills.map(
      (s) =>
        `| ${s.name} | ${s.description} | ${s.category} | ${s.recommended ? "★" : ""} | ${s.installed ? "✓" : ""} |`,
    ),
    "",
  ];
}

/** Renders the MCP servers section as a Markdown table. */
function renderMcpServersMarkdownTable(mcpServers: CatalogMcpServer[]): string[] {
  if (mcpServers.length === 0) return [];
  return [
    "## MCP Servers",
    "",
    "| Name | Description | Command | Recommended |",
    "|------|-------------|---------|-------------|",
    ...mcpServers.map(
      (s) =>
        `| ${s.name} | ${s.description} | \`${s.command ?? s.url ?? ""} ${(s.args ?? []).join(" ")}\` | ${
          s.recommended ? "★" : ""
        } |`,
    ),
    "",
  ];
}

/** Renders the rules section as a Markdown table. */
function renderRulesMarkdownTable(rules: CatalogRule[]): string[] {
  if (rules.length === 0) return [];
  return [
    "## Rules",
    "",
    "| Name | Description | Recommended |",
    "|------|-------------|-------------|",
    ...rules.map((r) => `| ${r.name} | ${r.description} | ${r.recommended ? "★" : ""} |`),
    "",
  ];
}

/** Renders the CLI tools section as a Markdown table. */
function renderCliToolsMarkdownTable(cliTools: CatalogCliTool[]): string[] {
  if (cliTools.length === 0) return [];
  return [
    "## CLI Tools",
    "",
    "| Name | Description | Commands | Recommended |",
    "|------|-------------|----------|-------------|",
    ...cliTools.map((t) => `| ${t.name} | ${t.description} | ${t.commands.join(", ")} | ${t.recommended ? "★" : ""} |`),
    "",
  ];
}

/** Renders the Claude Code plugins section as a Markdown table. */
function renderClaudePluginsMarkdownTable(plugins: CatalogClaudePlugin[]): string[] {
  if (plugins.length === 0) return [];
  return [
    "## Claude Code Plugins",
    "",
    "| Name | Description | Repo | Commit |",
    "|------|-------------|------|--------|",
    ...plugins.map((p) => `| ${p.name} | ${p.description} | ${p.repo} | ${p.commit.slice(0, 12)} |`),
    "",
  ];
}

/** Renders CatalogData as a GitHub-flavoured Markdown table for human-readable terminal or file output. */
export function catalogToMarkdown(data: CatalogData): string {
  const lines: string[] = [
    ...renderSkillsMarkdownTable(data.skills),
    ...renderMcpServersMarkdownTable(data.mcpServers),
    ...renderRulesMarkdownTable(data.rules),
    ...renderCliToolsMarkdownTable(data.cliTools),
    ...renderClaudePluginsMarkdownTable(data.claudePlugins ?? []),
  ];
  return lines.join("\n");
}

/** Renders a single builtin skill line to stdout. */
function printSkillLine(skill: CatalogSkill): void {
  const rec = skill.recommended ? chalk.green(" ★") : "";
  const src = skill.source === "built-in" ? chalk.dim(" (built-in)") : "";
  console.log(`    ${chalk.cyan(skill.name)}${rec}${src}`);
  console.log(chalk.dim(`      ${skill.description}`));
}

/** Renders builtin catalog skills grouped by category. */
function printBuiltinSkills(skills: CatalogSkill[]): void {
  const categories = [...new Set(skills.map((s) => s.category))];
  for (const category of categories) {
    console.log(chalk.dim(`  ${category}`));
    for (const skill of skills.filter((s) => s.category === category)) {
      printSkillLine(skill);
    }
  }
}

/** Groups display skills by their source URL. */
function groupBySource(skills: DisplaySkill[]): Map<string, DisplaySkill[]> {
  const bySource = new Map<string, DisplaySkill[]>();
  for (const skill of skills) {
    const existing = bySource.get(skill.source) ?? [];
    existing.push(skill);
    bySource.set(skill.source, existing);
  }
  return bySource;
}

/** Renders a single source skill line to stdout. */
function printSourceSkillLine(skill: DisplaySkill): void {
  const tag = skill.installed ? chalk.green(" ✓") : "";
  console.log(`    ${chalk.cyan(skill.name)}${tag}`);
  if (skill.description) {
    console.log(chalk.dim(`      ${skill.description}`));
  }
}

/** Renders community source skills grouped by source URL. */
function printSourceSkills(uniqueSourceSkills: DisplaySkill[]): void {
  if (uniqueSourceSkills.length === 0) return;
  const bySource = groupBySource(uniqueSourceSkills);
  for (const [sourceUrl, skills] of bySource) {
    console.log(chalk.dim(`\n  ${sourceUrl}`));
    for (const skill of skills) {
      printSourceSkillLine(skill);
    }
  }
}

/**
 * Format the deprecated badge appended to a name in catalog listings.
 * Only rendered when the entry IS deprecated AND the user opted into
 * showing them (otherwise the entry is filtered out upstream). Yellow
 * to match the install-time warning's stderr color (consistent UX).
 */
function deprecatedBadge(entry: { deprecated?: unknown }): string {
  return entry.deprecated ? chalk.yellow(" (deprecated)") : "";
}

/** Renders the MCP servers section to stdout. */
function printMcpSection(servers: CatalogMcpServer[]): void {
  console.log(chalk.bold("\nMCP Servers\n"));
  for (const server of servers) {
    const rec = server.recommended ? chalk.green(" ★") : "";
    const dep = deprecatedBadge(server);
    console.log(`  ${chalk.cyan(server.name)}${rec}${dep}`);
    console.log(chalk.dim(`    ${server.description}`));
  }
}

/** Renders the rule sets section to stdout. */
function printRulesSection(rules: CatalogRule[]): void {
  console.log(chalk.bold("\nRule Sets\n"));
  for (const rule of rules) {
    const rec = rule.recommended ? chalk.green(" ★") : "";
    const dep = deprecatedBadge(rule);
    console.log(`  ${chalk.cyan(rule.name)}${rec}${dep}`);
    console.log(chalk.dim(`    ${rule.description}`));
  }
}

/** Renders the CLI tools section to stdout. */
function printCliSection(cliTools: CatalogCliTool[]): void {
  if (cliTools.length === 0) return;
  console.log(chalk.bold("\nCLI Tools\n"));
  console.log(chalk.dim(`  Commands that work with all ${loadAgentDefinitions().length} agents via shell access\n`));
  for (const tool of cliTools) {
    const rec = tool.recommended ? chalk.green(" ★") : "";
    const dep = deprecatedBadge(tool);
    const cmdCount = chalk.dim(` (${tool.commands.length} command${tool.commands.length === 1 ? "" : "s"})`);
    console.log(`  ${chalk.cyan(tool.name)}${rec}${dep}${cmdCount}`);
    console.log(chalk.dim(`    ${tool.description}`));
  }
}

/** Renders the Claude Code plugins section to stdout. */
function printClaudePluginsSection(plugins: CatalogClaudePlugin[]): void {
  if (plugins.length === 0) return;
  console.log(chalk.bold("\nClaude Code Plugins\n"));
  console.log(chalk.dim("  Pinned to one commit; agentbrew install enables them in Claude Code\n"));
  for (const p of plugins) {
    console.log(`  ${chalk.cyan(p.name)}${deprecatedBadge(p)}${chalk.dim(` (${p.repo} @ ${p.commit.slice(0, 12)})`)}`);
    console.log(chalk.dim(`    ${p.description}`));
  }
}

interface CatalogBrowseOptions {
  skills?: boolean;
  mcp?: boolean;
  rules?: boolean;
  cli?: boolean;
  sources?: boolean;
  search?: string;
  format?: OutputFormat;
  includeDeprecated?: boolean;
}

interface FilteredCatalogSections {
  builtinSkills: DisplaySkill[];
  sourceSkills: DisplaySkill[];
  mcpServers: CatalogMcpServer[];
  rules: CatalogRule[];
  cliTools: CatalogCliTool[];
  claudePlugins: CatalogClaudePlugin[];
}

// Applies the deprecation and search filters once per enabled section so the
// printers and the "No results" count read the exact same lists. The
// install-time warning (`warnIfDeprecated` in install.ts) still fires when a
// user explicitly installs a deprecated entry by name.
function collectFilteredSections(
  catalog: Catalog,
  uniqueSourceSkills: DisplaySkill[],
  installedBySource: Map<string, Set<string>>,
  options: {
    skills?: boolean;
    mcp?: boolean;
    rules?: boolean;
    cli?: boolean;
    search?: string;
    includeDeprecated?: boolean;
  },
  showAll: boolean,
): FilteredCatalogSections {
  const search = options.search;
  const includeDeprecated = options.includeDeprecated ?? false;
  const showSkills = showAll || Boolean(options.skills);
  return {
    builtinSkills: showSkills
      ? collectFilteredBuiltinSkills(catalog.skills, installedBySource, search, includeDeprecated)
      : [],
    sourceSkills: showSkills ? collectFilteredSourceSkills(uniqueSourceSkills, search, includeDeprecated) : [],
    mcpServers: showAll || options.mcp ? collectFilteredMcpServers(catalog.mcp_servers, search, includeDeprecated) : [],
    rules: showAll || options.rules ? collectFilteredRules(catalog.rules, search, includeDeprecated) : [],
    cliTools: showAll || options.cli ? collectFilteredCliTools(catalog.cli_tools, search, includeDeprecated) : [],
    claudePlugins: showAll ? collectFilteredClaudePlugins(catalog.claude_plugins, search, includeDeprecated) : [],
  };
}

/** Counts the rows in the filtered catalog sections. */
function countSearchResults(sections: FilteredCatalogSections): number {
  return (
    sections.builtinSkills.length +
    sections.sourceSkills.length +
    sections.mcpServers.length +
    sections.rules.length +
    sections.cliTools.length +
    sections.claudePlugins.length
  );
}

/** Renders all catalog sections from the filtered lists and returns the number of rows printed. */
function renderCatalogSections(
  sections: FilteredCatalogSections,
  options: {
    skills?: boolean;
    mcp?: boolean;
    rules?: boolean;
    cli?: boolean;
    sources?: boolean;
    search?: string;
  },
  showAll: boolean,
): number {
  if (showAll || options.skills) {
    console.log(chalk.bold("\nSkills\n"));
    printBuiltinSkills(sections.builtinSkills);
    printSourceSkills(sections.sourceSkills);
  }
  if (showAll || options.mcp) {
    printMcpSection(sections.mcpServers);
  }
  if (showAll || options.rules) {
    printRulesSection(sections.rules);
  }
  if (showAll || options.cli) {
    printCliSection(sections.cliTools);
  }
  if (showAll) {
    printClaudePluginsSection(sections.claudePlugins);
  }
  const sourceCount = showAll || options.sources ? showSources({ search: options.search, showFooter: false }) : 0;
  return countSearchResults(sections) + sourceCount;
}

/** Renders the catalog footer with legend and active source counts. */
function printCatalogFooter(totalSources: number, totalSourceSkills: number): void {
  console.log(chalk.dim("\n  ★ = recommended  ✓ = installed/added"));
  console.log(chalk.dim("  Install: agentbrew install <name>"));
  console.log(chalk.dim("  Install all recommended: agentbrew install --recommended"));
  console.log(chalk.dim("  Add source: agentbrew install <github-user/repo>"));
  if (totalSources > 0) {
    console.log(chalk.dim(`  Active sources: ${totalSources} (${totalSourceSkills} additional skills)`));
  }
  console.log();
}

export async function showCatalog(options: CatalogBrowseOptions): Promise<void> {
  const format = options.format ?? "text";

  if (format === "json" || format === "markdown") {
    const data = getCatalogData(options);
    const output = format === "json" ? catalogToJson(data) : catalogToMarkdown(data);
    console.log(output);
    return;
  }

  const catalog = loadCatalog();
  const state = loadState();
  const showAll = !options.skills && !options.mcp && !options.rules && !options.cli && !options.sources;
  const search = options.search;

  const uniqueSourceSkills = collectUniqueSourceSkills(catalog, state);
  const sections = collectFilteredSections(
    catalog,
    uniqueSourceSkills,
    buildInstalledBySource(state),
    options,
    showAll,
  );
  const printedCount = renderCatalogSections(sections, options, showAll);

  if (search && printedCount === 0) {
    console.log(chalk.yellow(`\n  No results for "${search}".`));
    console.log(chalk.dim("  Try a different keyword, or run `agentbrew catalog` to see everything.\n"));
    return;
  }

  printCatalogFooter((state?.sources ?? []).length, uniqueSourceSkills.length);
}

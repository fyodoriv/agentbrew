import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { addToAgentfile, globalAgentfileDir } from "../agentfile.js";
import { assertAgentfileReadable } from "../agentfile-readable.js";
import { cliError } from "../core/cli-error.js";
import { buildMcpmClientList } from "../core/mcp-agent-map.js";
import { mcpSetupRoute } from "../mcp/direct-setup.js";
import { extractEnvVars, isEnvVarResolved } from "../mcp/mcp-setup.js";
import { getSetupInstructions } from "../mcp/mcp-status.js";
import { listRecordedServer } from "../mcp/recorded-server.js";
import { MEMORY_MANAGED_SERVER_NAME, MEMORY_STDIO_SPEC } from "../memory/constants.js";
import { COMMANDS_DIR } from "../paths.js";
import { requireState } from "../state.js";
import { writeOwnedCommand } from "../sync/command-source-files.js";
import { delegateMcpClientEdit, delegateMcpInstall, delegateMcpNew, readMcpmServer } from "../sync/mcp-delegate.js";
import { addMcpServer } from "../sync/mcp-sync.js";
import { loadSharedRules, saveSharedRules } from "../sync/rules-sync.js";
import type { McpServer } from "../types.js";
import { ICON_SUCCESS, ICON_WARNING } from "../ui/output.js";
import { expandHome } from "../utils.js";
import { hashRuleBody, readRuleHashes, recordRuleHash } from "./rule-hashes.js";
import { applyRuleTemplate, resolveTemplateVars, type TemplateVars } from "./rule-template.js";
import type { CatalogCliTool, CatalogEnvVarSetup, CatalogMcpServer, CatalogRule } from "./types.js";

/** Prints setup instructions for a single env var entry. */
function printEnvVarInstruction(varName: string, info: CatalogEnvVarSetup): void {
  console.log(`\n    ${chalk.bold(varName)}: ${info.description}`);
  if (info.link) console.log(`    ${chalk.blue("→")} ${chalk.underline(info.link)}`);
  if (info.steps) {
    for (const [index, step] of info.steps.entries()) {
      console.log(`      ${chalk.dim(`${index + 1}.`)} ${step}`);
    }
  }
}

/** Displays missing env var warnings and setup instructions for an MCP server. */
function showMcpMissingEnvVars(server: CatalogMcpServer): void {
  const missingVars = extractEnvVars(server).filter((v) => !isEnvVarResolved(v));
  if (missingVars.length === 0) return;

  console.error(chalk.yellow(`\n  ⚠ ${server.name} needs ${missingVars.length} env var(s): ${missingVars.join(", ")}`));
  if (server.note) console.log(chalk.dim(`  ${server.note}`));
  if (server.setupLink) console.log(`  ${chalk.blue("→")} Setup guide: ${chalk.underline(server.setupLink)}`);

  const instructions = getSetupInstructions(server.name);
  for (const varName of missingVars) {
    const info = instructions[varName];
    if (info) {
      printEnvVarInstruction(varName, info);
    }
  }

  console.log(chalk.dim(`\n  Run ${chalk.white(`agentbrew setup ${server.name}`)} to configure.\n`));
}

/**
 * Bridge catalog MCP server installs to mcpm for the MCP_INTERSECTION_AGENTS mcpm intersection.
 *
 * Slice 4a of `delegate-mcp-to-mcpm` skipped the intersection clients
 * (claude-code, codex, etc.) during native sync — they get
 * their MCP config writes through `mcpm client edit`. Slice 4c wired
 * the same dispatch into `installFromRegistry` (deleted in slice 5a).
 *
 * Catalog installs go through `installMcpServer` instead — and after
 * slices 4a + 5a there was no path that wrote intersection-client
 * configs from a catalog install. The user saw "Installing MCP server:
 * <name>" and "registered" succeed, but claude-code / codex
 * etc. never saw the server in their config files. This bridge closes
 * that regression.
 *
 * Behavior:
 *   1. Short-circuit when no intersection clients are detected (only
 *      carve-outs like overlay-desktop or zero detected agents) —
 *      native sync handles those targets, no need to spawn mcpm.
 *   2. Otherwise, run `mcpm install <name> --force` to register the
 *      server with mcpm globally.
 *   3. On install success, run `mcpm client edit <client> --add-server
 *      <name> --force` per intersection client so each client's actual
 *      config file gets the server.
 *
 * Failures are non-fatal:
 *   - mcpm not on PATH → silent skip; agentbrew state stays authoritative.
 *   - server not in mcpm's public registry (team-overlay, custom entries
 *     from `catalog-overlay.yaml`) → `mcpm install` exits 0 with an
 *     `Error: Server '<name>' not found in registry.` stdout message but
 *     doesn't write to servers.json. Detected via {@link readMcpmServer}
 *     after install; falls back to `mcpm new` with the catalog's
 *     command/args/env/url so intersection clients still get wired.
 *   - per-client edit failures are surfaced individually by
 *     {@link delegateMcpClientEdit}; the helper logs which clients
 *     succeeded so the user can re-run for the failures.
 */
function bridgeCatalogMcpToMcpm(server: CatalogMcpServer): void {
  const state = requireState();
  if (!state) return;
  const detectedAgents = state.agents.filter((a) => a.detected).map((a) => a.name);
  if (detectedAgents.length === 0) return;

  // Short-circuit when no intersection clients are detected. Without
  // this guard, `delegateMcpInstall` still spawns `mcpm install` even
  // for carve-out-only setups (slice 4c made the subprocess
  // unconditional), which is wasteful and makes integration tests slow.
  const { clients } = buildMcpmClientList(detectedAgents);
  if (clients.length === 0) return;

  // MCPM would pass `${VAR}` to the server as text; sync writes such a server into each agent.
  const catalogEntry: McpServer = {
    name: server.name,
    command: server.command ?? "",
    args: server.args ?? [],
    env: server.env ?? {},
    url: server.url,
    headers: server.headers,
    source: "catalog",
  };
  // MCPM has no SSE form, so sync writes such a server into each agent.
  if (server.transport === "sse") return;
  if (mcpSetupRoute(catalogEntry) === "direct") {
    console.log(chalk.dim(`  ${server.name} needs variables, so MCPM does not get it. Run: agentbrew sync`));
    return;
  }

  const installResult = delegateMcpInstall({ serverName: server.name, agents: detectedAgents });
  if (!installResult.ok) return;

  // mcpm install exits 0 even when the server isn't in mcpm's public
  // registry — it prints "Error: Server '<name>' not found in registry."
  // to stdout and walks away. Verify via readMcpmServer; if the entry
  // didn't land, fall back to `mcpm new` with the catalog's transport
  // shape so intersection clients (Claude Code,
  // claude-desktop, codex, gemini-cli, goose, cline, roo-code) still
  // get the server wired. This is what made team-overlay MCPs
  // (registry.npmjs.example.com) invisible to mcpm-delegated clients
  // even though `agentbrew install` reported success.
  if (!readMcpmServer(server.name)) {
    const newResult = delegateMcpNew({
      serverName: server.name,
      command: server.command,
      args: server.args,
      env: server.env,
      url: server.url,
      headers: server.headers,
    });
    if (!newResult.ok) {
      console.log(chalk.yellow(`  ⚠ Could not register ${server.name} with mcpm — intersection clients won't see it.`));
      return;
    }
    console.log(chalk.dim(`  Registered ${server.name} with mcpm via 'mcpm new' (not in public registry).`));
  }

  const editResult = delegateMcpClientEdit({ serverName: server.name, agents: detectedAgents });
  if (editResult.ok && editResult.perClient.length > 0) {
    const clientNames = editResult.perClient.map((r) => r.client).join(", ");
    console.log(chalk.dim(`  Wrote mcpm client configs for: ${clientNames}.`));
  }
}

/** Install an MCP server from the catalog. */
export async function installMcpServer(server: CatalogMcpServer): Promise<void> {
  console.log(chalk.bold(`\nInstalling MCP server: ${server.name}\n`));
  // Catalog entries may declare stdio transport (command/args) OR http
  // (url) — never both. Fall back to empty strings/arrays so the helper
  // signatures (which were authored before http-transport catalog entries
  // existed) stay structurally happy; the url + headers also pass through
  // so addMcpServer can route validateMcpServerInput down the URL branch
  // (otherwise an HTTP-only entry like `Acme Portal MCP Remote` fails with
  // "MCP server has an empty command. Stdio servers require a non-empty
  // command." despite the catalog entry having a valid `url:` field).
  assertAgentfileReadable(globalAgentfileDir());
  const adding = addMcpServer(server.name, server.command ?? "", server.args ?? [], server.env ?? {}, {
    ...(server.url ? { url: server.url } : {}),
    ...(server.transport && { transport: server.transport }),
    ...(server.headers ? { headers: server.headers } : {}),
  });

  // Persist to global Agentfile so authoritative sync doesn't remove it
  await listRecordedServer(adding, () =>
    addToAgentfile(
      globalAgentfileDir(),
      {
        name: server.name,
        command: server.command ?? "",
        args: server.args ?? [],
        env: server.env ?? {},
        source: "catalog",
        ...(server.url ? { url: server.url } : {}),
        ...(server.headers ? { headers: server.headers } : {}),
      },
      { create: true },
    ),
  );

  // Bridge to mcpm for the MCP_INTERSECTION_AGENTS mcpm intersection (best-effort).
  bridgeCatalogMcpToMcpm(server);

  if (server.name === MEMORY_MANAGED_SERVER_NAME && server.args?.includes(MEMORY_STDIO_SPEC)) {
    console.log("Memory over stdio stays on 12.9.0. Use the managed daemon for a backed-up upgrade.");
  }
  showMcpMissingEnvVars(server);
}

type RuleAddStatus = "added" | "already-present" | "no-rules-file";

/** Marker the catalog emits around every installed rule. */
const ruleMarker = (name: string): string => `<!-- rule: ${name} -->`;

const CATALOG_RULES_SECTION_HEADING = "## Catalog rule markers";

/** Insert catalog rule bodies before Pull/fetch so section token metrics stay accurate. */
export function insertCatalogRuleBlock(existing: string, ruleName: string, templated: string): string {
  const block = `${ruleMarker(ruleName)}\n${templated.trimEnd()}\n`;
  const headingIdx = existing.indexOf(CATALOG_RULES_SECTION_HEADING);
  if (headingIdx === -1) {
    const separator = `\n\n${ruleMarker(ruleName)}\n`;
    return `${existing.trimEnd()}${separator}${templated.trimEnd()}\n`;
  }
  const pullIdx = existing.indexOf("\n## Pull/fetch latest workflow");
  const insertAt = pullIdx === -1 ? existing.length : pullIdx;
  const before = existing.slice(0, insertAt).trimEnd();
  const after = existing.slice(insertAt);
  const spacer = before.endsWith("\n") ? "\n" : "\n\n";
  return `${before}${spacer}${block}${after.startsWith("\n") ? after : `\n${after}`}`;
}

/**
 * Append a rule to shared-rules.md after templating its content.
 *
 * Dedup is **marker-based**: if `<!-- rule: <name> -->` already appears in the
 * file we treat the rule as installed regardless of whether the body matches
 * the current catalog version. Rationale (shipped in PR #731):
 *
 * - Users who hand-wrote the rule under a different wording get an append-dup
 *   today because the content-diff-based check misses them. Marker-based dedup
 *   means "add the marker yourself to claim ownership" or "let agentbrew
 *   install it and own it going forward."
 * - It mirrors how the rest of the catalog uses markers (`<!-- hook:`,
 *   `<!-- instructions:`, etc.) — content is ephemeral, the marker is the
 *   authoritative "already installed" flag.
 * - Updating a rule's text becomes an explicit two-step: `rules remove <name>`
 *   (removes the marker + block), then `rules install <name>` (writes the new
 *   version). No silent content-replace that clobbers user edits.
 *
 * Templating still runs before the write so the persisted text uses the
 * resolved `{{ user_name }}` value. Callers may pass explicit `vars` to keep
 * tests deterministic; production paths resolve them from env + git.
 */
export function addRuleToSharedRules(rule: CatalogRule, vars?: TemplateVars): RuleAddStatus {
  const existing = loadSharedRules();
  if (existing === undefined) return "no-rules-file";

  if (existing.includes(ruleMarker(rule.name))) return "already-present";

  const templateVars = vars ?? resolveTemplateVars();
  const templated = applyRuleTemplate(rule.content, templateVars);
  const updated = insertCatalogRuleBlock(existing, rule.name, templated);
  saveSharedRules(updated);
  recordRuleHash(rule.name, templated);
  return "added";
}

type RuleRemoveStatus = "removed" | "not-installed" | "no-rules-file";

/** True for a line that ends a catalog rule block: any Markdown heading or any `<!--` managed marker. */
export function isRuleBlockBoundary(line: string): boolean {
  return /^#{1,6}\s/.test(line) || /^\s*<!--/.test(line);
}

/**
 * Line ranges `[start, end)` of every block owned by `<!-- rule: <name> -->`.
 *
 * A block starts at its marker line and ends before the next heading or
 * `<!--` marker (another rule, `agentfile-rules`, any managed section), or at
 * end of file. Extract, remove, and refresh all use these bounds, so they
 * read and write the same block and never touch user text after it (#2007).
 */
function ruleBlockRanges(lines: string[], ruleName: string): Array<{ start: number; end: number }> {
  const marker = ruleMarker(ruleName);
  const ranges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trimStart().startsWith(marker)) continue;
    let end = i + 1;
    while (end < lines.length && !isRuleBlockBoundary(lines[end])) end++;
    ranges.push({ start: i, end });
    i = end - 1;
  }
  return ranges;
}

/**
 * Remove a rule's marker and content block from shared-rules.md.
 *
 * The block bounds come from `ruleBlockRanges`. This is the inverse of
 * `addRuleToSharedRules`: installing writes a marker + content block;
 * removing deletes both and leaves the text after the block unchanged.
 *
 * The four edge cases from the original `rules remove` design (PR #735):
 * - Marker present → delete marker + block, return "removed".
 * - Marker absent → return "not-installed" (idempotent — exit 0 upstream).
 * - File missing → return "no-rules-file".
 * - Multiple markers with the same name (shouldn't happen because dedup
 *   prevents it on the install side, but defensively) → delete all blocks.
 *
 * Trailing blank lines are collapsed so repeated install/remove cycles
 * don't leave the file with growing whitespace.
 */
export function removeRuleFromSharedRules(ruleName: string): RuleRemoveStatus {
  const existing = loadSharedRules();
  if (existing === undefined) return "no-rules-file";

  const updated = removeRuleBlockFromText(existing, ruleName);
  if (updated === undefined) return "not-installed";

  saveSharedRules(updated);
  return "removed";
}

/** Remove a catalog rule block from text without persisting (inverse of addRuleToSharedRules). */
export function removeRuleBlockFromText(existing: string, ruleName: string): string | undefined {
  const lines = existing.split("\n");
  const ranges = ruleBlockRanges(lines, ruleName);
  if (ranges.length === 0) return undefined;

  const kept = lines.filter((_, i) => !ranges.some((range) => i >= range.start && i < range.end));

  // Collapse trailing blank lines into a single newline so the file stays tidy.
  while (kept.length > 1 && kept[kept.length - 1].trim() === "" && kept[kept.length - 2].trim() === "") {
    kept.pop();
  }
  return `${kept.join("\n").trimEnd()}\n`;
}

/** Extract templated body text for an installed catalog rule (marker excluded). */
export function extractRuleBlockContent(existing: string, ruleName: string): string | undefined {
  const lines = existing.split("\n");
  const [range] = ruleBlockRanges(lines, ruleName);
  if (range === undefined) return undefined;
  return lines
    .slice(range.start + 1, range.end)
    .join("\n")
    .trimEnd();
}

/**
 * Replace the body of a catalog rule block in place. Text before and after the
 * block, and the blank lines that separate the block from the next section,
 * stay byte-identical. Duplicate blocks for the same rule are dropped.
 */
function replaceRuleBlockInText(existing: string, ruleName: string, templated: string): string | undefined {
  const lines = existing.split("\n");
  const ranges = ruleBlockRanges(lines, ruleName);
  const [first, ...duplicates] = ranges;
  if (first === undefined) return undefined;

  let bodyEnd = first.end;
  while (bodyEnd > first.start + 1 && lines[bodyEnd - 1].trim() === "") bodyEnd--;
  const block = [lines[first.start], ...templated.trimEnd().split("\n"), ...lines.slice(bodyEnd, first.end)];

  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i === first.start) {
      out.push(...block);
      i = first.end - 1;
      continue;
    }
    if (duplicates.some((range) => i >= range.start && i < range.end)) continue;
    out.push(lines[i]);
  }
  return out.join("\n");
}

export type RuleRefreshStatus =
  | "refreshed"
  | "would-refresh"
  | "unchanged"
  | "preserved"
  | "not-installed"
  | "no-rules-file";

export interface RuleRefreshOptions {
  vars?: TemplateVars;
  /** Replace the block even when it was edited or has no recorded catalog hash. */
  force?: boolean;
  /** Report the change without writing. */
  dryRun?: boolean;
}

export interface RuleRefreshResult {
  status: RuleRefreshStatus;
  before?: string;
  after?: string;
}

/**
 * Replace an agentbrew-owned catalog rule block when the catalog body changed.
 * A block counts as owned only when its current body still matches the hash
 * recorded at install/refresh time. Edited or unrecorded blocks are preserved
 * unless `force` is set.
 */
export function refreshOwnedCatalogRuleBlockDetailed(
  rule: CatalogRule,
  options: RuleRefreshOptions = {},
): RuleRefreshResult {
  const existing = loadSharedRules();
  if (existing === undefined) return { status: "no-rules-file" };
  if (!existing.includes(ruleMarker(rule.name))) return { status: "not-installed" };

  const templated = applyRuleTemplate(rule.content, options.vars ?? resolveTemplateVars()).trimEnd();
  const currentBody = extractRuleBlockContent(existing, rule.name) ?? "";
  if (currentBody === templated) {
    if (!options.dryRun && readRuleHashes()[rule.name] !== hashRuleBody(templated))
      recordRuleHash(rule.name, templated);
    return { status: "unchanged" };
  }

  const owned = readRuleHashes()[rule.name] === hashRuleBody(currentBody);
  if (!owned && !options.force) return { status: "preserved", before: currentBody, after: templated };
  if (options.dryRun) return { status: "would-refresh", before: currentBody, after: templated };

  const updated = replaceRuleBlockInText(existing, rule.name, templated);
  if (updated === undefined) return { status: "not-installed" };

  saveSharedRules(updated);
  recordRuleHash(rule.name, templated);
  return { status: "refreshed", before: currentBody, after: templated };
}

/** Status-only wrapper kept for callers that do not need the diff. */
export function refreshOwnedCatalogRuleBlock(rule: CatalogRule, vars?: TemplateVars): RuleRefreshStatus {
  return refreshOwnedCatalogRuleBlockDetailed(rule, { vars }).status;
}

export interface RecommendedRuleRefresh {
  refreshed: string[];
  unchanged: number;
  /** Installed blocks left alone because the user edited them or agentbrew has no hash for them. */
  preserved: string[];
  /** Dry run only: blocks that a real run would replace. */
  wouldRefresh: Array<{ name: string; before: string; after: string }>;
}

/** Refresh every installed recommended catalog rule from catalog.yaml (sync --pull path). */
export function refreshRecommendedCatalogRules(
  rules: CatalogRule[],
  options: Omit<RuleRefreshOptions, "vars"> = {},
): RecommendedRuleRefresh {
  const result: RecommendedRuleRefresh = { refreshed: [], unchanged: 0, preserved: [], wouldRefresh: [] };
  for (const rule of rules.filter((r) => r.recommended)) {
    const { status, before, after } = refreshOwnedCatalogRuleBlockDetailed(rule, options);
    if (status === "refreshed") result.refreshed.push(rule.name);
    else if (status === "unchanged") result.unchanged++;
    else if (status === "preserved") result.preserved.push(rule.name);
    else if (status === "would-refresh")
      result.wouldRefresh.push({ name: rule.name, before: before ?? "", after: after ?? "" });
  }
  return result;
}

/**
 * Installed catalog rule blocks whose body differs from the catalog, without
 * writing anything. `kept`: edited or unrecorded, so refresh leaves them alone.
 * `refreshable`: still agentbrew-owned, so the next `sync --pull` replaces them.
 */
export function catalogRuleDrift(rules: CatalogRule[]): { kept: string[]; refreshable: string[] } {
  const drift = { kept: [] as string[], refreshable: [] as string[] };
  for (const rule of rules) {
    const { status } = refreshOwnedCatalogRuleBlockDetailed(rule, { dryRun: true });
    if (status === "preserved") drift.kept.push(rule.name);
    else if (status === "would-refresh") drift.refreshable.push(rule.name);
  }
  return drift;
}

/** Install a rule set from the catalog into shared-rules.md. */
export function installRule(rule: CatalogRule): RuleAddStatus {
  console.log(chalk.bold(`\nInstalling rule set: ${rule.name}\n`));

  const status = addRuleToSharedRules(rule);
  if (status === "added") {
    console.log(`  ${ICON_SUCCESS} ${rule.name} — added to shared-rules.md`);
    console.log(chalk.dim("  Run `agentbrew sync --only rules` to deploy to all agents."));
  } else if (status === "already-present") {
    console.log(`  ${ICON_SUCCESS} ${rule.name} — already present in shared-rules.md`);
  } else {
    console.log(chalk.dim(applyRuleTemplate(rule.content, resolveTemplateVars())));
    console.error(chalk.yellow("  No shared rules file found. Run `agentbrew rules init` first,"));
    console.error(chalk.yellow("  or create ~/.config/agentbrew/shared-rules.md manually."));
  }
  return status;
}

/** Resolves the source directory for CLI tool command files.
 *
 * Two layouts to honor: (a) source mode (running via `tsx src/cli.ts`):
 * `import.meta.dirname` is `src/catalog/`, so `../cli-commands/<tool>`
 * lands at `src/cli-commands/<tool>/`. (b) Bundled mode (running via
 * `node dist/cli.js`): `import.meta.dirname` is `dist/` and `tsup`
 * copies `src/cli-commands/` to `dist/cli-commands/` via the
 * `onSuccess` hook in `tsup.config.ts`, so `cli-commands/<tool>` lands
 * at `dist/cli-commands/<tool>/`. We try both and pick whichever
 * exists. */
function resolveCliCommandsDir(toolName: string): string | undefined {
  const sourceModeDir = join(import.meta.dirname, "..", "cli-commands", toolName);
  const bundledModeDir = join(import.meta.dirname, "cli-commands", toolName);
  if (existsSync(sourceModeDir)) return sourceModeDir;
  if (existsSync(bundledModeDir)) return bundledModeDir;
  return undefined;
}

/** Copies command files from the source dir to the commands dir. Returns number of files copied. */
function copyCommandFiles(tool: CatalogCliTool, sourceDir: string, commandsDir: string): number {
  let copied = 0;
  for (const cmdFile of tool.commands) {
    const filename = cmdFile.endsWith(".md") ? cmdFile : `${cmdFile}.md`;
    const src = join(sourceDir, filename);
    if (existsSync(src)) {
      const content = readFileSync(src, "utf-8");
      const target = join(commandsDir, filename);
      if (writeOwnedCommand(target, content)) {
        console.log(`  ${ICON_SUCCESS} ${filename}`);
        copied++;
      } else {
        cliError(
          `  ${filename} already exists. Kept your command: ${target}. To replace it, move that file aside and retry.`,
        );
      }
    } else {
      console.error(`  ${ICON_WARNING} ${filename} not found in catalog`);
    }
  }
  return copied;
}

/** Displays missing env var warnings and setup instructions for a CLI tool. */
function showCliToolMissingEnvVars(tool: CatalogCliTool): void {
  if (!tool.env || Object.keys(tool.env).length === 0) return;
  const missingVars = Object.keys(tool.env).filter((v) => !isEnvVarResolved(v));
  if (missingVars.length === 0) return;

  console.error(chalk.yellow(`\n  ⚠ ${tool.name} needs ${missingVars.length} env var(s): ${missingVars.join(", ")}`));
  if (tool.note) console.log(chalk.dim(`  ${tool.note}`));

  if (tool.setup) {
    for (const varName of missingVars) {
      const info = tool.setup[varName];
      if (info) {
        printEnvVarInstruction(varName, info);
      }
    }
  }

  console.log(chalk.dim(`\n  Run ${chalk.white("agentbrew setup")} to configure env vars.\n`));
}

/** Install a CLI tool from the catalog — copies command files to the commands dir. */
export async function installCliTool(tool: CatalogCliTool): Promise<void> {
  console.log(chalk.bold(`\nInstalling CLI tool: ${tool.name}\n`));

  const commandsDir = expandHome(COMMANDS_DIR);
  mkdirSync(commandsDir, { recursive: true });

  const sourceDir = resolveCliCommandsDir(tool.name);
  if (!sourceDir) {
    cliError(
      `  Command files not found for '${tool.name}'.`,
      "Reinstall agentbrew, or check that the catalog or overlay listing this tool ships its command folder.",
    );
    return;
  }

  const copied = copyCommandFiles(tool, sourceDir, commandsDir);
  if (copied > 0) {
    console.log(chalk.dim(`\n  ${copied} command(s) copied to ${commandsDir}`));
    console.log(chalk.dim("  Run `agentbrew sync --only commands` to deploy to all agents."));
  }

  showCliToolMissingEnvVars(tool);
}

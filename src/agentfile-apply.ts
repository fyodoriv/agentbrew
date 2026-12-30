import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { detectSourceType } from "./add-source.js";
import type { Agentfile, AgentfileHookEntry } from "./agentfile.js";
import {
  getStateServers,
  getStateSources,
  loadAgentfile,
  loadAgentfileFromPath,
  resolveAgentfileMcp,
  validateAgentfileMcp,
} from "./agentfile.js";
import { setExclusionOwners } from "./agentfile-exclusions.js";
import { mergeDeclaredHooks, releaseDeletedAgentfiles } from "./agentfile-hooks.js";
import { mcpDefinitions, serverSettings, withMcpDefinitions } from "./agentfile-mcp-owners.js";
import {
  agentfileOwner,
  agentfileOwners,
  isDeletedAgentfile,
  isLiveOwner,
  standardAgentfilePath,
} from "./agentfile-owners.js";
import { mergeStateSkillDirectories } from "./agentfile-skill-directories.js";
import { loadCatalog } from "./catalog/types.js";
import { MEMORY_MANAGED_SERVER_NAME } from "./memory/constants.js";
import { ensureMemoryMcpServer, mergeMemoryPackPaths } from "./memory/enable.js";
import { resolveMemoryPackPaths } from "./memory/pack-paths.js";
import { SHARED_RULES_PATH } from "./paths.js";
import { dedupeAgentfileRulesBlocks, stripRulesDuplicatingExisting } from "./rules-hygiene.js";
import { offSkillKeys } from "./skills-off.js";
import {
  backsHandInstalledSkill,
  pruneDroppedAgentfileSkills,
  removeInstalledSkillStaging,
} from "./source-skill-prune.js";
import { loadState, saveState } from "./state.js";
import { linkedWorktreeToSkip, linkedWorktreeWarning } from "./sync/linked-worktree.js";
import { indexOfMarkerAtLineStart } from "./sync/marker-utils.js";
import {
  hashAgentfileRuleBody,
  reapplyRuleOwners,
  recordMemoryPackOwners,
  ruleHashes,
} from "./sync/stale-agentfile-artifacts.js";
import type { AgentBrewState, ManagedHook, McpServer, McpServerSettings } from "./types.js";
import { ICON_SUCCESS } from "./ui/output.js";
import { expandHome } from "./utils.js";

/** Result of applying an Agentfile to state. */
export interface ApplyAgentfileResult {
  serversAdded: string[];
  serversUpdated: string[];
  serversRemoved: string[];
  sourcesAdded: string[];
  commandDirsAdded: string[];
  agentDirsAdded: string[];
  skillsToInstall: string[];
  /** Every name under `skills:`, known or not, for the check after sync. */
  requestedSkills?: string[];
  rulesUpdated: boolean;
  hooksUpdated: boolean;
  recommendedRequested: boolean;
  /** Agent names whose `detected` flag was flipped to false in state by the
   *  Agentfile's `excludeAgents:` list. */
  excludedAgents: string[];
  /** True when the Agentfile's `defaultModel`/`defaultEffort`/`modelOverrides` changed state. */
  defaultModelUpdated: boolean;
}

interface ApplyAgentfileOptions {
  quiet?: boolean;
  authoritative?: boolean;
  /**
   * Remove directories, sources and skills this Agentfile owns but no longer
   * declares. Defaults to `authoritative`. Ownership is the exact Agentfile
   * directory, so a project apply can prune safely: another checkout of the
   * same repo owns its own entries.
   */
  pruneOwnedDirs?: boolean;
  includeSkillInstallReport?: boolean;
  /** Selected sync invocation: defer excluded live rule writes and owned skill cleanup. */
  syncModules?: readonly string[];
  /** Apply the matching content fields during ordinary selected sync. */
  scopeAgentfileContent?: boolean;
  /** Stable logical owner for a generated Agentfile read from a temporary file. */
  agentfileBaseDir?: string;
  /** Files read to build this sync's merged workspace declaration. */
  workspaceInputs?: readonly string[];
  dryRun?: boolean;
  stateOverride?: AgentBrewState;
  /** The caller checks `requestedSkills` after sync, so give no unknown-skill warning now. */
  checksSkillsAfterSync?: boolean;
}

function cloneStateForDryRun(state: AgentBrewState): AgentBrewState {
  return JSON.parse(JSON.stringify(state)) as AgentBrewState;
}

function reportAgentfileInstallRequests(
  skillsToInstall: string[],
  recommendedRequested: boolean,
  quiet: boolean,
  includeSkillInstallReport: boolean,
  dryRun: boolean,
): void {
  if (quiet || !includeSkillInstallReport) return;
  if (skillsToInstall.length > 0) {
    if (dryRun) {
      console.log(
        chalk.dim(
          `  ~ Agentfile preview — would install ${skillsToInstall.length} skill(s): ${skillsToInstall.join(", ")}`,
        ),
      );
    } else {
      // Name the skills explicitly so users can cross-reference the count against
      // the list. Previously we only printed the count, which was easy to confuse
      // with the separate "Installing recommended items: Skills: ..." list that
      // `installRecommended` prints immediately afterwards when
      // `recommendedRequested` is also true. See `status-numbers-self-consistent`.
      console.log(
        `  ${ICON_SUCCESS} ${skillsToInstall.length} skill(s) from Agentfile to install: ${skillsToInstall.join(", ")}`,
      );
    }
  }
  if (recommendedRequested) {
    const message = dryRun
      ? "Agentfile preview — would install recommended set"
      : "Recommended set requested by Agentfile";
    console.log(dryRun ? chalk.dim(`  ~ ${message}`) : `  ${ICON_SUCCESS} ${message}`);
  }
}

/** Check if two MCP server definitions differ in command, args, or env. */
function serverConfigChanged(existing: McpServerSettings, incoming: McpServerSettings): boolean {
  if (existing.command !== incoming.command) return true;
  if (existing.url !== incoming.url) return true;
  if (existing.transport !== incoming.transport) return true;
  if (JSON.stringify(existing.args) !== JSON.stringify(incoming.args)) return true;
  if (JSON.stringify(existing.env) !== JSON.stringify(incoming.env)) return true;
  if (JSON.stringify(existing.headers ?? {}) !== JSON.stringify(incoming.headers ?? {})) return true;
  return false;
}

/** Name the MCP servers an Agentfile skipped because the user removed them. */
function printDeclinedMcp(declined: string[]): void {
  if (declined.length === 0) return;
  console.log(
    chalk.dim(
      `  Skipped MCP server(s) you removed: ${declined.join(", ")}. Run \`agentbrew install <name>\` to add one back.`,
    ),
  );
}

/** Short names the Agentfile lists that no catalog knows, for example after an upgrade. */
function unresolvedNames(agentfile: Agentfile, resolved: McpServer[]): Set<string> {
  const known = new Set(resolved.map((s) => s.name));
  return new Set((agentfile.mcp ?? []).filter((e): e is string => typeof e === "string" && !known.has(e)));
}

/** Printed also by a quiet sync: the person must learn that the catalog no longer has the server. */
function warnKeptUnknown(servers: McpServer[]): void {
  for (const { name } of servers) {
    console.warn(
      chalk.yellow(
        `  ⚠ MCP server '${name}' is not in the catalog. Kept your saved settings. Next: write its command or url under mcp: in the Agentfile, or run \`agentbrew remove ${name}\`.`,
      ),
    );
  }
}

interface McpDeclaration {
  file: string;
  covered: Set<string>;
  workspaceActive: boolean;
  authoritative: boolean;
  release: boolean;
  servers: Map<string, McpServer>;
  unknown: Set<string>;
}

/** A global declaration adopts discovered servers. A project borrows personal settings until release. */
function claimMcpServer(saved: McpServer, authoritative: boolean): McpServer {
  if (saved.source !== "discovered" && saved.source !== "user") return saved;
  if (authoritative) return saved.source === "discovered" ? { ...saved, source: "agentfile" } : saved;
  if (agentfileOwners(saved)) return saved;
  return { ...saved, source: "agentfile", personalSettings: { ...serverSettings(saved), source: saved.source } };
}

function remainingMcpOwners(owners: Map<string, McpServerSettings>, folder: string, declaration?: McpDeclaration) {
  const remaining = new Map(owners);
  if (declaration?.release !== false) {
    for (const owner of owners.keys()) {
      if (declaration?.covered.has(owner) || !isLiveOwner(owner, folder, declaration?.workspaceActive ?? false)) {
        remaining.delete(owner);
      }
    }
  }
  return remaining;
}

/** The last project wins. A global apply refreshes the fallback without overriding a project. */
function nextServer(saved: McpServer, folder: string, declaration?: McpDeclaration): McpServer | undefined {
  const incoming = declaration?.servers.get(saved.name);
  const owners = mcpDefinitions(saved);
  const remaining = remainingMcpOwners(owners, folder, declaration);
  if (incoming && declaration) {
    remaining.delete(declaration.file);
    const entry = [declaration.file, serverSettings(incoming)] as const;
    const ordered = declaration.authoritative ? new Map([entry, ...remaining]) : remaining.set(...entry);
    const claimed = claimMcpServer(saved, declaration.authoritative);
    if (claimed === saved && JSON.stringify([...owners]) === JSON.stringify([...ordered])) return saved;
    return withMcpDefinitions(claimed, ordered);
  }
  if (saved.source === "discovered" || declaration?.unknown.has(saved.name)) return saved;
  if (!owners.size) return declaration?.authoritative && declaration.release ? undefined : saved;
  return remaining.size === owners.size ? saved : withMcpDefinitions(saved, remaining);
}

function reconcileMcpServers(state: AgentBrewState, folder: string, declaration?: McpDeclaration) {
  const servers = getStateServers(state);
  const managedName = state.memory?.enabled ? MEMORY_MANAGED_SERVER_NAME : undefined;
  const updated: string[] = [];
  const removed: string[] = [];
  const kept: McpServer[] = [];
  const existing = new Set(servers.map((server) => server.name));
  for (const server of servers) {
    const next = server.name === managedName ? server : nextServer(server, folder, declaration);
    if (!next) {
      removed.push(server.name);
      continue;
    }
    if (next !== server && serverConfigChanged(server, next)) updated.push(server.name);
    kept.push(next);
  }
  const additions = declaration ? [...declaration.servers.values()].filter((s) => !existing.has(s.name)) : [];
  if (declaration) kept.push(...additions.map((s) => ({ ...s, declaredBy: [declaration.file] })));
  const changed = kept.length !== servers.length || kept.some((server, index) => server !== servers[index]);
  if (changed) state.mcpServers = kept;
  return { added: additions.map((s) => s.name), updated, removed, changed };
}

/** Merge MCP servers from Agentfile into state. Returns names added/updated/removed. */
function mergeAgentfileMcp(
  agentfile: Agentfile,
  state: AgentBrewState,
  file: string,
  options: ApplyAgentfileOptions = {},
) {
  const authoritative = options.authoritative ?? false;
  const release = options.pruneOwnedDirs !== false && !(options.workspaceInputs && !authoritative);
  const declinedNames = new Set(state.declinedMcpServers);
  const declined: string[] = [];
  // After resolution the shorthand and a custom definition share a name.
  // Only the shorthand stays off when a machine manifest restores it.
  let manifest = agentfile;
  if (authoritative && declinedNames.has("playwright") && agentfile.mcp?.includes("playwright")) {
    manifest = { ...agentfile, mcp: agentfile.mcp.filter((entry) => entry !== "playwright") };
    declined.push("playwright");
  }
  const resolvedServers = resolveAgentfileMcp(manifest).filter((server) => {
    if (authoritative || !declinedNames.has(server.name)) return true;
    declined.push(server.name);
    return false;
  });
  const unknown = unresolvedNames(manifest, resolvedServers);
  if (authoritative) warnKeptUnknown(getStateServers(state).filter((s) => unknown.has(s.name)));
  const servers = new Map(resolvedServers.map((server) => [server.name, server]));
  const covered = new Set([file, ...(options.workspaceInputs ?? []).map(agentfileOwner)]);
  const workspaceActive = !authoritative || !!options.workspaceInputs || !!agentfile.workspaceRoots?.length;
  const declaration = { file, covered, workspaceActive, authoritative, release, servers, unknown };
  return { ...reconcileMcpServers(state, dirname(file), declaration), declined };
}

/** Merge sources from Agentfile into state. Returns URLs added. */
function mergeAgentfileSources(
  agentfile: { sources?: string[]; skills?: string[] },
  state: AgentBrewState,
  prune: boolean,
  baseDir: string,
): string[] {
  if (!agentfile.sources) return [];

  // getStateSources returns a copy: mutate it, then assign it back once.
  const sources = getStateSources(state);
  // A portable Agentfile can spell a local source with ~ while state holds the expanded path.
  const existingUrls = new Set(sources.map((s) => expandHome(s.url)));
  const added: string[] = [];
  let finalSources = sources;

  for (const sourceUrl of agentfile.sources) {
    const normalizedSourceUrl = normalizeAgentfileSourceUrl(sourceUrl, baseDir);
    if (!existingUrls.has(expandHome(normalizedSourceUrl))) {
      sources.push({
        url: normalizedSourceUrl,
        type: detectSourceType(normalizedSourceUrl),
        skillsInstalled: [],
        availableItems: [],
        addedAt: new Date().toISOString(),
        origin: "agentfile",
      });
      added.push(normalizedSourceUrl);
    }
  }

  if (prune) {
    const agentfileSourceUrls = new Set(
      agentfile.sources.map((sourceUrl) => expandHome(normalizeAgentfileSourceUrl(sourceUrl, baseDir))),
    );
    // Preserve sources whose origin is "team:<label>" — they are owned by the
    // active team overlay (managed via `agentbrew team set|unset`), not by the
    // Agentfile being applied. Pruning them would silently drop the team's
    // team-skills, example-app, etc. on every `agentbrew sync` cycle. See
    // sync-wipes-team-origin-sources in TASKS.md for the failure mode.
    const isTeamOwned = (s: { origin?: string }): boolean =>
      typeof s.origin === "string" && s.origin.startsWith("team:");
    // Preserve sources that back a skill the Agentfile lists. Catalog installs
    // add such sources without a `sources:` entry, so pruning them would delete
    // skills the Agentfile declares.
    const agentfileSkills = new Set(agentfile.skills ?? []);
    const backsAgentfileSkill = (s: { skillsInstalled?: string[] }): boolean =>
      (s.skillsInstalled ?? []).some((skill) => agentfileSkills.has(skill));
    finalSources = sources.filter(
      (s) =>
        agentfileSourceUrls.has(expandHome(s.url)) ||
        isTeamOwned(s) ||
        backsAgentfileSkill(s) ||
        backsHandInstalledSkill(s, state),
    );
  }
  if (added.length > 0 || finalSources.length !== sources.length) state.sources = finalSources;

  return added;
}

function normalizeAgentfileSourceUrl(sourceUrl: string, baseDir: string): string {
  if (sourceUrl.startsWith("./") || sourceUrl.startsWith("../")) {
    return join(baseDir, sourceUrl);
  }
  return sourceUrl;
}

/** True when a `skills:` name is a catalog skill or a built-in one. */
export function isKnownAgentfileSkill(name: string): boolean {
  const agentBrewDir = process.env.AGENTBREW_DIR ?? resolve(join(fileURLToPath(import.meta.url), "..", ".."));
  return (
    loadCatalog().skills.some((skill) => skill.name === name) ||
    existsSync(join(agentBrewDir, "skill-plugins", "dev", name, "SKILL.md"))
  );
}

/** Collect catalog skills from Agentfile that need installing. */
function collectAgentfileSkills(agentfile: { skills?: string[] }, quiet: boolean): string[] {
  const result: string[] = [];

  for (const skillName of agentfile.skills ?? []) {
    if (isKnownAgentfileSkill(skillName)) {
      result.push(skillName);
    } else if (!quiet) {
      console.warn(chalk.yellow(`  ⚠ Unknown skill in Agentfile: ${skillName}`));
    }
  }

  return result;
}

export function agentfileRulesSourceId(baseDir: string): string {
  const slug = basename(baseDir)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "agentfile";
}

const AGENTFILE_RULES_BLOCK_RE = /<!--\s*agentfile-rules:\s*\S+\s*-->[\s\S]*?<!--\s*\/agentfile-rules:\s*\S+\s*-->/g;

function findUnmanagedOccurrence(existing: string, needle: string): number {
  const managedRanges: Array<[number, number]> = [];
  for (const match of existing.matchAll(AGENTFILE_RULES_BLOCK_RE)) {
    managedRanges.push([match.index, match.index + match[0].length]);
  }
  let from = 0;
  while (from <= existing.length) {
    const idx = existing.indexOf(needle, from);
    if (idx === -1) return -1;
    const end = idx + needle.length;
    if (!managedRanges.some(([start, stop]) => idx < stop && end > start)) return idx;
    from = idx + 1;
  }
  return -1;
}

function insertAgentfileRulesBlock(existing: string, open: string, body: string, close: string): string {
  const block = `${open}\n${body}\n${close}\n`;
  const pullIdx = existing.indexOf("\n## Pull/fetch latest workflow");
  const catalogIdx = existing.indexOf("\n## Catalog rule markers");
  const insertAt = pullIdx !== -1 ? pullIdx : catalogIdx !== -1 ? catalogIdx : existing.trim() ? existing.length : 0;
  const before = existing.slice(0, insertAt).trimEnd();
  const after = existing.slice(insertAt);
  const spacer = before ? "\n\n" : "";
  return `${before}${spacer}${block}${after.startsWith("\n") ? after : `\n${after}`}`;
}

export function mergeRulesIntoSharedContent(
  existing: string,
  rulesContent: string,
  sourceId: string,
): { content: string; changed: boolean } {
  const merged = dedupeAgentfileRulesBlocks(replaceRuleBlock(existing, rulesContent, sourceId));
  const content = merged.removed.length ? `${merged.content.trimEnd()}\n` : merged.content;
  return { content, changed: content !== existing };
}

function replaceRuleBlock(existing: string, rulesContent: string, sourceId: string): string {
  const open = `<!-- agentfile-rules: ${sourceId} -->`;
  const close = `<!-- /agentfile-rules: ${sourceId} -->`;
  const body = stripRulesDuplicatingExisting(existing, rulesContent, { excludeSourceId: sourceId });

  const openIdx = indexOfMarkerAtLineStart(existing, open);
  const closeIdx = indexOfMarkerAtLineStart(existing, close);
  const hasBlock = openIdx !== -1 && closeIdx !== -1 && closeIdx > openIdx;
  // Nothing left to add (no rules, or every rule already exists elsewhere):
  // drop this source's block instead of writing an empty one.
  if (body === "") {
    if (!hasBlock) return existing;
    const after = existing.slice(closeIdx + close.length).replace(/^\n/, "");
    return `${existing.slice(0, openIdx)}${after}`;
  }
  if (hasBlock) {
    const current = existing.slice(openIdx + open.length, closeIdx).trim();
    if (current === body) return existing;
    const before = existing.slice(0, openIdx);
    const after = existing.slice(closeIdx + close.length);
    return `${before}${open}\n${body}\n${close}${after}`;
  }

  const occurrence = findUnmanagedOccurrence(existing, body);
  if (occurrence !== -1) {
    const before = existing.slice(0, occurrence);
    const after = existing.slice(occurrence + body.length);
    return `${before}${open}\n${body}\n${close}${after}`;
  }

  return insertAgentfileRulesBlock(existing, open, body, close);
}

/** The rule text of a `rules:` value. `missing` names a rules file that is not there. */
export function resolveAgentfileRules(rules: string | undefined, baseDir: string): { text: string; missing?: string } {
  const text = (rules ?? "").trim();
  const looksLikePath =
    text.startsWith("./") ||
    text.startsWith("../") ||
    text.startsWith("~/") ||
    (isAbsolute(text) && !text.includes("\n"));
  if (!looksLikePath) return { text };
  const expanded = expandHome(text);
  const path = isAbsolute(expanded) ? expanded : join(baseDir, text);
  return existsSync(path) ? { text: readFileSync(path, "utf-8").trim() } : { text, missing: path };
}

/** Merge rules from Agentfile into shared-rules.md. Returns true if updated. */
function mergeAgentfileRules(
  agentfile: { rules?: string },
  baseDir: string,
  dryRun: boolean,
  state: AgentBrewState,
  directoryOrPath: string,
): boolean {
  // No `rules:` key still runs the merge, so a block this Agentfile wrote before is removed.
  const { text: rulesContent, missing } = resolveAgentfileRules(agentfile.rules, baseDir);
  if (missing) console.warn(chalk.yellow(`  ⚠ Rules file not found: ${missing}`));

  const rulesPath = expandHome(SHARED_RULES_PATH);
  const existing = existsSync(rulesPath) ? readFileSync(rulesPath, "utf-8") : "";
  const id = agentfileRulesSourceId(baseDir);
  const merged = mergeRulesIntoSharedContent(existing, rulesContent, id);
  const content = merged.changed ? reapplyRuleOwners(state, existing, merged.content, id) : existing;
  if (rulesContent) {
    state.agentfileRuleOwners = { ...state.agentfileRuleOwners, [id]: resolve(baseDir) };
    state.agentfileRuleHashes = {
      ...state.agentfileRuleHashes,
      [id]: ruleHashes(content).get(id) ?? hashAgentfileRuleBody(""),
    };
    const isFile = directoryOrPath.endsWith(".yaml") || directoryOrPath.endsWith(".yml");
    const file = resolve(isFile ? directoryOrPath : standardAgentfilePath(directoryOrPath));
    const source = { file, hash: hashAgentfileRuleBody(rulesContent) };
    if (!missing) state.agentfileRuleSources = { ...state.agentfileRuleSources, [id]: source };
  } else {
    delete state.agentfileRuleSources?.[id];
  }
  if (content === existing) return false;
  if (dryRun) return true;

  writeFileAtomicSync(rulesPath, content, "utf-8");
  return true;
}

type SourceDirEntry = { label: string; path: string; origin?: string; agentfile?: string };

interface SourceDirMerge {
  dirs: SourceDirEntry[];
  added: string[];
  changed: boolean;
}

/**
 * Merge one Agentfile's declared source dirs into a state list.
 *
 * Each `origin: agentfile` entry records the owning Agentfile (its directory) in
 * `agentfile`. When `prune` is true, entries owned by this Agentfile that it no
 * longer declares are removed. Entries owned by another Agentfile, added by the
 * user, or written before ownership existed (no `agentfile`) are never removed.
 * A pre-ownership agentfile entry that is still declared is claimed (migration);
 * one that was already dropped stays until the user removes it.
 */
function mergeAgentfileSourceDirs(
  declared: string[] | undefined,
  existing: SourceDirEntry[] | undefined,
  baseDir: string,
  prune: boolean,
): SourceDirMerge {
  const declaredPaths = (declared ?? []).map((relPath) => (isAbsolute(relPath) ? relPath : join(baseDir, relPath)));
  let dirs = existing ?? [];
  let changed = false;

  if (prune) {
    const kept = dirs.filter(
      (d) => d.origin !== "agentfile" || d.agentfile !== baseDir || declaredPaths.includes(d.path),
    );
    changed = kept.length !== dirs.length;
    dirs = kept;
  }

  const added: string[] = [];
  for (const absPath of declaredPaths) {
    const entry = dirs.find((d) => d.path === absPath);
    if (!entry) {
      dirs.push({ label: basename(baseDir), path: absPath, origin: "agentfile" as const, agentfile: baseDir });
      added.push(absPath);
    } else if (entry.origin === "agentfile" && entry.agentfile === undefined) {
      entry.agentfile = baseDir;
      changed = true;
    }
  }

  return { dirs, added, changed: changed || added.length > 0 };
}

/** Merge command source dirs from Agentfile into state. Returns paths added and whether state changed. */
function mergeAgentfileCommandDirs(
  agentfile: { commands?: string[] },
  state: AgentBrewState,
  baseDir: string,
  prune: boolean,
): { added: string[]; changed: boolean } {
  const merged = mergeAgentfileSourceDirs(agentfile.commands, state.commandSourceDirs, baseDir, prune);
  if (merged.changed) state.commandSourceDirs = merged.dirs;
  return merged;
}

/** Merge agent definition source dirs from Agentfile into state. Returns paths added and whether state changed. */
function mergeAgentfileAgentDirs(
  agentfile: { agents?: string[] },
  state: AgentBrewState,
  baseDir: string,
  prune: boolean,
): { added: string[]; changed: boolean } {
  const merged = mergeAgentfileSourceDirs(agentfile.agents, state.agentSourceDirs, baseDir, prune);
  if (merged.changed) state.agentSourceDirs = merged.dirs;
  return merged;
}

/** /work moved to careerbrew (#610): drop the `workSteps` that older syncs saved in state. Returns true if state changed. */
function dropLegacyWorkSteps(state: AgentBrewState): boolean {
  if (state.workSteps === undefined) return false;
  delete state.workSteps;
  return true;
}

/** Convert an AgentfileHookEntry into a ManagedHook for state storage. */
function toManagedHook(entry: AgentfileHookEntry): ManagedHook {
  const hook: ManagedHook = {
    event: entry.event,
    matcher: entry.matcher,
    type: entry.type ?? (entry.prompt ? "prompt" : "command"),
    command: entry.command,
    prompt: entry.prompt,
    timeout: entry.timeout,
    source: "agentfile",
  };
  // Set optional fields only when present, so state.yaml stays free of undefined keys.
  if (entry.agents !== undefined) hook.agents = entry.agents;
  if (entry.async !== undefined) hook.async = entry.async;
  if (entry.asyncRewake !== undefined) hook.asyncRewake = entry.asyncRewake;
  if (entry.once !== undefined) hook.once = entry.once;
  if (entry.if !== undefined) hook.if = entry.if;
  if (entry.statusMessage !== undefined) hook.statusMessage = entry.statusMessage;
  return hook;
}

/** Each Agentfile may release only its own exclusions. */
function mergeAgentfileExcludeAgents(agentfile: Agentfile, state: AgentBrewState, owner: string) {
  const excluded = new Set(agentfile.excludeAgents);
  const excludedAgents: string[] = [];
  let changed = false;
  for (const agent of state.agents ?? []) {
    const previous = agent.excludedByAgentfiles ?? [];
    const owners = new Set(previous.filter((file) => file === owner || isLiveOwner(file, dirname(owner))));
    const wanted = excluded.has(agent.name);
    if (wanted === owners.has(owner) && owners.size === previous.length) continue;
    if (agent.detected) excludedAgents.push(agent.name);
    if (wanted) owners.add(owner);
    else owners.delete(owner);
    changed = true;
    setExclusionOwners(agent, [...owners]);
  }
  return { excludedAgents, changed };
}

/** Merge `defaultModel`/`defaultEffort`/`modelOverrides` into state. Set-when-present only —
 *  an Agentfile without the keys never clears an existing default, so project
 *  Agentfiles can't accidentally drop the machine-wide model choice. */
function mergeAgentfileDefaultModel(
  agentfile: { defaultModel?: string; defaultEffort?: string; modelOverrides?: Record<string, string | null> },
  state: AgentBrewState,
): boolean {
  let changed = false;
  if (agentfile.defaultModel !== undefined && state.defaultModel !== agentfile.defaultModel) {
    state.defaultModel = agentfile.defaultModel;
    changed = true;
  }
  if (agentfile.defaultEffort !== undefined && state.defaultEffort !== agentfile.defaultEffort) {
    state.defaultEffort = agentfile.defaultEffort;
    changed = true;
  }
  if (
    agentfile.modelOverrides !== undefined &&
    JSON.stringify(state.modelOverrides ?? {}) !== JSON.stringify(agentfile.modelOverrides)
  ) {
    state.modelOverrides = agentfile.modelOverrides;
    changed = true;
  }
  return changed;
}

/** Copy `aiderReadSkills` into state. Set-when-present, like `defaultModel`: an
 *  Agentfile without the key keeps the machine's choice; `[]` clears it. */
function mergeAgentfileAiderReadSkills(agentfile: { aiderReadSkills?: string[] }, state: AgentBrewState): boolean {
  if (agentfile.aiderReadSkills === undefined) return false;
  if (JSON.stringify(state.aiderReadSkills ?? []) === JSON.stringify(agentfile.aiderReadSkills)) return false;
  state.aiderReadSkills = agentfile.aiderReadSkills;
  return true;
}

/** An emptied or mistyped list turns skills on: say which, so it is seen. */
function warnSkillsTurnedOn(
  before: Record<string, string> | undefined,
  after: Record<string, string> | undefined,
): void {
  const stillOff = offSkillKeys({ skillsOff: after });
  const on = Object.keys(before ?? {}).filter((name) => !stillOff.has(name.toLowerCase()));
  if (on.length > 0) console.warn(chalk.yellow(`  ! skillsOff: turning on again: ${on.join(", ")}`));
}

/** `skillsOff` is a machine choice: only the authoritative Agentfile sets it,
 *  and that file replaces the whole list, so a deleted line turns a skill on. */
function mergeAgentfileSkillsOff(
  agentfile: Agentfile,
  state: AgentBrewState,
  options: ApplyAgentfileOptions | undefined,
): boolean {
  if (!options?.authoritative || !preparesAgentfileContent(options, "skills")) return false;
  const next = Object.keys(agentfile.skillsOff ?? {}).length ? agentfile.skillsOff : undefined;
  if (JSON.stringify(state.skillsOff) === JSON.stringify(next)) return false;
  if (!options.dryRun) warnSkillsTurnedOn(state.skillsOff, next);
  state.skillsOff = next;
  return true;
}

/** Merge optional memory runtime toggle and discovered pack paths into state. */
function mergeAgentfileMemory(
  agentfile: { memory?: { enabled?: boolean }; memoryPacks?: string[] },
  state: AgentBrewState,
  baseDir: string,
  registerMcp: boolean,
): boolean {
  let changed = false;
  if (registerMcp && agentfile.memory?.enabled === true) {
    const wasEnabled = state.memory?.enabled === true;
    state.memory = { ...state.memory, enabled: true };
    const registrationChanged = ensureMemoryMcpServer(state);
    if (!wasEnabled || registrationChanged) changed = true;
  }
  if (agentfile.memoryPacks?.length) {
    const paths = resolveMemoryPackPaths(baseDir, agentfile.memoryPacks);
    if (paths.length) {
      const before = new Set(state.memory?.packPaths ?? []);
      mergeMemoryPackPaths(state, paths);
      const ownersChanged = recordMemoryPackOwners(state, paths, baseDir, before);
      const after = new Set(state.memory?.packPaths ?? []);
      if (ownersChanged || before.size !== after.size || paths.some((path) => !before.has(path))) {
        changed = true;
      }
    }
  }
  return changed;
}

/** Record the hooks the Agentfile at `file` declares, next to the hooks of others. Returns true if state changed. */
function mergeAgentfileHooks(
  agentfile: { hooks?: AgentfileHookEntry[] },
  state: AgentBrewState,
  file: string,
  release: boolean,
): boolean {
  const existing = state.hooks ?? [];
  const desired = (agentfile.hooks ?? []).map(toManagedHook);
  const next = mergeDeclaredHooks(existing, desired, file, release);
  if (JSON.stringify(next) === JSON.stringify(existing)) return false;
  state.hooks = next;
  return true;
}

/** The file that owns the applied declarations. */
function appliedOwnerFile(directoryOrPath: string, options: ApplyAgentfileOptions | undefined): string {
  const isFile = directoryOrPath.endsWith(".yaml") || directoryOrPath.endsWith(".yml");
  if (!isFile) return standardAgentfilePath(directoryOrPath);
  // A workspace `--only` run reads a temporary copy: name it as the full sync names the merged file.
  const base = options?.agentfileBaseDir;
  return agentfileOwner(base ? join(base, basename(directoryOrPath)) : directoryOrPath);
}

function releaseDeletedMcpOwners(state: AgentBrewState, directory: string, options?: ApplyAgentfileOptions): boolean {
  if (!state.mcpServers?.length || !preparesAgentfileContent(options, "mcp")) return false;
  return reconcileMcpServers(state, directory).changed;
}

/** Exclusions apply to every sync module, even when hooks are outside the selection. */
function releaseDeletedOwners(directory: string, options: ApplyAgentfileOptions | undefined): void {
  if (options?.pruneOwnedDirs === false || (options?.dryRun && !options.stateOverride)) return;
  const state = options?.stateOverride ?? loadState();
  if (!state) return;
  const deleted = (owner: string) => isDeletedAgentfile(owner, directory);
  let changed = releaseDeletedMcpOwners(state, directory, options);
  for (const agent of state.agents ?? []) {
    const owners = agent.excludedByAgentfiles ?? [];
    const remaining = owners.filter((owner) => isLiveOwner(owner, directory));
    if (remaining.length === owners.length) continue;
    setExclusionOwners(agent, remaining);
    changed = true;
  }
  if (
    preparesAgentfileContent(options ?? {}, "hooks") &&
    state.hooks?.some((hook) => agentfileOwners(hook)?.some(deleted))
  ) {
    state.hooks = releaseDeletedAgentfiles(state.hooks, directory);
    changed = true;
  }
  if (changed && !options?.dryRun) saveState(state);
}

/** Log the summary of Agentfile application to console. */
function reportAgentfileResult(result: ApplyAgentfileResult, dryRun: boolean): void {
  const parts: string[] = [];
  if (result.serversAdded.length > 0) {
    parts.push(`${result.serversAdded.length} MCP server(s) added: ${result.serversAdded.join(", ")}`);
  }
  if (result.serversUpdated.length > 0) {
    parts.push(`${result.serversUpdated.length} MCP server(s) updated: ${result.serversUpdated.join(", ")}`);
  }
  if (result.serversRemoved.length > 0) {
    parts.push(`${result.serversRemoved.length} server(s) removed: ${result.serversRemoved.join(", ")}`);
  }
  if (result.sourcesAdded.length > 0) {
    parts.push(`${result.sourcesAdded.length} source(s): ${result.sourcesAdded.join(", ")}`);
  }
  if (result.commandDirsAdded.length > 0) {
    parts.push(`${result.commandDirsAdded.length} command dir(s)`);
  }
  if (result.agentDirsAdded.length > 0) {
    parts.push(`${result.agentDirsAdded.length} agent dir(s)`);
  }
  if (result.rulesUpdated) {
    parts.push("rules updated");
  }
  if (result.hooksUpdated) {
    parts.push("hooks updated");
  }
  if (result.excludedAgents.length > 0) {
    parts.push(`${result.excludedAgents.length} agent(s) excluded: ${result.excludedAgents.join(", ")}`);
  }
  if (result.defaultModelUpdated) {
    parts.push("default model updated");
  }
  if (parts.length === 0) return;
  if (dryRun) {
    console.log(chalk.dim(`  ~ Agentfile preview — ${parts.join(", ")}`));
  } else {
    console.log(`  ${ICON_SUCCESS} Agentfile applied — ${parts.join(", ")}`);
  }
}

function saveAndReportAgentfileResult(
  result: ApplyAgentfileResult,
  state: AgentBrewState,
  stateChanged: boolean,
  quiet: boolean,
  dryRun: boolean,
): void {
  if (!stateChanged) return;
  if (dryRun) {
    if (!quiet) reportAgentfileResult(result, true);
    return;
  }

  saveState(state);
  if (!quiet) reportAgentfileResult(result, false);
}

/** Load and validate Agentfile + state. Returns undefined if not ready. */
function loadAgentfileAndState(
  directoryOrPath: string,
  options?: ApplyAgentfileOptions,
): { agentfile: Agentfile; state: AgentBrewState; baseDir: string } | undefined {
  const quiet = options?.quiet ?? false;
  warnIfLegacyAgentbrewYamlPresent(options?.agentfileBaseDir ?? directoryOrPath, quiet);
  const isFile = directoryOrPath.endsWith(".yaml") || directoryOrPath.endsWith(".yml");
  const agentfile = isFile ? loadAgentfileFromPath(directoryOrPath) : loadAgentfile(directoryOrPath);
  if (!agentfile) return undefined;

  const baseDir = options?.agentfileBaseDir ?? (isFile ? dirname(directoryOrPath) : directoryOrPath);
  const state = options?.stateOverride ?? loadState();
  if (!state) {
    if (!quiet) {
      console.error(chalk.yellow("  ⚠ Agentfile found but agentbrew is not initialized."));
      console.log(chalk.dim("    Run `agentbrew init` first, then `agentbrew sync`.\n"));
    }
    return undefined;
  }

  return { agentfile, state, baseDir };
}

/** Print a one-time hint when a legacy `.agentbrew.yaml` is detected next to
 *  the Agentfile-bearing directory. The legacy format was removed when
 *  `delete-legacy-project-format` shipped — agentbrew no longer parses it,
 *  but users with old files in their repos deserve a pointer to the rename. */
function warnIfLegacyAgentbrewYamlPresent(directoryOrPath: string, quiet: boolean): void {
  if (quiet) return;
  const isFile = directoryOrPath.endsWith(".yaml") || directoryOrPath.endsWith(".yml");
  const dir = isFile ? dirname(directoryOrPath) : directoryOrPath;
  const legacyPath = join(dir, ".agentbrew.yaml");
  if (existsSync(legacyPath)) {
    console.warn(
      chalk.yellow(
        `  ⚠ Found legacy ${chalk.bold(".agentbrew.yaml")} — rename to Agentfile.yaml or merge it into your existing Agentfile.`,
      ),
    );
    console.warn(chalk.dim("    Legacy format is no longer parsed (see CHANGELOG.md)."));
  }
}

/** Prune skills the authoritative Agentfile dropped. Returns true when state changed. */
function selectedSyncModule(options: ApplyAgentfileOptions | undefined, name: string): boolean {
  return options?.syncModules?.includes(name) ?? true;
}

function preparesAgentfileContent(options: ApplyAgentfileOptions | undefined, name: string): boolean {
  return options?.scopeAgentfileContent ? selectedSyncModule(options, name) : true;
}

function prepareSelectedAgentfileState(
  agentfile: Agentfile,
  state: AgentBrewState,
  options: ApplyAgentfileOptions | undefined,
  ownerFile: string,
) {
  const quiet = options?.quiet ?? false;
  const release = options?.pruneOwnedDirs !== false;
  const main = options?.authoritative ? undefined : linkedWorktreeToSkip(dirname(ownerFile), () => state);
  const mcpSelected = preparesAgentfileContent(options, "mcp") && !main;
  if (main && !quiet) console.log(chalk.yellow(`  ${linkedWorktreeWarning(main)}`));
  if (mcpSelected && !quiet) {
    for (const warning of validateAgentfileMcp(agentfile)) {
      console.warn(chalk.yellow(`  ⚠ ${warning.message}`));
    }
  }
  const mcp = mcpSelected
    ? mergeAgentfileMcp(agentfile, state, ownerFile, options)
    : { added: [], updated: [], removed: [], changed: false, declined: [] };
  if (!quiet) printDeclinedMcp(mcp.declined);
  return {
    mcp,
    hooksUpdated:
      preparesAgentfileContent(options, "hooks") && mergeAgentfileHooks(agentfile, state, ownerFile, release),
    defaultModelUpdated: preparesAgentfileContent(options, "models") && mergeAgentfileDefaultModel(agentfile, state),
  };
}

function prepareSelectedAgentfileDirectories(
  agentfile: Agentfile,
  state: AgentBrewState,
  baseDir: string,
  prune: boolean,
  options: ApplyAgentfileOptions | undefined,
) {
  const skillsSelected = preparesAgentfileContent(options, "skills");
  return {
    skillDirsChanged: skillsSelected && mergeStateSkillDirectories(agentfile.skillDirectories, state, baseDir, prune),
    commandDirs: preparesAgentfileContent(options, "commands")
      ? mergeAgentfileCommandDirs(agentfile, state, baseDir, prune)
      : { added: [], changed: false },
    agentDirs: preparesAgentfileContent(options, "agents")
      ? mergeAgentfileAgentDirs(agentfile, state, baseDir, prune)
      : { added: [], changed: false },
    skillsToInstall: skillsSelected
      ? collectAgentfileSkills(agentfile, Boolean(options?.quiet || options?.checksSkillsAfterSync))
      : [],
    requestedSkills: skillsSelected ? (agentfile.skills ?? []) : [],
  };
}

function pruneAgentfileSkills(
  agentfile: Agentfile,
  state: AgentBrewState,
  dryRun: boolean,
  quiet: boolean,
  options: ApplyAgentfileOptions | undefined,
): boolean {
  if (!options?.authoritative || options.pruneOwnedDirs === false || !selectedSyncModule(options, "skills"))
    return false;
  const before = JSON.stringify(state.agentfileSkills ?? null);
  const pruned = pruneDroppedAgentfileSkills(agentfile, state, {
    removeStaging: (name) => removeInstalledSkillStaging(name, dryRun),
  });
  if (pruned.length > 0 && !quiet) {
    console.log(chalk.dim(`  Pruned skills the Agentfile no longer lists: ${pruned.join(", ")}`));
  }
  return JSON.stringify(state.agentfileSkills ?? null) !== before;
}

export function applyAgentfile(
  directoryOrPath: string,
  options?: ApplyAgentfileOptions,
): ApplyAgentfileResult | undefined {
  const quiet = options?.quiet ?? false;
  const authoritative = options?.authoritative ?? false;
  const pruneOwnedDirs = options?.pruneOwnedDirs ?? authoritative;
  const includeSkillInstallReport = options?.includeSkillInstallReport ?? true;
  const dryRun = options?.dryRun ?? false;
  const rulesSelected = selectedSyncModule(options, "rules");

  const loaded = loadAgentfileAndState(directoryOrPath, options);
  if (!loaded) {
    releaseDeletedOwners(directoryOrPath, options);
    return undefined;
  }

  const { agentfile, baseDir } = loaded;
  const state = options?.stateOverride ?? (dryRun ? cloneStateForDryRun(loaded.state) : loaded.state);

  const owner = appliedOwnerFile(directoryOrPath, options);
  const { mcp, hooksUpdated, defaultModelUpdated } = prepareSelectedAgentfileState(agentfile, state, options, owner);
  const sourcesAdded = preparesAgentfileContent(options, "skills")
    ? mergeAgentfileSources(agentfile, state, authoritative && pruneOwnedDirs, baseDir)
    : [];
  const { skillDirsChanged, commandDirs, agentDirs, skillsToInstall, requestedSkills } =
    prepareSelectedAgentfileDirectories(agentfile, state, baseDir, pruneOwnedDirs, options);
  const previousRuleOwners = JSON.stringify([
    state.agentfileRuleOwners,
    state.agentfileRuleHashes,
    state.agentfileRuleSources,
  ]);
  const rulesUpdated = rulesSelected && mergeAgentfileRules(agentfile, baseDir, dryRun, state, directoryOrPath);
  const ruleOwnersChanged =
    previousRuleOwners !==
    JSON.stringify([state.agentfileRuleOwners, state.agentfileRuleHashes, state.agentfileRuleSources]);
  const { excludedAgents, changed: exclusionsChanged } = mergeAgentfileExcludeAgents(agentfile, state, owner);
  const workStepsChanged = !options?.scopeAgentfileContent && dropLegacyWorkSteps(state);
  const aiderReadSkillsUpdated =
    preparesAgentfileContent(options, "instructions") && mergeAgentfileAiderReadSkills(agentfile, state);
  const memoryUpdated = mergeAgentfileMemory(agentfile, state, baseDir, preparesAgentfileContent(options, "mcp"));
  const agentfileSkillsChanged = pruneAgentfileSkills(agentfile, state, dryRun, quiet, options);
  const skillsOffChanged = mergeAgentfileSkillsOff(agentfile, state, options);

  const result: ApplyAgentfileResult = {
    serversAdded: mcp.added,
    serversUpdated: mcp.updated,
    serversRemoved: mcp.removed,
    sourcesAdded,
    commandDirsAdded: commandDirs.added,
    agentDirsAdded: agentDirs.added,
    skillsToInstall,
    requestedSkills,
    rulesUpdated,
    hooksUpdated,
    recommendedRequested: agentfile.recommended ?? false,
    excludedAgents,
    defaultModelUpdated,
  };

  const stateChanged =
    mcp.changed ||
    workStepsChanged ||
    sourcesAdded.length > 0 ||
    commandDirs.changed ||
    skillDirsChanged ||
    agentDirs.changed ||
    rulesUpdated ||
    ruleOwnersChanged ||
    hooksUpdated ||
    exclusionsChanged ||
    defaultModelUpdated ||
    aiderReadSkillsUpdated ||
    memoryUpdated ||
    agentfileSkillsChanged ||
    skillsOffChanged;

  saveAndReportAgentfileResult(result, state, stateChanged, quiet, dryRun);

  reportAgentfileInstallRequests(
    skillsToInstall,
    result.recommendedRequested,
    quiet,
    includeSkillInstallReport,
    dryRun,
  );

  return result;
}

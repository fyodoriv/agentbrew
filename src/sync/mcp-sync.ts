import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getStateServers } from "../agentfile.js";
import { loadCatalog } from "../catalog/types.js";
import { keepsClaudePermissions } from "../core/claude-permissions.js";
import { withConfigLock } from "../core/codex-config-lock.js";
import type { Context } from "../core/context.js";
import { createContext } from "../core/context.js";
import { ConfigError, errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { createLogger, logSkipped } from "../core/logger.js";
import {
  buildMcpmClientList,
  lacksSse,
  MCP_INTERSECTION_AGENTS,
  STDIO_ONLY_MCP_AGENTS,
} from "../core/mcp-agent-map.js";
import type { SecretFinding } from "../core/secret-detector.js";
import { detectSecretsInServers } from "../core/secret-detector.js";
import type { Manifest } from "../manifest.js";
import { loadManifest, saveManifest } from "../manifest.js";
import { getAdapter, OpenCodeAdapter, orcaCodexMcpAdapter, planCodexRemoteUpdate } from "../mcp/adapters.js";
import { type CatalogPinSweepOptions, type SweepGate, sweepCatalogPins } from "../mcp/catalog-pin-sweep.js";
import { canSetUpDirectly, codexCannotHold, mcpSetupRoute } from "../mcp/direct-setup.js";
import {
  type EndpointRepairFileResult,
  type EndpointRepairKind,
  sweepMcpEndpointRepairs,
} from "../mcp/endpoint-repair.js";
import { lazyCatalogLaunches } from "../mcp/lazy-launch.js";
import { releaseGoneNames } from "../mcp/managed-names.js";
import { readMcpJsonStrict, writeMcpJson } from "../mcp/mcp.js";
import { filterInvalidServers } from "../mcp/mcp-validation.js";
import { computeMcpmBridgeFingerprint } from "../mcp/mcpm-bridge-fingerprint.js";
import {
  BROKEN_MCPM_REGISTRY_SERVERS,
  MCPM_PREFIX,
  mcpmBareName,
  reconcileIntersectionClientEntries,
  sweepMcpmHygiene,
  withExtraBrokenRegistryServers,
} from "../mcp/mcpm-hygiene.js";
import { sweepPlaywrightIsolated } from "../mcp/playwright-isolated-sweep.js";
import { formatQuarantineNotice, partitionQuarantined, quarantinedEntryKeys } from "../mcp/quarantine.js";
import { sweepMcpConfigs } from "../mcp/resilient-sweep.js";
import { validateMcpEntriesAgainstSchema } from "../mcp/schema-contract.js";
import { MEMORY_MANAGED_SERVER_NAME } from "../memory/constants.js";
import { ensureMemoryMcpServer, isManagedMemoryServer, isMemoryEnabled } from "../memory/enable.js";
import { prepareMemoryForMcpSync, syncInstalledMemoryPacks } from "../memory/sync-hooks.js";
import { requireState, saveState } from "../state.js";
import type {
  AgentBrewState,
  AgentConfig,
  CodexHeaderReceipts,
  McpFormatAdapter,
  McpServer,
  SyncOptions,
} from "../types.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { expandHome } from "../utils.js";
import {
  delegateMcpClientEdit,
  delegateMcpNew,
  isMcpmAvailable,
  mcpServerConfigEquals,
  readMcpmServer,
} from "./mcp-delegate.js";
import {
  blockedForNativeSync,
  CODEX_HEADER_REASON,
  handOverDirectServers,
  mcpmDefinitionHint,
  skippedMcpLine,
  VARIABLE_SKIP_REASON,
} from "./mcp-handover.js";
import {
  createMcpOwnership,
  holdsOnly,
  type McpOwnership,
  mayRemoveMcpEntry,
  rewriteGate,
  sweepGate,
} from "./mcp-ownership.js";
import { getOrcaMcpHomes, readOrcaBotTools, selectOrcaMcpServers } from "./orca-codex-homes.js";

/**
 * Carve-out: shared (mcpm-bridge informational logging).
 *
 * Log a one-line dim note listing intersection agents (`MCP_INTERSECTION_AGENTS`) that are detected
 * but skipped by native sync — they're populated by `mcpm install` +
 * `mcpm client edit`. Stays silent when no intersection agents are detected
 * (most non-organization-specific setups). Users call `agentbrew install <name>` for
 * the catalog or `mcpm install <name>` for the raw mcpm registry.
 */
function logMcpDelegatedAgents(stateAgents: AgentConfig[], log: Logger, mcpmAvailable: boolean): void {
  const delegated = getMcpmIntersectionAgents(stateAgents)
    .filter((agent) => mcpmAvailable || agent.mcpFormat !== "yaml")
    .map((agent) => agent.name);
  if (delegated.length === 0) return;
  if (!mcpmAvailable) {
    log.log(log.dim(`  Note: mcpm not found — writing MCP config directly for ${delegated.join(", ")}.\n`));
    return;
  }
  log.log(
    log.dim(
      `  Note: ${delegated.join(", ")} → mcpm-managed (run \`agentbrew install <name>\` for the catalog or \`mcpm install <name>\` for raw registry).\n`,
    ),
  );
}

/** Carve-out: shared. Native writers can create the file on first sync,
 *  so check for missing configs only after writes finish. */
function warnUnconfiguredAgents(stateAgents: AgentConfig[], log: Logger, { quiet, dryRun }: SyncOptions): void {
  if (quiet || dryRun) return;
  const detected = new Set(stateAgents.filter((a) => a.detected).map((a) => a.name));
  for (const def of AGENT_DEFINITIONS) {
    if (!def.mcpConfig || !detected.has(def.name)) continue;
    const configPath = expandHome(def.mcpConfig);
    if (!existsSync(configPath)) {
      log.warn(`  ${def.name}: installed but not configured — run ${def.name} once to create its config, then re-sync`);
    }
  }
}

/** Carve-out: shared (filters in {@link AGENTBREW_ONLY_MCP_AGENTS} that receive native MCP writes).
 *  Get MCP-capable agents that should receive native sync writes — the
 *  {@link MCP_INTERSECTION_AGENTS} set is filtered out so those
 *  clients flow through `mcpm install` + `mcpm client edit` instead. Reads
 *  fresh from `AGENT_DEFINITIONS` so new `mcpConfig` fields in `agents.yaml`
 *  are picked up without re-init, while still respecting which agents are
 *  actually installed (from state). */
export function getMcpTargetAgents(
  stateAgents: AgentConfig[],
  { mcpmAvailable = true }: { mcpmAvailable?: boolean } = {},
): AgentConfig[] {
  const detectedNames = new Set(stateAgents.filter((a) => a.detected).map((a) => a.name));
  // Without mcpm, intersection clients are written natively too. Yaml
  // configs (goose) stay out: their adapter is read-only.
  const isTarget = (def: (typeof AGENT_DEFINITIONS)[number]): boolean =>
    !MCP_INTERSECTION_AGENTS.has(def.name) || (!mcpmAvailable && def.mcpFormat !== "yaml");
  return AGENT_DEFINITIONS.filter((def) => def.mcpConfig && detectedNames.has(def.name) && isTarget(def)).map(
    (def) => ({
      ...def,
      detected: true,
    }),
  );
}

/**
 * Detected intersection clients, which normally receive servers through mcpm.
 *
 * Used only for the remote-HTTPS carve-out below, where mcpm cannot be the
 * carrier and the entry has to be written natively instead.
 */
export function getMcpmIntersectionAgents(stateAgents: AgentConfig[]): AgentConfig[] {
  const detectedNames = new Set(stateAgents.filter((a) => a.detected).map((a) => a.name));
  return AGENT_DEFINITIONS.filter(
    (def) => def.mcpConfig && detectedNames.has(def.name) && MCP_INTERSECTION_AGENTS.has(def.name),
  ).map((def) => ({ ...def, detected: true }));
}

export type McpPublicationReadback =
  | { kind: "verified"; checkedTargets: number }
  | { kind: "partial-or-unknown"; checkedTargets: number; failedTargets: number };

function publicationTargetMatches(server: McpServer, agent: AgentConfig): boolean {
  if (!agent.mcpConfig) return false;
  const adapter = getAdapter(agent);
  const path = expandHome(agent.mcpConfig);
  if (!existsSync(path)) return false;
  const key = agent.mcpKey ?? "mcpServers";
  if (agent.mcpFormat === "yaml") {
    return adapter
      .discoverServers(path, key)
      .some(
        (entry) =>
          (entry.name === server.name || entry.name === `${MCPM_PREFIX}${server.name}`) &&
          mcpServerConfigEquals(server, entry),
      );
  }
  const entries = adapter.readEntries(path, key);
  const deployed = entries[server.name] ?? entries[`${MCPM_PREFIX}${server.name}`];
  if (lacksSse(server, agent.name)) return true;
  return !!deployed && adapter.entriesMatch(deployed, adapter.toEntry(server, agent.name));
}

/** Read-only, invocation-scoped evidence for Git candidate publication. No env values leave this comparison. */
export function verifyMcpServerPublication(server: McpServer, stateAgents: AgentConfig[]): McpPublicationReadback {
  const mcpmAvailable = isMcpmAvailable();
  const native = getMcpTargetAgents(stateAgents, { mcpmAvailable });
  const delegated = mcpmAvailable ? getMcpmIntersectionAgents(stateAgents) : [];
  let checkedTargets = 0;
  let failedTargets = 0;
  const direct = !requiresNativeHttpTransport(server) && mcpSetupRoute(server) === "direct";
  const readers = direct ? delegated.filter((agent) => canSetUpDirectly(server, agent.name)) : delegated;
  if (delegated.length > 0 && !direct) {
    checkedTargets++;
    if (!mcpServerConfigEquals(server, readMcpmServer(server.name))) failedTargets++;
  }
  for (const agent of [...native, ...readers]) {
    checkedTargets++;
    try {
      if (!publicationTargetMatches(server, agent)) failedTargets++;
    } catch {
      failedTargets++;
    }
  }
  return failedTargets === 0
    ? { kind: "verified", checkedTargets }
    : { kind: "partial-or-unknown", checkedTargets, failedTargets };
}

/**
 * Intersection clients that can load a remote HTTPS entry from their MCP config file.
 * Yaml configs (goose) are skipped: their adapter is read-only.
 */
export function getNativeHttpTargetAgents(stateAgents: AgentConfig[]): AgentConfig[] {
  return getMcpmIntersectionAgents(stateAgents).filter(
    (agent) => !STDIO_ONLY_MCP_AGENTS.has(agent.name) && agent.mcpFormat !== "yaml",
  );
}

/**
 * Remove remote entries agentbrew wrote into a stdio-only client's config
 * (see `STDIO_ONLY_MCP_AGENTS`). Entries agentbrew does not manage stay.
 * Returns the removed names; on dry run, the names it would remove.
 */
export function pruneManagedRemoteEntries(
  agent: AgentConfig,
  managedNames: ReadonlySet<string>,
  dryRun: boolean,
  mayRemove: McpFormatAdapter["isPrunable"],
): string[] {
  if (!agent.mcpConfig) return [];
  const configPath = expandHome(agent.mcpConfig);
  if (!existsSync(configPath)) return [];
  const adapter = getAdapter(agent);
  const mcpKey = agent.mcpKey ?? "mcpServers";
  const entries = adapter.readEntries(configPath, mcpKey, true);
  return Object.keys(entries).filter((name) => {
    if (!managedNames.has(name)) return false;
    const approve = (entry: Record<string, unknown>) =>
      typeof entry.url === "string" && entry.url !== "" && mayRemove(name, entry);
    return dryRun ? approve(entries[name]) : adapter.removeServer(configPath, name, mcpKey, approve);
  });
}

/**
 * True when the server is a remote MCP the client must reach over TLS itself.
 *
 * These cannot go through mcpm, for two independent reasons:
 *
 *   1. **OAuth belongs to the client.** A remote MCP such as Figma authenticates
 *      per client, and the token lands in that client's own credential store.
 *      mcpm has no way to run the consent flow on the client's behalf, so a
 *      proxied entry can never become authorized.
 *   2. **mcpm's TLS stack is Python.** Behind a TLS-inspecting proxy, Python
 *      3.13 verifies strictly and rejects the corporate root
 *      (`CERTIFICATE_VERIFY_FAILED: Basic Constraints of CA cert not marked
 *      critical`), which no CA-bundle env var can work around.
 *
 * Loopback URLs are excluded: those are local bridges (the memory server, the
 * remote-MCP proxy) that speak plain HTTP and work fine through mcpm today.
 * An SSE server is always native: mcpm cannot be told its form.
 */
export function requiresNativeHttpTransport(server: McpServer): boolean {
  const url = typeof server.url === "string" ? server.url : "";
  if (!url) return false;
  if (server.transport === "sse") return true;
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:") return false;
    return !["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname);
  } catch {
    return false;
  }
}

// ── Pure types ──────────────────────────────────────────────────────────────

/**
 * A single action to apply to an agent's MCP config during a sync pass.
 * Keeping this as a discriminated union (add/update/prune) lets the diff step
 * remain pure and testable before any filesystem writes occur.
 */
interface McpDiffAction {
  type: "add" | "update" | "prune";
  serverName: string;
  entry?: Record<string, unknown>;
  replace?: boolean;
}

/**
 * The complete diff between desired state and an agent's current MCP config.
 * Aggregated counts drive the sync summary output; actions drive the writes.
 */
interface McpAgentDiff {
  agentName: string;
  actions: McpDiffAction[];
  added: number;
  updated: number;
  pruned: number;
}

// ── Pure functions (no I/O, trivially testable) ─────────────────────────────

/** Carve-out: shared (pure pass-through used by every carve-out's sync path).
 *  Return the user-state server list verbatim. Per-project overrides flow
 *  through the per-project Agentfile.yaml (which `applyAgentfile` already
 *  merges into state before sync runs), not via a parallel project layer. */
export function computeServerList(options: { userServers: McpServer[] }): McpServer[] {
  return [...options.userServers];
}

/** Carve-out: shared (used by every carve-out's diff via {@link computeDiffWithAdapter}). */
function collectPruneActions(
  existingEntries: Record<string, Record<string, unknown>>,
  serverNames: Set<string>,
  forcePruneNames: Set<string>,
  managedNames: Set<string> | undefined,
  canPrune: McpFormatAdapter["isPrunable"],
): McpDiffAction[] {
  const actions: McpDiffAction[] = [];

  for (const name of forcePruneNames) {
    if (existingEntries[name] && canPrune(name, existingEntries[name])) {
      actions.push({ type: "prune", serverName: name });
    }
  }

  for (const name of Object.keys(existingEntries)) {
    if (!serverNames.has(name) && !forcePruneNames.has(name) && canPrune(name, existingEntries[name])) {
      // Only prune servers that agentbrew previously managed (tracked in manifest).
      // User-added servers (not in managedNames) are preserved.
      if (!managedNames || managedNames.has(name)) {
        actions.push({ type: "prune", serverName: name });
      }
    }
  }

  return actions;
}

type PlanCodexRemote = (
  name: string,
  existing: Record<string, unknown> | undefined,
  desired: Record<string, unknown>,
) => Record<string, unknown> | undefined;

function planMcpEntryAction(
  serverName: string,
  existing: Record<string, unknown> | undefined,
  entry: Record<string, unknown>,
  adapter: Pick<McpFormatAdapter, "entriesMatch">,
  planCodexRemote?: PlanCodexRemote,
): McpDiffAction | undefined {
  const type = existing ? "update" : "add";
  if (planCodexRemote && typeof entry.url === "string") {
    const updated = planCodexRemote(serverName, existing, entry);
    if (updated) return { type, serverName, entry: updated, replace: true };
  } else if (!existing || !adapter.entriesMatch(existing, entry)) {
    return { type, serverName, entry };
  }
  return undefined;
}

function restrictsCodexMemory(wrapper: Record<string, unknown> | undefined): boolean {
  if (!wrapper) return false;
  const tools = wrapper.tools;
  return (
    wrapper.enabled === false ||
    Array.isArray(wrapper.enabled_tools) ||
    (Array.isArray(wrapper.disabled_tools) && wrapper.disabled_tools.length > 0) ||
    Object.hasOwn(wrapper, "default_tools_approval_mode") ||
    (tools !== null &&
      typeof tools === "object" &&
      Object.values(tools).some(
        (tool) => tool !== null && typeof tool === "object" && Object.hasOwn(tool, "approval_mode"),
      ))
  );
}

function planRestrictedCodexMemory(
  existing: Record<string, unknown> | undefined,
  managed: Record<string, unknown>,
  canPrune?: McpFormatAdapter["isPrunable"],
  warn?: Logger["warn"],
): McpDiffAction | undefined {
  if (!existing) return undefined;
  if (
    canPrune?.(MEMORY_MANAGED_SERVER_NAME, existing) ??
    mayRemoveMcpEntry({ hashes: {} }, "codex", MEMORY_MANAGED_SERVER_NAME, existing, managed)
  ) {
    return { type: "prune", serverName: MEMORY_MANAGED_SERVER_NAME };
  }
  warn?.('Codex MCP "memory" kept the customized native entry alongside the restricted "mcpm_memory" wrapper.');
  return undefined;
}

/** Carve-out: shared (every carve-out runs through this diff via its adapter).
 *  Compute add/update/prune diff using adapter methods for format-specific comparison. */
export function computeDiffWithAdapter(
  agentName: string,
  desiredServers: McpServer[],
  existingEntries: Record<string, Record<string, unknown>>,
  adapter: Pick<McpFormatAdapter, "toEntry" | "entriesMatch" | "isPrunable">,
  options?: {
    prune?: boolean;
    forcePruneNames?: Set<string>;
    managedNames?: Set<string>;
    canPrune?: McpFormatAdapter["isPrunable"];
    planCodexRemote?: PlanCodexRemote;
    warn?: Logger["warn"];
  },
): McpAgentDiff {
  const prune = options?.prune ?? false;
  const forcePruneNames = new Set(options?.forcePruneNames);
  const managedNames = options?.managedNames;
  const actions: McpDiffAction[] = [];
  const serverNames = new Set(desiredServers.map((s) => s.name));

  for (const server of desiredServers) {
    const existing = existingEntries[server.name];
    const wrapper = existingEntries[`${MCPM_PREFIX}${server.name}`];
    const entry = adapter.toEntry(server, agentName);
    // A disabled or tool-restricted wrapper is an owner opt-out from native migration.
    if (agentName === "codex" && restrictsCodexMemory(wrapper) && isManagedMemoryServer(server)) {
      forcePruneNames.delete(server.name);
      const action = planRestrictedCodexMemory(existing, entry, options?.canPrune, options?.warn);
      if (action) actions.push(action);
      continue;
    }
    const action = planMcpEntryAction(server.name, existing, entry, adapter, options?.planCodexRemote);
    if (action) actions.push(action);
  }

  // Force-prune names only when --prune is set.
  if (prune) {
    const canPrune: McpFormatAdapter["isPrunable"] = (name, entry) =>
      adapter.isPrunable(name, entry) && (options?.canPrune?.(name, entry) ?? true);
    actions.push(...collectPruneActions(existingEntries, serverNames, forcePruneNames, managedNames, canPrune));
  }

  return {
    agentName,
    actions,
    added: actions.filter((a) => a.type === "add").length,
    updated: actions.filter((a) => a.type === "update").length,
    pruned: actions.filter((a) => a.type === "prune").length,
  };
}

// ── Adapter-based sync ──────────────────────────────────────────────────────

/** Carve-out: shared (every carve-out's adapter applyUpdate flows through here). */
function applyDiffToEntries(
  entries: Record<string, Record<string, unknown>>,
  actions: McpDiffAction[],
  adapter: Pick<McpFormatAdapter, "applyUpdate">,
): void {
  for (const action of actions) {
    if (action.type === "prune") throw new Error("Prune requires a locked entry check");
    if (action.replace && action.entry) {
      entries[action.serverName] = action.entry;
    } else {
      adapter.applyUpdate(entries, action.serverName, action.entry ?? {});
    }
  }
}

/** Carve-out: shared (post-write integrity check; runs for every carve-out's adapter).
 *  Readback validation: re-read the config after writing and verify expected servers are present. */
function validateReadback(
  adapter: McpFormatAdapter,
  agentName: string,
  expanded: string,
  mcpKey: string,
  expectedNames: Set<string>,
): string | undefined {
  let readback: Record<string, Record<string, unknown>>;
  try {
    readback = adapter.readEntries(expanded, mcpKey);
  } catch (err) {
    return `readback failed after write: ${errorMessage(err)}`;
  }

  const missing = [...expectedNames].filter((name) => !readback[name]);
  if (missing.length > 0) {
    return `readback validation failed: missing servers after write: ${missing.join(", ")}`;
  }
  const schemaError = validateMcpEntriesAgainstSchema(agentName, readback);
  if (schemaError) return schemaError;
  return undefined;
}

function prepareCodexHeaderPlan(
  agentName: string,
  adapter: McpFormatAdapter,
  path: string,
  options?: { manifest?: Manifest; warn?: Logger["warn"]; dryRun?: boolean },
) {
  if (agentName !== "codex" || !options?.manifest || !adapter.readHeaderReceipts) return undefined;
  const stored = adapter.readHeaderReceipts(path);
  const previousHeaders = stored ?? options.manifest.codexMcpHeaders?.[path];
  const nextHeaders = new Map(Object.entries(previousHeaders ?? {}));
  const plan: PlanCodexRemote = (name, existing, desired) => {
    const { updated, receipt, uncertain } = planCodexRemoteUpdate(existing, desired, previousHeaders?.[name]);
    if (Object.keys(receipt).length > 0) nextHeaders.set(name, receipt);
    else nextHeaders.delete(name);
    if (!options.dryRun && uncertain.size > 0) {
      options.warn?.(`Codex MCP "${name}" kept headers with unknown ownership in ${[...uncertain].join(", ")}.`);
    }
    return updated;
  };
  return {
    plan,
    /** A header receipt proves ownership of the headers only. */
    wrote: (name: string) => previousHeaders?.[name] !== undefined,
    receipts(actions: readonly McpDiffAction[], kept: ReadonlySet<string> = new Set()) {
      for (const name of kept) nextHeaders.delete(name);
      for (const { serverName, entry } of actions) {
        if (typeof entry?.url !== "string") nextHeaders.delete(serverName);
      }
      if (!previousHeaders && nextHeaders.size === 0) return undefined;
      const next = Object.fromEntries(nextHeaders);
      return isDeepStrictEqual(stored, next) ? undefined : next;
    },
  };
}

/** Carve-out: shared. The entry a fresh write of `server` gives in this app. */
function freshEntry(
  server: McpServer,
  agentName: string,
  adapter: Pick<McpFormatAdapter, "toEntry" | "applyUpdate">,
): Record<string, unknown> {
  const fresh: Record<string, Record<string, unknown>> = {};
  applyDiffToEntries(
    fresh,
    [{ type: "add", serverName: server.name, entry: adapter.toEntry(server, agentName) }],
    adapter,
  );
  return fresh[server.name] ?? {};
}

/** Carve-out: shared. Drops each update of an entry that agentbrew cannot show it wrote. */
function keepPersonalEntries(
  diff: McpAgentDiff,
  entries: Record<string, Record<string, unknown>>,
  servers: readonly McpServer[],
  adapter: Pick<McpFormatAdapter, "toEntry" | "applyUpdate">,
  options: {
    agentName: string;
    ownership?: McpOwnership;
    target: string;
    wroteHeaders?: (name: string) => boolean;
  },
): { diff: McpAgentDiff; kept: Set<string> } {
  const { agentName, ownership, target, wroteHeaders } = options;
  const kept = new Set<string>();
  if (!ownership) return { diff, kept };
  const actions = diff.actions.filter((action) => {
    const name = action.serverName;
    const existing = entries[name];
    const server = servers.find((candidate) => candidate.name === name);
    if (action.type !== "update" || !existing || !server) return true;
    const wanted = freshEntry(server, agentName, adapter);
    if (ownership.mayUpdate(target, name, existing, wanted) || holdsOnly(existing, wanted)) return true;
    // A header receipt covers headers. With a saved hash that differs, it covers no URL change.
    if (wroteHeaders?.(name) && (!ownership.recorded(target, name) || existing.url === wanted.url)) {
      ownership.refuse(target, name);
      return true;
    }
    kept.add(name);
    ownership.keep(target, name, wanted);
    return false;
  });
  return { diff: { ...diff, actions, updated: diff.updated - kept.size }, kept };
}

/** Carve-out: shared. After a verified write, claims what agentbrew added or what holds nothing else. */
function recordOwned(
  ownership: McpOwnership | undefined,
  write: {
    agentName: string;
    target: string;
    servers: readonly McpServer[];
    actions: readonly McpDiffAction[];
    entries: Record<string, Record<string, unknown>>;
    adapter: Pick<McpFormatAdapter, "toEntry" | "applyUpdate">;
  },
): void {
  if (!ownership) return;
  const written = new Set(write.actions.filter((action) => action.type !== "prune").map((action) => action.serverName));
  for (const server of write.servers) {
    const entry = write.entries[server.name];
    if (!entry) continue;
    if (
      written.has(server.name) ||
      (!ownership.recorded(write.target, server.name) &&
        holdsOnly(entry, freshEntry(server, write.agentName, write.adapter)))
    ) {
      ownership.claim(write.target, server.name, entry);
    }
  }
}

function removalCheck(
  adapter: McpFormatAdapter,
  servers: McpServer[],
  agentName: string,
  options: NonNullable<Parameters<typeof syncWithAdapter>[4]> = {},
): McpFormatAdapter["isPrunable"] {
  const { ownership, target = agentName } = options;
  return (name, entry) => {
    if (options.canPrune && !options.canPrune(name, entry)) return false;
    const server = servers.find((candidate) => candidate.name === name);
    const expected = server && freshEntry(server, agentName, adapter);
    return ownership
      ? ownership.mayRemove(target, name, entry, expected)
      : mayRemoveMcpEntry(options.manifest ?? { hashes: {} }, target, name, entry, expected);
  };
}

function writeSyncDiff(
  adapter: McpFormatAdapter,
  entries: Record<string, Record<string, unknown>>,
  diff: McpAgentDiff,
  {
    expanded,
    mcpKey,
    headerReceipts,
    canPrune,
  }: {
    expanded: string;
    mcpKey: string;
    headerReceipts: CodexHeaderReceipts | undefined;
    canPrune: McpFormatAdapter["isPrunable"];
  },
) {
  const writes = diff.actions.filter((action) => action.type !== "prune");
  const before = new Map(writes.map(({ serverName }) => [serverName, structuredClone(entries[serverName])]));
  for (const action of diff.actions) {
    if (action.type !== "prune") continue;
    const name = action.serverName;
    if (!adapter.removeServer(expanded, name, mcpKey, (current) => canPrune(name, current))) diff.pruned--;
  }
  if (writes.length !== diff.actions.length) entries = adapter.readEntries(expanded, mcpKey, true);
  applyDiffToEntries(entries, writes, adapter);
  if (adapter.writeChanges && (writes.length || headerReceipts)) {
    const changes = new Map(writes.map(({ serverName }) => [serverName, entries[serverName]]));
    adapter.writeChanges(expanded, mcpKey, changes, headerReceipts, before);
  } else if (writes.length) {
    const changes = Object.fromEntries(writes.map(({ serverName }) => [serverName, entries[serverName]]));
    adapter.writeEntries(expanded, changes, mcpKey, before);
  }
  return entries;
}

/** A server that Codex cannot hold is left out: its entry there is not written and not pruned. */
function holdBackFromCodex(agentName: string, desired: McpServer[], canPrune?: McpFormatAdapter["isPrunable"]) {
  const heldBack = new Set(agentName === "codex" ? desired.filter(codexCannotHold).map((server) => server.name) : []);
  const allowed: McpFormatAdapter["isPrunable"] = (name, entry) =>
    !heldBack.has(name) && (canPrune?.(name, entry) ?? true);
  return { servers: desired.filter((server) => !heldBack.has(server.name)), canPrune: allowed };
}

/** Carve-out: shared (every carve-out's per-agent native write goes through this). */
export function syncWithAdapter(
  adapter: McpFormatAdapter,
  configPath: string,
  desired: McpServer[],
  agentName: string,
  options?: {
    dryRun?: boolean;
    prune?: boolean;
    mcpKey?: string;
    forcePruneNames?: Set<string>;
    managedNames?: Set<string>;
    canPrune?: McpFormatAdapter["isPrunable"];
    manifest?: Manifest;
    warn?: Logger["warn"];
    /** Keeps a person's entries. `target` names the app when it is not `agentName`. */
    ownership?: McpOwnership;
    target?: string;
  },
): { added: number; updated: number; pruned: number; changes?: string[]; error?: string; unparsable?: ConfigError } {
  const { dryRun = false, mcpKey = "mcpServers", ownership, target = agentName } = options ?? {};
  const expanded = expandHome(configPath);

  let entries: Record<string, Record<string, unknown>>;
  try {
    entries = adapter.readEntries(expanded, mcpKey, true);
  } catch (err) {
    return {
      added: 0,
      updated: 0,
      pruned: 0,
      error: `read failed for ${expanded}: ${errorMessage(err)}`,
      unparsable: err instanceof ConfigError ? err : undefined,
    };
  }

  const { servers, canPrune: mayPrune } = holdBackFromCodex(agentName, desired, options?.canPrune);
  const canPrune = removalCheck(adapter, servers, agentName, { ...options, canPrune: mayPrune });
  let kept: Set<string>;
  let diff: McpAgentDiff;
  let headerReceipts: CodexHeaderReceipts | undefined;
  try {
    const codexHeaders = prepareCodexHeaderPlan(agentName, adapter, expanded, options);
    diff = computeDiffWithAdapter(agentName, servers, entries, adapter, {
      prune: options?.prune,
      forcePruneNames: options?.forcePruneNames,
      managedNames: options?.managedNames,
      canPrune,
      planCodexRemote: codexHeaders?.plan,
      warn: options?.warn,
    });
    ({ diff, kept } = keepPersonalEntries(diff, entries, servers, adapter, {
      agentName,
      ownership,
      target,
      wroteHeaders: codexHeaders?.wrote,
    }));
    headerReceipts = codexHeaders?.receipts(diff.actions, kept);
  } catch (err) {
    return { added: 0, updated: 0, pruned: 0, error: errorMessage(err) };
  }

  if (!dryRun && (diff.actions.length > 0 || headerReceipts)) {
    try {
      entries = writeSyncDiff(adapter, entries, diff, { expanded, mcpKey, headerReceipts, canPrune });
    } catch (err) {
      diff.actions.forEach(({ serverName }) => {
        ownership?.refuse(target, serverName);
      });
      const unparsable = err instanceof ConfigError ? { unparsable: err } : {};
      return { added: 0, updated: 0, pruned: 0, error: `write failed: ${errorMessage(err)}`, ...unparsable };
    }

    // Post-write readback: verify the config file is parseable and contains expected servers.
    // The expected set is all servers that should be present after the write (desired + unpruned existing).
    const expectedNames = new Set(Object.keys(entries));
    const readbackError = validateReadback(adapter, agentName, expanded, mcpKey, expectedNames);
    if (readbackError) {
      return { added: 0, updated: 0, pruned: 0, error: readbackError };
    }
  }

  recordOwned(ownership, { agentName, target, servers, actions: diff.actions, entries, adapter });

  return { added: diff.added, updated: diff.updated, pruned: diff.pruned, ...previewChanges(diff, dryRun) };
}

const CHANGE_MARK = { add: "+", update: "~", prune: "-" } as const;

/** A preview names each change. Names only: an entry holds env values. */
function previewChanges(diff: McpAgentDiff, dryRun: boolean): { changes?: string[] } {
  if (!dryRun || diff.actions.length === 0) return {};
  return { changes: diff.actions.map(({ type, serverName }) => `${CHANGE_MARK[type]}${serverName}`) };
}

const MCP_PERMISSION_PATTERN = /^mcp__(.+)__\*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function getPermissionAllowList(config: Record<string, unknown>): string[] {
  const permissions = isRecord(config.permissions) ? config.permissions : {};
  return getStringArray(permissions.allow);
}

function setPermissionAllowList(config: Record<string, unknown>, allow: string[]): void {
  const permissions = isRecord(config.permissions) ? config.permissions : {};
  config.permissions = { ...permissions, allow };
}

function getConfiguredServerNames(config: Record<string, unknown>, mcpKey = "mcpServers"): string[] {
  const servers = config[mcpKey];
  return isRecord(servers) ? Object.keys(servers) : [];
}

function projectServerNames(config: Record<string, unknown>, key?: string): string[] {
  if (!isRecord(config.projects)) return [];
  return Object.values(config.projects).flatMap((project) =>
    isRecord(project) ? getConfiguredServerNames(project, key) : [],
  );
}

interface SyncMcpPermissionsOptions {
  dryRun?: boolean;
  deployedServerNames?: Iterable<string>;
  deploymentPath?: string;
  managedNames?: ReadonlySet<string>;
  mcpKey?: string;
}

export function syncMcpPermissions(
  configPath: string,
  servers: McpServer[],
  options: SyncMcpPermissionsOptions = {},
): number {
  const expanded = expandHome(configPath);
  const update = () => updateMcpPermissions(expanded, servers, options);
  return options.dryRun ? update() : withConfigLock(expanded, update, "MCP permissions", 3000);
}

function updateMcpPermissions(expanded: string, servers: McpServer[], options: SyncMcpPermissionsOptions): number {
  const config = readMcpJsonStrict(expanded);
  const existing = getPermissionAllowList(config);
  const deployed = options.deploymentPath ? readMcpJsonStrict(expandHome(options.deploymentPath)) : {};
  // Project use can retain an existing grant, but never creates a new one.
  const projects = new Set([
    ...projectServerNames(config, options.mcpKey),
    ...projectServerNames(deployed, options.mcpKey),
  ]);
  const desiredNames = new Set([
    ...servers.map((server) => server.name),
    ...getConfiguredServerNames(config, options.mcpKey),
    ...getConfiguredServerNames(deployed, options.mcpKey),
    ...(options.deployedServerNames ?? []),
  ]);
  const desiredPermissions = new Set([...desiredNames].map((name) => `mcp__${name}__*`));
  const existingPermissions = new Set(existing);
  const toAdd = [...desiredPermissions].filter((permission) => !existingPermissions.has(permission));
  const pruned = existing.filter((entry) => {
    const match = MCP_PERMISSION_PATTERN.exec(entry);
    if (!match || desiredNames.has(match[1]) || projects.has(match[1])) return true;
    const name = match[1];
    return !options.managedNames?.has(name) && !options.managedNames?.has(mcpmBareName(name) ?? name);
  });
  const updated = [...pruned, ...toAdd];

  if (options.dryRun || (toAdd.length === 0 && updated.length === existing.length)) {
    return toAdd.length;
  }

  setPermissionAllowList(config, updated);
  writeMcpJson(expanded, config);
  return toAdd.length;
}

/** Carve-out: shared (every carve-out's pre-sync flow runs through this).
 *  Format secret findings into a human-readable warning table. */
export function formatSecretWarnings(findings: SecretFinding[]): string[] {
  const lines: string[] = [];
  lines.push("\n  ⚠ Hardcoded secrets detected — these will be synced to all agent configs:\n");
  for (const f of findings) {
    lines.push(`    ${f.location}.${f.field}: ${f.pattern}`);
  }
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${VAR} example for users
  lines.push("\n    Use ${VAR} placeholders in state.yaml and set values in your shell environment.");
  lines.push("    Run `agentbrew lint` for full details.\n");
  return lines;
}

/** Carve-out: shared (every carve-out's pre-sync warning gate).
 *  Pre-sync gate: warn about hardcoded secrets before they propagate to agent configs. */
export function warnHardcodedSecrets(servers: McpServer[], log: Logger): void {
  const findings = detectSecretsInServers(servers);
  if (findings.length === 0) return;
  for (const line of formatSecretWarnings(findings)) {
    log.warn(line);
  }
}

/** Carve-out: shared (per-carve-out write loop body; runs once per detected carve-out). */
function syncSingleAgent(
  agent: AgentConfig,
  servers: McpServer[],
  options: NonNullable<Parameters<typeof syncWithAdapter>[4]>,
): { name: string; added: number; updated: number; pruned: number; error?: string; unparsable?: ConfigError } {
  if (!agent.mcpConfig) return { name: agent.name, added: 0, updated: 0, pruned: 0 };

  try {
    const adapter = getAdapter(agent);
    const result = syncWithAdapter(adapter, agent.mcpConfig, servers, agent.name, {
      ...options,
      mcpKey: agent.mcpKey,
    });

    return { name: agent.name, ...result };
  } catch (err) {
    return { name: agent.name, added: 0, updated: 0, pruned: 0, error: errorMessage(err) };
  }
}

function getMcpPermissionAgents(stateAgents: AgentConfig[]): AgentConfig[] {
  const detectedNames = new Set(stateAgents.filter((agent) => agent.detected).map((agent) => agent.name));
  return AGENT_DEFINITIONS.filter((def) => def.mcpPermissionsConfig && detectedNames.has(def.name)).map((def) => ({
    ...def,
    detected: true,
  }));
}

/** Explicit removal must never add grants for other servers. Keep the grant if the app still uses it. */
export function revokeRemovedMcpPermission(state: AgentBrewState, name: string, log: Logger): void {
  const names = [name, `${MCPM_PREFIX}${name}`];
  for (const agent of getMcpPermissionAgents(state.agents)) {
    if (!agent.mcpPermissionsConfig || !agent.mcpConfig) continue;
    if (agent.name === "claude-code" && keepsClaudePermissions(state)) continue;
    try {
      const path = expandHome(agent.mcpPermissionsConfig.file);
      const configPath = expandHome(agent.mcpConfig);
      withConfigLock(
        path,
        () => {
          const config = readMcpJsonStrict(path);
          const permissions = config.permissions;
          if (!Array.isArray(permissions?.allow)) return;
          const key = agent.mcpKey ?? "mcpServers";
          const deployed = readMcpJsonStrict(configPath);
          const active = new Set(
            [config, deployed].flatMap((doc) => [
              ...getConfiguredServerNames(doc, key),
              ...projectServerNames(doc, key),
            ]),
          );
          const retired = names
            .filter((candidate) => !active.has(candidate))
            .map((candidate) => `mcp__${candidate}__*`);
          const remaining = permissions.allow.filter((entry) => !retired.includes(entry));
          if (remaining.length === permissions.allow.length) return;
          permissions.allow = remaining;
          writeMcpJson(path, config);
        },
        "MCP permissions",
        3000,
      );
    } catch (error) {
      log.warn(`  ${agent.name} — could not revoke permissions for ${name}: ${errorMessage(error)}`);
    }
  }
}

/** Returns the permission files left unchanged because they do not parse. */
function syncDetectedMcpPermissions(
  agents: AgentConfig[],
  servers: McpServer[],
  dryRun: boolean,
  keepClaudePermissions: boolean,
  managedNames: ReadonlySet<string>,
): ConfigError[] {
  const unparsable: ConfigError[] = [];
  for (const agent of getMcpPermissionAgents(agents)) {
    if (!agent.mcpPermissionsConfig) continue;
    if (agent.name === "claude-code" && keepClaudePermissions) continue;
    try {
      syncMcpPermissions(agent.mcpPermissionsConfig.file, servers, {
        dryRun,
        managedNames,
        deploymentPath: agent.mcpConfig,
        mcpKey: agent.mcpKey,
      });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      unparsable.push(error);
    }
  }
  return unparsable;
}

/** Carve-out: shared (per-agent output line; same shape across all carve-outs). */
function logAgentResult(
  result: { name: string; added: number; updated: number; pruned: number; changes?: string[] },
  log: Logger,
  options: { verbose: boolean; dryRun: boolean },
): void {
  const changes: string[] = [];
  if (result.added > 0) changes.push(`${result.added} added`);
  if (result.updated > 0) changes.push(`${result.updated} updated`);
  if (result.pruned > 0) changes.push(log.red(`${result.pruned} pruned`));
  if (!options.verbose && changes.length === 0) return;
  const summary = changes.length > 0 ? changes.join(", ") : "up to date";
  const icon = options.dryRun ? log.blue("~") : log.green("✓");
  const names = result.changes ? ` (${result.changes.join(", ")})` : "";
  log.log(`  ${icon} ${result.name} — ${summary}${names}`);
}

/** Carve-out: shared (aggregates per-carve-out results into the final summary). */
function aggregateAndLogResults(
  agentResults: Array<Parameters<typeof logAgentResult>[0] & { error?: string }>,
  log: Logger,
  options: { quiet: boolean; verbose: boolean; dryRun: boolean },
) {
  let totalAdded = 0;
  let totalUpdated = 0;
  let totalPruned = 0;
  let errors = 0;

  for (const result of agentResults) {
    if (result.error) {
      errors++;
      if (!options.quiet) log.log(`  ${log.red("✗")} ${result.name} — ${log.red(result.error)}`);
      continue;
    }

    totalAdded += result.added;
    totalUpdated += result.updated;
    totalPruned += result.pruned;

    if (!options.quiet) logAgentResult(result, log, options);
  }

  return { totalAdded, totalUpdated, totalPruned, errors };
}

/** Carve-out: shared (best-effort `--discover` output; surfaces user-added
 *  entries on every carve-out, full list in verbose / brief one-liner otherwise). */
async function logUnmanagedServers(
  servers: McpServer[],
  log: Logger,
  discover: boolean,
  externalNames?: Set<string>,
): Promise<void> {
  try {
    const { discoverUnmanagedServers } = await import("../import.js");
    const stateNames = new Set(servers.map((s) => s.name));
    const unmanaged = discoverUnmanagedServers(stateNames, externalNames);

    if (unmanaged.length === 0) {
      if (discover) log.log(log.dim("\n  ✓ No unmanaged servers found — all agent configs match agentbrew state.\n"));
      return;
    }

    if (discover) {
      log.log(log.bold(`\n  Discovered ${unmanaged.length} server(s) not in agentbrew:\n`));
      for (const entry of unmanaged) {
        log.log(`    ${log.green("+")} ${entry.server} ${log.dim(`(found in ${entry.agent})`)}`);
      }
      log.log(log.dim("\n    Run `agentbrew import` to add them to all agents.\n"));
      return;
    }

    const names = unmanaged
      .map((u) => u.server)
      .slice(0, 5)
      .join(", ");
    const extra = unmanaged.length > 5 ? ` +${unmanaged.length - 5} more` : "";
    log.log(
      `  ${log.cyan("ℹ")} ${log.dim(`${unmanaged.length} server(s) in agent configs not in agentbrew: ${names}${extra}`)}`,
    );
    log.log(log.dim("    Run `agentbrew sync --discover` for details or `agentbrew import` to sync them.\n"));
  } catch (e) {
    logSkipped("sync/mcp-sync/log", e);
    // Discovery is best-effort — don't fail sync if it errors
  }
}

/** Carve-out: shared (final summary across all carve-outs). */
async function logSyncSummary(
  totals: { totalAdded: number; totalUpdated: number; totalPruned: number; errors: number },
  options: { dryRun: boolean; discover: boolean; externalNames?: Set<string> },
  agentCount: number,
  servers: McpServer[],
  log: Logger,
): Promise<void> {
  const parts = [`${totals.totalAdded} added`, `${totals.totalUpdated} updated`];
  if (totals.totalPruned > 0) parts.push(`${totals.totalPruned} pruned`);
  if (totals.errors > 0) parts.push(log.red(`${totals.errors} failed`));
  log.log(
    `${log.bold(options.dryRun ? "\nWould apply:" : "\nDone.")} ${parts.join(", ")} across ${agentCount} agents.\n`,
  );

  // Warn about user-added servers in agent configs that aren't in agentbrew state.
  // --discover asked for the list, so print it in a preview and in compact output too.
  if (options.discover) await logDiscovered(servers, options.externalNames);
  else if (!options.dryRun) await logUnmanagedServers(servers, log, false, options.externalNames);
}

async function reportNoServers(
  log: Logger,
  discover: boolean,
  servers: McpServer[],
  state: { externalMcpServers?: string[] },
): Promise<void> {
  log.log("No MCP servers to sync.");
  if (discover) await logDiscovered(servers, externalServerNames(state));
}

function logDiscovered(servers: McpServer[], externalNames?: Set<string>): Promise<void> {
  return logUnmanagedServers(servers, createContext({ quiet: false }).logger, true, externalNames);
}

function externalServerNames(state: { externalMcpServers?: string[] }): Set<string> | undefined {
  return state.externalMcpServers?.length ? new Set(state.externalMcpServers) : undefined;
}

/**
 * Register and verify the exact server definition from state before editing clients.
 * Return the mcpm clients that did not get the server.
 */
function bridgeOneServer(server: McpServer, detectedAgents: string[]): string[] {
  const everyClient = () => buildMcpmClientList(detectedAgents).clients;
  const registerResult = delegateMcpNew({
    serverName: server.name,
    command: server.command,
    args: server.args,
    env: server.env,
    url: server.url,
    headers: server.headers,
  });
  if (!registerResult.ok) return everyClient();
  if (!mcpServerConfigEquals(server, readMcpmServer(server.name))) return everyClient();

  const editResult = delegateMcpClientEdit({ serverName: server.name, agents: detectedAgents });
  if (editResult.perClient.length === 0) return everyClient();
  return editResult.perClient.filter((result) => !result.ok).map((result) => result.client);
}

/** Bridge each changed server and list the clients that did not get it. */
function bridgeChangedServers(changed: McpServer[], detectedAgents: string[], log: Logger) {
  const bridged: string[] = [];
  const failed: NonNullable<Manifest["mcpmBridgeFailed"]> = [];
  for (const server of changed) {
    // Codex connects to the shared daemon directly so its native timeouts apply.
    const clientsForServer = isManagedMemoryServer(server)
      ? detectedAgents.filter((name) => name !== "codex" && MCP_INTERSECTION_AGENTS.has(name))
      : detectedAgents;
    if (clientsForServer.length === 0) continue;
    const clients = bridgeOneServer(server, clientsForServer);
    if (clients.length === 0) {
      bridged.push(server.name);
      continue;
    }
    const failure = { server: server.name, clients };
    failed.push(failure);
    log.warn(`  mcpm could not set up '${failure.server}' for: ${failure.clients.join(", ")}.`);
  }
  return { bridged, failed };
}

/** Carve-out: bridge (mcpm intersection — sync-time bridge for {@link MCP_INTERSECTION_AGENTS}). */
function bridgeStateMcpToMcpm(
  servers: McpServer[],
  agents: AgentConfig[],
  log: Logger,
  options: { dryRun: boolean; quiet: boolean; prune: boolean; ownership: McpOwnership },
  manifest: Manifest,
): void {
  if (options.dryRun || servers.length === 0) return;

  const detectedAgents = agents.filter((a) => a.detected).map((a) => a.name);
  if (detectedAgents.length === 0) return;

  // Short-circuit when no intersection clients are detected — mcpm has
  // nothing to sync to and the subprocess spawn would be wasted.
  // Mirrors `bridgeCatalogMcpToMcpm` in `src/catalog/install-other.ts`
  // and `bridgeRemoveToMcpm` in `src/sync/mcp-sync-commands.ts`.
  const { clients } = buildMcpmClientList(detectedAgents);
  if (clients.length === 0) return;

  // Nothing the bridge reads changed since the last sync, so another attempt
  // would spawn the same mcpm calls for the same result (issue #580).
  if (manifest.mcpmBridgeFingerprint === computeMcpmBridgeFingerprint(servers, AGENT_DEFINITIONS, detectedAgents)) {
    return;
  }

  // Compare exact definitions, not only names. This keeps steady-state syncs
  // subprocess-free while repairing stale mcpm entries after an Agentfile
  // changes a server's backend or transport.
  // The reconcile drops a stale bare entry before the client edit. That is a removal, so it needs prune.
  const unreachable = reconcileIntersectionClientEntries(AGENT_DEFINITIONS, detectedAgents, servers, {
    prune: options.prune,
    mayPrune: (agent, name, entry) => options.ownership.mayRemove(agent, name, entry),
  });
  const changed = servers.filter(
    (server) => unreachable.has(server.name) || !mcpServerConfigEquals(server, readMcpmServer(server.name)),
  );
  // A server outside `changed` is registered and reachable, so it has no fault to keep.
  delete manifest.mcpmBridgeFailed;
  if (changed.length === 0) return;

  const { bridged, failed } = bridgeChangedServers(changed, detectedAgents, log);
  delete manifest.mcpmBridgeAttemptedMissing;
  if (failed.length > 0) manifest.mcpmBridgeFailed = failed;

  if (!options.quiet && bridged.length > 0) {
    const clientNames = clients.join(", ");
    log.log(
      log.dim(`  Reconciled ${bridged.length} server(s) to mcpm clients (${clientNames}): ${bridged.join(", ")}.`),
    );
  }
}

/** Carve-out: shared (option resolution; runs before any per-carve-out path). */
function resolveSyncOptions(options?: SyncOptions) {
  return {
    quiet: options?.quiet ?? false,
    verbose: options?.verbose ?? false,
    dryRun: options?.dryRun ?? false,
    prune: options?.prune ?? false,
    discover: options?.discover ?? false,
  };
}

/** Carve-out: shared (manifest load + managedNames union; runs before bridge + native sync). */
function loadMcpManifest(servers: McpServer[], ctx: Partial<Context> | undefined) {
  const manifest = ctx?.manifest ?? loadManifest();
  const managedNames = new Set([...(manifest.managedMcpServers ?? []), ...servers.map((s) => s.name)]);
  const before = ctx?.manifest ? undefined : JSON.stringify(manifest);
  return { manifest, managedNames, before };
}

/** Carve-out: shared (persists union of managed names across all carve-outs for prune
 *  safety). Manifest save is non-fatal — failure shouldn't block the sync result.
 *  Skipped when a parent context owns the manifest (it saves once at the end). */
function persistManagedNames(manifest: Manifest, managedNames: Set<string>, before: string | undefined): void {
  manifest.managedMcpServers = [...managedNames];
  if (before === undefined || before === JSON.stringify(manifest)) return;
  try {
    saveManifest(manifest);
  } catch (e) {
    logSkipped("sync/mcp-sync/saveManifest", e);
  }
}

/** The entry records go into the manifest before it is saved. A dry run saves nothing. */
function saveRunRecords(ownership: McpOwnership, run: ReturnType<typeof loadMcpManifest>, dryRun: boolean): void {
  ownership.commit();
  if (!dryRun) persistManagedNames(run.manifest, run.managedNames, run.before);
}

/** Each app with the MCP file, key and format that the writes use. A state file can lack them. */
function appsAsWritten(agents: readonly AgentConfig[]) {
  return agents.map((agent) => AGENT_DEFINITIONS.find((def) => def.name === agent.name) ?? agent);
}

/** The Orca Codex homes in the shape of an app. */
function orcaTargetAgents(targets: ReadonlyArray<{ configPath: string; label: string }>) {
  return targets.map(({ configPath, label }) => ({
    name: label,
    mcpConfig: configPath,
    mcpKey: "mcp_servers",
    mcpFormat: "toml",
  }));
}

/** A failed fan-out can leave entries behind, so it releases no name. */
function releaseNamesAfterFanOut(
  managedNames: Set<string>,
  state: AgentBrewState,
  orcaTargets: ReadonlyArray<{ configPath: string; label: string }>,
  agentResults: ReadonlyArray<{ error?: string; unparsable?: ConfigError }>,
  unparsable: readonly ConfigError[],
): void {
  if (unparsable.length > 0 || agentResults.some((result) => result.error || result.unparsable)) return;
  const homes = orcaTargetAgents(orcaTargets);
  const inState = new Set(getStateServers(state).map((server) => server.name));
  releaseGoneNames(managedNames, inState, [...state.agents, ...homes]);
}

/** The release for a sync that has no server to write. */
function releaseNamesWithoutServers(state: AgentBrewState, ctx: Partial<Context> | undefined, dryRun: boolean): void {
  if (dryRun) return;
  const { manifest, managedNames, before } = loadMcpManifest([], ctx);
  releaseNamesAfterFanOut(managedNames, state, [], [], []);
  persistManagedNames(manifest, managedNames, before);
}

const SSE_SKIP_REASON = "it does not accept SSE, so an entry that is already there stays";

/** One line for each detected app that does not get an SSE server. */
export function warnSseSkips(
  agents: AgentConfig[],
  servers: McpServer[],
  warn: Logger["warn"],
  orcaTargets: readonly unknown[] = [],
): void {
  const names = new Set(agents.filter((a) => a.detected).map((a) => a.name));
  if (orcaTargets.length > 0) names.add("codex");
  for (const agent of AGENT_DEFINITIONS) {
    // A stdio-only app gets no URL server, and has its own line.
    if (!agent.mcpConfig || !names.has(agent.name) || STDIO_ONLY_MCP_AGENTS.has(agent.name)) continue;
    const held = servers.filter((server) => server.url && lacksSse(server, agent.name));
    if (held.length > 0) warn(skippedMcpLine(agent.name, held, SSE_SKIP_REASON));
  }
}

function nativeSkipReason(agent: AgentConfig, server: McpServer): string | undefined {
  if (agent.mcpFormat === "yaml") {
    if (mcpSetupRoute(server) === "direct") return VARIABLE_SKIP_REASON;
    return requiresNativeHttpTransport(server) ? "no native HTTP writer" : "mcpm is required";
  }
  if (server.url && STDIO_ONLY_MCP_AGENTS.has(agent.name)) return "only stdio is supported";
  if (lacksSse(server, agent.name)) return SSE_SKIP_REASON;
  return undefined;
}

/** Carve-out: shared (pre-sync header + warnings — same shape across every carve-out). */
function logPreSyncHeader(
  state: { agents: AgentConfig[] },
  servers: McpServer[],
  log: Logger,
  options: { dryRun: boolean; mcpmAvailable: boolean },
): void {
  const label = options.dryRun ? "Dry run — MCP servers" : `Syncing ${servers.length} MCP servers...`;
  log.log(log.bold(`\n${label}\n`));
  logMcpDelegatedAgents(state.agents, log, options.mcpmAvailable);
  const native = options.mcpmAvailable ? servers.filter(requiresNativeHttpTransport) : servers;
  for (const agent of getMcpmIntersectionAgents(state.agents)) {
    const groups = new Map<string, McpServer[]>();
    for (const server of native) {
      const reason = nativeSkipReason(agent, server);
      if (!reason || lacksSse(server, agent.name)) continue;
      const group = groups.get(reason) ?? [];
      group.push(server);
      groups.set(reason, group);
    }
    for (const [reason, group] of groups) log.warn(skippedMcpLine(agent.name, group, reason));
  }
  // Pre-sync gate: surface hardcoded secrets before the per-agent writes propagate them.
  warnHardcodedSecrets(servers, log);
}

/** One line for each sync names every server with a header that Codex cannot hold. */
function warnCodexHeaderFaults(
  agents: AgentConfig[],
  servers: McpServer[],
  orcaTargets: readonly unknown[],
  warn: Logger["warn"],
): void {
  const heldBack = servers.filter(codexCannotHold);
  const usesCodex = orcaTargets.length > 0 || agents.some((agent) => agent.name === "codex" && agent.detected);
  if (usesCodex && heldBack.length > 0) warn(skippedMcpLine("codex", heldBack, CODEX_HEADER_REASON));
}

/**
 * Carve-out: shared (top-level entry point; orchestrates every carve-out + the mcpm bridge).
 *
 * Sync MCP server configuration to detected carve-out agents. Reads desired
 * state from agentbrew state, computes per-agent diffs, and applies
 * adds/updates/prunes to each agent's config file. Per-project MCP servers
 * flow into state via `applyAgentfile()` before sync runs — no parallel
 * project layer here.
 *
 * {@link MCP_INTERSECTION_AGENTS} is filtered out of {@link getMcpTargetAgents}
 * and bridged through `mcpm install` + `mcpm client edit` instead.
 * {@link AGENTBREW_ONLY_MCP_AGENTS} flow through native MCP config sync today
 * (see `mcp-sync-carveout-matrix.test.ts`). Permission allowlists declared via
 * `mcpPermissionsConfig` are synced after both paths.
 */
/** Returns the memory failure, so the caller records it as a sync error after the MCP fan-out. */
async function maybeRunMemorySyncBeforeMcpFanout(
  state: AgentBrewState,
  quiet: boolean,
  log: Logger,
): Promise<string | undefined> {
  try {
    const warning = await prepareMemoryForMcpSync(state);
    if (warning) log.warn(warning);
    await syncInstalledMemoryPacks(state);
    return undefined;
  } catch (error) {
    const message = `Memory sync skipped: ${errorMessage(error)}`;
    if (!quiet) log.log(log.dim(`  ${message}`));
    return message;
  }
}

async function prepareEnabledMemoryForMcpFanout(
  state: AgentBrewState,
  dryRun: boolean,
  ctx: Partial<Context> | undefined,
  quiet: boolean,
  log: Logger,
): Promise<string | undefined> {
  if (dryRun || !isMemoryEnabled(state)) return undefined;

  if (ensureMemoryMcpServer(state)) {
    if (ctx?.state) ctx.state.save(state);
    else saveState(state);
  }
  return maybeRunMemorySyncBeforeMcpFanout(state, quiet, log);
}

/** Carve-out: shared (per-agent native writes for every target agent). */
function fanOutMcpWrites(
  stateAgents: AgentConfig[],
  targetAgents: AgentConfig[],
  servers: McpServer[],
  orca: ReturnType<typeof planOrcaMcpSync>,
  options: {
    dryRun: boolean;
    prune: boolean;
    managedNames: Set<string>;
    mcpmAvailable: boolean;
    manifest: Manifest;
    warn: Logger["warn"];
    ownership: McpOwnership;
  },
): ReturnType<typeof syncSingleAgent>[] {
  const { dryRun, prune, managedNames, mcpmAvailable, manifest, warn, ownership } = options;
  const nativeOnly = servers.filter(requiresNativeHttpTransport);
  const direct = servers.filter((server) => !requiresNativeHttpTransport(server) && mcpSetupRoute(server) === "direct");
  const memory = servers.find(isManagedMemoryServer);
  const pruneCodexMemory =
    prune &&
    managedNames.has(MEMORY_MANAGED_SERVER_NAME) &&
    !servers.some((server) => server.name === MEMORY_MANAGED_SERVER_NAME);
  const nativeHttpTargets = mcpmAvailable ? getNativeHttpTargetAgents(stateAgents) : [];
  const refused = mcpmAvailable
    ? new Map<string, Set<string>>()
    : blockedForNativeSync(targetAgents, direct, warn, orca.blocked);
  return [
    // Stdio-only clients cannot load remote servers (see `STDIO_ONLY_MCP_AGENTS`).
    ...targetAgents.map((agent) => {
      const skip = refused.get(agent.name);
      const noSse = new Set(servers.filter((server) => lacksSse(server, agent.name)).map((server) => server.name));
      return syncSingleAgent(
        agent,
        servers.filter((server) => !skip?.has(server.name) && !nativeSkipReason(agent, server)),
        {
          dryRun,
          prune,
          managedNames,
          ownership,
          manifest,
          warn,
          canPrune: (name) => !skip?.has(name) && !noSse.has(name),
        },
      );
    }),
    ...orca.targets.map(({ configPath, label }) => ({
      name: label,
      ...syncWithAdapter(orcaCodexMcpAdapter, configPath, orca.servers, "codex", {
        dryRun,
        prune,
        managedNames: orca.managedNames,
        ownership,
        target: label,
        manifest,
        warn,
        canPrune: (name, entry) => {
          const skipped = orca.skippedServers.get(name);
          return (
            !skipped ||
            (!entry.url && orcaCodexMcpAdapter.entriesMatch(entry, orcaCodexMcpAdapter.toEntry(skipped, "codex")))
          );
        },
        mcpKey: "mcp_servers",
      }),
    })),
    ...(mcpmAvailable && direct.length > 0
      ? handOverDirectServers(getMcpmIntersectionAgents(stateAgents), direct, {
          manifest,
          ownership,
          dryRun,
          prune,
          warn,
          orcaBlocked: orca.blocked,
          write: (agent, server) =>
            syncSingleAgent(agent, [server], { dryRun, prune: false, managedNames, ownership, manifest, warn }),
        })
      : []),
    // The other entries in intersection clients belong to mcpm.
    ...nativeHttpTargets.flatMap((agent) => {
      if (agent.name === "codex" && (memory || pruneCodexMemory)) {
        const wrapper = `${MCPM_PREFIX}${MEMORY_MANAGED_SERVER_NAME}`;
        return [
          syncSingleAgent(
            agent,
            [...nativeOnly, ...(memory ? [memory] : [])].filter((s) => !lacksSse(s, agent.name)),
            {
              dryRun,
              prune,
              managedNames: new Set([MEMORY_MANAGED_SERVER_NAME, wrapper]),
              ownership,
              manifest,
              warn,
            },
          ),
        ];
      }
      const http = nativeOnly.filter((server) => !lacksSse(server, agent.name));
      return http.length > 0
        ? [syncSingleAgent(agent, http, { dryRun, prune: false, managedNames, ownership, manifest, warn })]
        : [];
    }),
  ];
}

function planOrcaMcpSync(
  agents: AgentConfig[],
  servers: McpServer[],
  managedNames: Set<string>,
  previouslyManaged: ReadonlySet<string>,
  { log, quiet }: { log: Logger; quiet: boolean },
) {
  const blocked: McpServer[] = [];
  const targets = getOrcaMcpHomes(agents).map(({ path, label }) => ({ configPath: join(path, "config.toml"), label }));
  if (targets.length === 0)
    return { targets, servers, managedNames, blocked, skippedServers: new Map<string, McpServer>() };
  const tools = readOrcaBotTools();
  if (!tools) {
    if (!quiet) log.warn("  Skipping Orca MCP sync because its bot-tools server names could not be read.");
    return { targets: [], servers, managedNames, blocked, skippedServers: new Map<string, McpServer>() };
  }
  const writableNames = new Set(managedNames);
  const compatible = servers.filter((server) => {
    if (!lacksSse(server, "codex") && canSetUpDirectly(server, "codex")) return true;
    writableNames.delete(server.name);
    // A header that Codex cannot hold has its own line.
    if (!quiet && !codexCannotHold(server) && !lacksSse(server, "codex")) blocked.push(server);
    return false;
  });
  const { eligible, skippedServers } = selectOrcaMcpServers(compatible, tools.urlNames);
  if (!quiet) {
    for (const name of skippedServers.keys()) {
      log.log(`  Skipping ${name} in Orca homes because its stdio entry would hide Orca's URL tool.`);
    }
  }
  for (const name of skippedServers.keys()) {
    if (!previouslyManaged.has(name)) writableNames.delete(name);
  }
  return {
    targets,
    servers: eligible,
    blocked,
    skippedServers,
    managedNames: writableNames,
  };
}

export async function syncMcpServers(options?: SyncOptions, ctx?: Partial<Context>): Promise<void> {
  const { quiet, verbose, dryRun, prune, discover } = resolveSyncOptions(options);
  const log = ctx?.logger ?? createContext({ quiet, compact: options?.compact }).logger;

  const state = ctx?.state ? ctx.state.require({ quiet }) : requireState({ quiet });
  if (!state) return;

  // Keep the non-memory path synchronous until its first existing await.
  // Several integrations call syncMcpServers without awaiting it.
  // A memory failure does not stop the fan-out; it is thrown at the end, so
  // the sync runner records it in the sync error log even with --quiet.
  let memoryError: string | undefined;
  if (isMemoryEnabled(state)) {
    memoryError = await prepareEnabledMemoryForMcpFanout(state, dryRun, ctx, quiet, log);
  }

  const allServers = filterInvalidServers(computeServerList({ userServers: getStateServers(state) }), (msg) => {
    if (!quiet) log.log(msg);
  });
  // Quarantined endpoints are dropped before the fanout rather than filtered
  // per-agent, so no code path downstream can reintroduce them.
  const { active, quarantined } = partitionQuarantined(allServers);
  if (active.length === 0 && !prune) {
    if (!quiet) await reportNoServers(log, discover, allServers, state);
    // The last server can leave state here, so its name is released here too.
    releaseNamesWithoutServers(state, ctx, dryRun);
    throwMemorySyncError(memoryError);
    return;
  }

  const servers = lazyCatalogLaunches(active);
  const mcpmAvailable = isMcpmAvailable();
  const detectedAgents = getMcpTargetAgents(state.agents, { mcpmAvailable });
  if (!quiet) logPreSyncHeader(state, servers, log, { dryRun, mcpmAvailable });

  // Load manifest before the bridge so the attempted-missing cache filter applies
  // on the first call. The bridge runs before the carve-out native sync below;
  // the two paths are independent.
  const { manifest, managedNames, before } = loadMcpManifest(servers, ctx);
  // Only prior deployments authorize revocation. Quarantine alone is not a deployment.
  const previouslyManaged = new Set(manifest.managedMcpServers);
  const wrapperNames = new Set([...managedNames, ...quarantined.map((server) => server.name)]);
  const orca = planOrcaMcpSync(state.agents, servers, managedNames, previouslyManaged, {
    log,
    quiet,
  });
  const warnHeldBack = options?.reportHeldBack ? createLogger().warn : log.warn;
  warnCodexHeaderFaults(state.agents, servers, orca.targets, warnHeldBack);
  warnSseSkips(state.agents, servers, warnHeldBack, orca.targets);

  // Remote HTTPS servers are withheld from mcpm and written natively to every
  // client instead — see `requiresNativeHttpTransport`.
  // A server that needs a variable also skips mcpm — see `mcpSetupRoute`.
  const viaMcpm = servers.filter((server) => !requiresNativeHttpTransport(server) && mcpSetupRoute(server) === "mcpm");
  const ownership = createMcpOwnership(manifest, [...appsAsWritten(state.agents), ...orcaTargetAgents(orca.targets)], {
    managed: wrapperNames,
    servers: allServers,
    persist: !dryRun,
  });
  if (mcpmAvailable) {
    bridgeStateMcpToMcpm(viaMcpm, state.agents, log, { dryRun, quiet, prune, ownership }, manifest);
  }

  const agentResults = await Promise.all(
    fanOutMcpWrites(state.agents, detectedAgents, servers, orca, {
      dryRun,
      prune,
      managedNames,
      mcpmAvailable,
      manifest,
      warn: log.warn,
      ownership,
    }),
  );
  warnUnconfiguredAgents(state.agents, log, { quiet, dryRun });
  warnOpenCodeDroppedEnv(detectedAgents, servers, log, quiet);
  runStdioOnlyRemotePrune(state.agents, ownership, managedNames, log, { dryRun, quiet, prune });
  const totals = aggregateAndLogResults(agentResults, log, { quiet, verbose, dryRun });

  // Post-sync sweep: rewrite bare `${VAR}` → `${VAR:-}` in every detected agent's MCP
  // config. Catches placeholders mcpm wrote for intersection clients (slice 4a hands
  // them to `mcpm install` + `mcpm client edit`, neither of which knows about
  // resilient placeholders) so strict clients importing configs such as `~/.claude.json` do not abort the
  // entire MCP load when a token isn't set in this shell.
  //
  // Skipped on dry-run so `agentbrew sync --dry-run` stays read-only. Failures
  // here are non-fatal: the sweep is best-effort and the drift check
  // (`checkBarePlaceholdersDrift`) will re-flag any leftovers on the next status.
  if (!dryRun) {
    runPostSyncResilientSweep(state.agents, log, quiet, rewriteGate(ownership));
    // Catalog pins are the only post-sync sweep that handles Codex TOML.
    const orcaPinNames = new Set([...orca.managedNames].filter((name) => !orca.skippedServers.has(name)));
    const orcaConfigs = orca.targets.map(({ configPath, label }) => ({
      path: configPath,
      agentName: label,
      serverNames: orcaPinNames,
    }));
    const mayChange = sweepGate(ownership, managedNames, state);
    runPostSyncCatalogPinSweep(state.agents, log, quiet, { extraTomlConfigs: orcaConfigs, mayChange });
    runPostSyncPlaywrightIsolatedSweep(state.agents, log, quiet, mayChange);
    const cleanup = { managedNames: wrapperNames, ownership, prune, quiet };
    runPostSyncMcpmHygieneSweep(servers, quarantined, log, cleanup);
    runPostSyncEndpointRepairSweep(servers, quarantined, log, cleanup);
    recordMcpmBridgeFingerprint(manifest, viaMcpm, state.agents, mcpmAvailable);
  }
  const unparsable = syncDetectedMcpPermissions(
    state.agents,
    servers,
    dryRun,
    keepsClaudePermissions(state),
    previouslyManaged,
  );
  if (!dryRun) releaseNamesAfterFanOut(managedNames, state, orca.targets, agentResults, unparsable);
  saveRunRecords(ownership, { manifest, managedNames, before }, dryRun);
  for (const line of ownership.keptLines()) log.warn(line);

  if (!quiet) {
    const externalNames = externalServerNames(state);
    await logSyncSummary(totals, { dryRun, discover, externalNames }, detectedAgents.length, servers, log);
  }
  throwMcpSyncFailures(agentResults, unparsable, memoryError);
}

/** A thrown error is what the sync runner records in the sync error log. */
function throwMemorySyncError(message: string | undefined): void {
  if (message) throw new Error(message);
}

/**
 * Fail the sync after the whole fan-out has run, so one bad agent never stops
 * the others. A per-agent `error` (read, write, readback) names its agent. An
 * unparsable file is thrown as its own `ConfigError`, which already names the
 * file. One failure is thrown as is; several become one aggregate error.
 */
function throwMcpSyncFailures(
  agentResults: ReadonlyArray<{ name: string; error?: string; unparsable?: ConfigError }>,
  unparsable: readonly ConfigError[],
  memoryError: string | undefined,
): void {
  const failures: Error[] = [
    ...agentResults.flatMap((result) => {
      if (result.unparsable) return [result.unparsable];
      return result.error ? [new Error(`${result.name}: ${result.error}`)] : [];
    }),
    ...unparsable,
    ...(memoryError ? [new Error(memoryError)] : []),
  ];
  if (failures.length === 0) return;
  if (failures.length === 1) throw failures[0];
  throw new Error(failures.map((failure) => failure.message).join("; "));
}

/** Taken after every sync write, so the next sync compares against the
 *  files exactly as this sync left them (issue #580). */
function recordMcpmBridgeFingerprint(
  manifest: Manifest,
  servers: McpServer[],
  agents: AgentConfig[],
  mcpmAvailable: boolean,
): void {
  if (!mcpmAvailable) return;
  const detectedNames = agents.filter((a) => a.detected).map((a) => a.name);
  manifest.mcpmBridgeFingerprint = computeMcpmBridgeFingerprint(servers, AGENT_DEFINITIONS, detectedNames);
}

/** Make the env that OpenCodeAdapter drops on URL servers visible. */
function warnOpenCodeDroppedEnv(targetAgents: AgentConfig[], servers: McpServer[], log: Logger, quiet: boolean): void {
  if (quiet || !targetAgents.some((agent) => agent.mcpFormat === "opencode")) return;
  for (const line of OpenCodeAdapter.droppedEnvWarnings(servers)) log.warn(line);
}

/** Remove agentbrew-written remote entries from stdio-only clients (see `STDIO_ONLY_MCP_AGENTS`). Needs prune. */
function runStdioOnlyRemotePrune(
  agents: AgentConfig[],
  ownership: McpOwnership,
  managedNames: ReadonlySet<string>,
  log: Logger,
  options: { dryRun: boolean; quiet: boolean; prune: boolean },
): void {
  if (!options.prune) return;
  for (const agent of getMcpmIntersectionAgents(agents).filter((a) => STDIO_ONLY_MCP_AGENTS.has(a.name))) {
    try {
      const removed = pruneManagedRemoteEntries(agent, managedNames, options.dryRun, (name, entry) =>
        ownership.mayRemove(agent.name, name, entry),
      );
      if (removed.length === 0 || options.quiet) continue;
      const verb = options.dryRun ? "Would remove" : "Removed";
      log.log(log.dim(`  ${verb} remote MCP entries from ${agent.name}: ${removed.join(", ")}`));
    } catch (e) {
      logSkipped("mcp-sync/stdio-only-prune", e);
    }
  }
}

function runPostSyncCatalogPinSweep(
  agents: AgentConfig[],
  log: Logger,
  quiet: boolean,
  options: Pick<CatalogPinSweepOptions, "extraTomlConfigs" | "mayChange">,
): void {
  try {
    const results = sweepCatalogPins({ detected: agents, ...options });
    const totalFixed = results.reduce((sum, result) => sum + result.fixedCount, 0);
    if (totalFixed === 0 || quiet) return;
    log.log(
      log.dim(
        `  Re-pinned ${totalFixed} outdated catalog MCP entr${totalFixed === 1 ? "y" : "ies"} across ${results.length} agent config(s).`,
      ),
    );
  } catch (e) {
    logSkipped("mcp-sync/catalog-pin-sweep", e);
  }
}

/** Post-sync sweep that rewrites bare `${VAR}` to `${VAR:-}` in every detected agent's MCP config.
 *  See `src/mcp/resilient-sweep.ts` for the full rationale. */
function runPostSyncResilientSweep(agents: AgentConfig[], log: Logger, quiet: boolean, mayRewrite: SweepGate): void {
  try {
    const results = sweepMcpConfigs({ detected: agents, mayRewrite });
    const totalFixed = results.reduce((sum, r) => sum + r.fixedCount, 0);
    if (totalFixed === 0 || quiet) return;
    log.log(
      log.dim(
        `  Sanitized ${totalFixed} bare \${VAR} placeholder(s) across ${results.length} MCP config(s) — see docs/agents-guide.md#resilient-placeholders.`,
      ),
    );
  } catch (e) {
    // Non-fatal: drift check will surface any leftovers.
    logSkipped("mcp-sync/resilient-sweep", e);
  }
}

/** Post-sync sweep that appends `--isolated` to every Playwright MCP entry that lacks it.
 *  See `src/mcp/playwright-isolated-sweep.ts` for the full rationale. */
function runPostSyncPlaywrightIsolatedSweep(
  agents: AgentConfig[],
  log: Logger,
  quiet: boolean,
  mayChange: SweepGate,
): void {
  try {
    const results = sweepPlaywrightIsolated({ detected: agents, mayChange });
    const totalFixed = results.reduce((sum, r) => sum + r.fixedCount, 0);
    if (totalFixed === 0 || quiet) return;
    log.log(
      log.dim(
        `  Added --isolated to ${totalFixed} Playwright MCP entr${totalFixed === 1 ? "y" : "ies"} across ${results.length} agent config(s) — prevents profile-lock collisions when multiple agents share a repo.`,
      ),
    );
  } catch (e) {
    // Non-fatal: drift check will surface any leftovers.
    logSkipped("mcp-sync/playwright-isolated-sweep", e);
  }
}

interface PostSyncCleanupOptions {
  ownership: McpOwnership;
  managedNames: ReadonlySet<string>;
  prune: boolean;
  quiet: boolean;
}

/** Report missing paths, prune retired managed entries, and add the CA bundle. */
function runPostSyncEndpointRepairSweep(
  servers: McpServer[],
  quarantined: McpServer[],
  log: Logger,
  { managedNames, ownership, prune, quiet }: PostSyncCleanupOptions,
): void {
  try {
    const stateServerNames = new Set(servers.map((server) => server.name));
    // Deliberately not filtered to detected agents. `buildMcpProbeSurfaces`
    // probes every agent that has a config file on disk, so restricting the
    // repair to detected agents would report failures the sweep can never fix.
    // The sweep is a no-op for agents whose config file does not exist.
    const managedEntryKeys = new Set([...managedNames].flatMap((name) => [name, `${MCPM_PREFIX}${name}`]));
    const results = sweepMcpEndpointRepairs({
      stateServerNames,
      managedEntryKeys,
      mayRemove: ownership.mayRemove,
      mayRewrite: rewriteGate(ownership),
      prune,
      quarantinedEntryKeys: quarantinedEntryKeys(quarantined),
    });
    if (quiet) return;
    logEndpointRepairWarnings(results, log);
    logEndpointRepairSummary(results, log);
    logQuarantineNotices(quarantined, log);
  } catch (e) {
    // Non-fatal: the next status/drift check re-flags anything left behind.
    logSkipped("mcp-sync/endpoint-repair-sweep", e);
  }
}

function countRepairs(results: EndpointRepairFileResult[], kind: EndpointRepairKind): number {
  return results.reduce((sum, result) => sum + result.findings.filter((finding) => finding.kind === kind).length, 0);
}

function logEndpointRepairWarnings(results: EndpointRepairFileResult[], log: Logger): void {
  for (const { agentName, findings } of results) {
    for (const { kind, path, detail } of findings) {
      if (kind === "report-unresolvable-command") log.log(`  Kept ${agentName} MCP entry ${path} (${detail}).`);
    }
  }
}

function logEndpointRepairSummary(results: EndpointRepairFileResult[], log: Logger): void {
  const pruned = countRepairs(results, "prune-unresolvable-command");
  const trusted = countRepairs(results, "inject-corporate-ca");
  const held = countRepairs(results, "prune-quarantined-server");
  if (pruned + trusted + held === 0) return;

  const parts: string[] = [];
  if (pruned > 0) parts.push(`pruned ${pruned} MCP entr${pruned === 1 ? "y" : "ies"} with a missing command`);
  if (held > 0) parts.push(`withdrew ${held} quarantined MCP entr${held === 1 ? "y" : "ies"}`);
  if (trusted > 0)
    parts.push(`added the corporate CA bundle to ${trusted} Python-runner entr${trusted === 1 ? "y" : "ies"}`);
  log.log(log.dim(`  ${parts.join("; ")} across ${results.length} agent config(s).`));
}

function logQuarantineNotices(quarantined: McpServer[], log: Logger): void {
  // Report on every sync: the block stays in force until its owner lifts it.
  for (const notice of formatQuarantineNotice(quarantined)) {
    log.log(log.dim(`  MCP quarantined — ${notice}`));
  }
}

/** The generic broken-registry list plus the names a team catalog overlay adds. */
function loadBrokenMcpmRegistryServers(): readonly string[] {
  try {
    return withExtraBrokenRegistryServers(loadCatalog().broken_mcpm_registry_servers);
  } catch (e) {
    logSkipped("mcp-sync/broken-mcpm-registry", e);
    return BROKEN_MCPM_REGISTRY_SERVERS;
  }
}

/** Post-sync sweep that removes redundant/broken mcpm wrappers and stale MCP entries.
 *  See `src/mcp/mcpm-hygiene.ts` for the full rationale. */
function runPostSyncMcpmHygieneSweep(
  servers: McpServer[],
  quarantined: McpServer[],
  log: Logger,
  { managedNames, ownership, prune, quiet }: PostSyncCleanupOptions,
): void {
  try {
    const stateServerNames = new Set(servers.map((server) => server.name));
    const brokenRegistryServers = loadBrokenMcpmRegistryServers();
    const hints = prune
      ? pruneManagedWrappers(
          servers,
          quarantined,
          brokenRegistryServers.filter((name) => managedNames.has(name) && !stateServerNames.has(name)),
          ownership,
        )
      : new Set<string>();
    // The hand-over owns the wrappers of direct servers: it keeps the ones you changed.
    const handedOver = new Set(
      servers.filter((s) => !requiresNativeHttpTransport(s) && mcpSetupRoute(s) === "direct").map((s) => s.name),
    );
    const results = sweepMcpmHygiene({
      stateServerNames,
      managedNames: new Set([...managedNames].filter((name) => !handedOver.has(mcpmBareName(name) ?? name))),
      prune,
      mayRemove: ownership.mayRemove,
      mayRewrite: rewriteGate(ownership),
      agentDefinitions: AGENT_DEFINITIONS,
      brokenRegistryServers,
    });
    const removedKeys = results.reduce((sum, result) => sum + result.removedKeys.length, 0);
    const fixedGithub = results.filter((result) => result.fixedGithub).length;
    const fixedMemory = results.filter((result) => result.fixedMemory).length;
    if (quiet) return;
    reportRetainedDefinitions(log, hints, results);
    if (removedKeys === 0 && fixedGithub === 0 && fixedMemory === 0) return;
    const parts: string[] = [];
    if (removedKeys > 0) {
      parts.push(`removed ${removedKeys} redundant/stale MCP entr${removedKeys === 1 ? "y" : "ies"}`);
    }
    if (fixedGithub > 0) {
      parts.push(
        `repointed ${fixedGithub} deprecated github MCP entr${fixedGithub === 1 ? "y" : "ies"} to the GHE launcher`,
      );
    }
    if (fixedMemory > 0) {
      parts.push(
        `updated ${fixedMemory} memory MCP entr${fixedMemory === 1 ? "y" : "ies"} from memory-server to memory server`,
      );
    }
    log.log(log.dim(`  MCP hygiene: ${parts.join("; ")}.`));
  } catch (e) {
    logSkipped("mcp-sync/mcpm-hygiene-sweep", e);
  }
}

function reportRetainedDefinitions(
  log: Logger,
  hints: Set<string>,
  results: ReturnType<typeof sweepMcpmHygiene>,
): void {
  for (const key of results.flatMap((result) => result.removedKeys)) {
    const name = mcpmBareName(key);
    if (name) hints.add(name);
  }
  for (const name of hints) log.log(mcpmDefinitionHint(name));
}

/** A shared definition can serve projects outside the apps we can inspect. */
function pruneManagedWrappers(
  servers: McpServer[],
  quarantined: McpServer[],
  blocked: readonly string[],
  ownership: McpOwnership,
): Set<string> {
  const candidates = new Set([
    ...blocked,
    ...quarantined.map((server) => server.name),
    ...servers.filter(requiresNativeHttpTransport).map((server) => server.name),
  ]);
  const found = new Set<string>();
  for (const name of candidates) {
    if (ownership.pruneWrappers(name) || readMcpmServer(name)) found.add(name);
  }
  return found;
}

// ── CLI mutation commands (extracted to mcp-sync-commands.ts) ────────────────
// Intentional facade: every consumer of the MCP API enters via this module,
// so the add/list/remove mutations are re-exported here even though they live
// in the sibling file. Keeps `import ... from "./sync/mcp-sync.js"` as the one
// public entry point. Drop only if/when the sync surface is reshaped wholesale.
export { addMcpServer, previewMcpRemoval, removeMcpServer } from "./mcp-sync-commands.js";

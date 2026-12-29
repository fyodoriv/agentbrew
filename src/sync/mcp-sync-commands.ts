import { getStateServers } from "../agentfile.js";
import type { Context } from "../core/context.js";
import { createContext } from "../core/context.js";
import { AgentBrewError, errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { buildMcpmClientList, MCP_INTERSECTION_AGENTS } from "../core/mcp-agent-map.js";
import { loadManifest, type Manifest, saveManifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import { mcpSetupRoute } from "../mcp/direct-setup.js";
import { isManagedMemoryServer } from "../memory/enable.js";
import { requireState, saveState } from "../state.js";
import type { AgentConfig, McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { delegateMcpUninstall, isMcpmAvailable } from "./mcp-delegate.js";
import { isOwnDirectEntry } from "./mcp-handover.js";
import { createMcpOwnership, entryRecord, mayRemoveMcpEntry } from "./mcp-ownership.js";
import {
  getMcpTargetAgents,
  getNativeHttpTargetAgents,
  requiresNativeHttpTransport,
  revokeRemovedMcpPermission,
  syncMcpServers,
} from "./mcp-sync.js";

interface AddMcpServerOptions {
  /** Candidate publication reports success only after its final readback. */
  reportSuccess?: boolean;
  ctx?: Context;
  url?: string;
  headers?: Record<string, string>;
  /** Git URL this server was installed from (stored for `mcp update` support). */
  gitUrl?: string;
  /** Git ref pinned at install time (branch, tag, or commit SHA). */
  gitRef?: string;
}

function validateMcpServerInput(name: string, command: string, isUrlBased: boolean, url?: string): void {
  if (isUrlBased) {
    if (!url || url.trim().length === 0) {
      throw new AgentBrewError("INVALID_MCP", `MCP server '${name}' has an empty url.`);
    }
  } else if (!command || command.trim().length === 0) {
    throw new AgentBrewError(
      "INVALID_MCP",
      `MCP server '${name}' has an empty command. Stdio servers require a non-empty command.`,
    );
  }
}

function updateExistingServer(
  existing: McpServer,
  command: string,
  args: string[],
  env: Record<string, string>,
  options?: AddMcpServerOptions,
): void {
  existing.command = command;
  existing.args = args;
  existing.env = env;
  if (options?.url !== undefined) existing.url = options.url || undefined;
  if (options?.headers !== undefined)
    existing.headers = Object.keys(options.headers).length > 0 ? options.headers : undefined;
  if (options?.gitUrl !== undefined) existing.gitUrl = options.gitUrl;
  if (options?.gitRef !== undefined) existing.gitRef = options.gitRef;
  if (existing.personalSettings) {
    existing.personalSettings = { source: "user", command, args, env, url: options?.url, headers: options?.headers };
  }
}

function createNewServer(
  name: string,
  command: string,
  args: string[],
  env: Record<string, string>,
  options?: AddMcpServerOptions,
): McpServer {
  const server: McpServer = {
    name,
    command,
    args,
    env,
    source: "user",
    addedAt: new Date().toISOString(),
  };
  if (options?.url) server.url = options.url;
  if (options?.headers && Object.keys(options.headers).length > 0) server.headers = options.headers;
  if (options?.gitUrl) server.gitUrl = options.gitUrl;
  if (options?.gitRef) server.gitRef = options.gitRef;
  return server;
}

/**
 * Adds or updates an MCP server in state and immediately syncs to all agents.
 * The add/update logic lives here (not in syncMcpServers) so that callers get
 * a clear success message and the state mutation is isolated from sync concerns.
 */
export async function addMcpServer(
  name: string,
  command: string,
  args: string[],
  env: Record<string, string>,
  options?: AddMcpServerOptions,
): Promise<void> {
  const ctx = options?.ctx;
  const log = ctx?.logger ?? createContext().logger;
  const state = ctx ? ctx.state.require() : requireState();
  if (!state) return;

  validateMcpServerInput(name, command, !!options?.url, options?.url);

  const servers = getStateServers(state);
  const existing = servers.find((s) => s.name === name);
  if (existing) {
    log.warn(`MCP server '${name}' already exists. Updating...`);
    updateExistingServer(existing, command, args, env, options);
  } else {
    if (!state.mcpServers) state.mcpServers = [];
    state.mcpServers.push(createNewServer(name, command, args, env, options));
  }
  if (state.declinedMcpServers) {
    state.declinedMcpServers = state.declinedMcpServers.filter((declined) => declined !== name);
  }

  await syncMcpServers(undefined, ctx);

  if (ctx) ctx.state.save(state);
  else saveState(state);
  if (options?.reportSuccess !== false) log.success("✓", `MCP server '${name}' registered.`);
}

/**
 * Bridge `agentbrew remove <name>` to mcpm for {@link MCP_INTERSECTION_AGENTS}.
 *
 * Slice 1 of `bridge-mcp-sync-to-mcpm-for-intersection`. After slice 4a
 * of `delegate-mcp-to-mcpm`, `getMcpTargetAgents` filters out
 * {@link MCP_INTERSECTION_AGENTS} clients from native
 * sync — `pruneRemovedServer` handles native entries. This
 * helper closes that gap by running `mcpm client edit <client>
 * --remove-server <name>` per intersection client and `mcpm uninstall
 * <name> --force` for global cleanup. Symmetric mirror of the install
 * bridge in `installMcpServer` (PR #857).
 *
 * Failures are non-fatal — agentbrew state mutation already succeeded;
 * mcpm-side errors (missing binary, server-not-found, partial client
 * failures) fall through to a soft skip. The caller's
 * `pruneRemovedServer` still handles carve-out clients (
 * overlay-desktop, copilot, opencode, kiro, amp).
 */
function bridgeRemoveToMcpm(
  agents: AgentConfig[],
  serverName: string,
  { manifest, log, dryRun }: RemovalOptions,
): void {
  const detectedAgents = agents.filter((a) => a.detected).map((a) => a.name);
  if (detectedAgents.length === 0) return;

  const { clients } = buildMcpmClientList(detectedAgents);
  if (clients.length === 0) return;
  // Uninstall affects every client. Inspect their native files before even the first client edit.
  const targets = getMcpTargetAgents(agents, { mcpmAvailable: false });
  const ownership = createMcpOwnership(manifest, targets, { managed: new Set([serverName]), persist: false });
  if (!ownership.mayUninstall(serverName)) {
    for (const line of ownership.keptLines()) log.warn(line);
    return;
  }
  if (dryRun) {
    log.log(`  mcpm would remove '${serverName}' from: ${clients.join(", ")}.`);
    return;
  }

  const result = delegateMcpUninstall({ serverName, agents: detectedAgents });
  if (result.ok && result.perClient.length > 0) {
    const clientNames = result.perClient
      .filter((r) => r.ok)
      .map((r) => r.client)
      .join(", ");
    if (clientNames) log.log(log.dim(`  Removed mcpm client configs from: ${clientNames}.`));
  }
}

function validateRemovalConfigs(agents: AgentConfig[], log: Logger): AgentConfig[] {
  const skipped = new Set<string>();
  for (const agent of getMcpTargetAgents(agents, { mcpmAvailable: false })) {
    if (!agent.mcpConfig) continue;
    let adapter: ReturnType<typeof getAdapter>;
    try {
      adapter = getAdapter(agent);
    } catch (error) {
      skipped.add(agent.name);
      log.warn(`  Skipping ${agent.name}: ${errorMessage(error)}`);
      continue;
    }
    adapter.readEntries(expandHome(agent.mcpConfig), agent.mcpKey ?? "mcpServers", true);
  }
  return agents.filter((agent) => !skipped.has(agent.name));
}

/**
 * Removes an MCP server from state and prunes it from every agent's config file.
 * Separated from the core sync engine so that mutation operations don't inflate
 * the sync module's line count or test surface.
 */
export async function removeMcpServer(name: string, ctx?: Context): Promise<void> {
  const log = ctx?.logger ?? createContext().logger;
  const state = ctx ? ctx.state.require() : requireState();
  if (!state) return;

  if (!state.mcpServers) state.mcpServers = [];
  const index = state.mcpServers.findIndex((s) => s.name === name);
  if (index === -1) {
    log.warn(`MCP server '${name}' not found.`);
    return;
  }

  const manifest = ctx?.manifest ?? loadManifest();
  const agents = validateRemovalConfigs(state.agents, log);
  const [removed] = state.mcpServers.splice(index, 1);
  state.declinedMcpServers = [...new Set([...(state.declinedMcpServers ?? []), name])];
  if (ctx) ctx.state.save(state);
  else saveState(state);

  log.success("✓", `MCP server '${name}' removed from registry.`);

  const deleted = pruneRemovedServer(removed, agents, {
    mcpmAvailable: isMcpmAvailable(),
    manifest,
    log,
    dryRun: false,
  });
  if (manifest.managedMcpServers?.includes(name)) revokeRemovedMcpPermission({ ...state, agents }, name, log);
  if (retireEntryRecords(manifest, deleted) && !ctx?.manifest) saveManifest(manifest);
  log.log("");
}

export function previewMcpRemoval(name: string, ctx = createContext()): void {
  const state = ctx.state.require();
  const server = state?.mcpServers?.find((item) => item.name === name);
  if (!state || !server) return;
  const agents = validateRemovalConfigs(state.agents, ctx.logger);
  pruneRemovedServer(server, agents, {
    mcpmAvailable: isMcpmAvailable(),
    manifest: ctx.manifest ?? loadManifest(),
    log: ctx.logger,
    dryRun: true,
  });
}

interface RemovalOptions {
  mcpmAvailable: boolean;
  manifest: Manifest;
  log: Logger;
  dryRun: boolean;
}

/** Return the ownership keys of entries actually deleted. */
function pruneRemovedServer(server: McpServer, agents: AgentConfig[], options: RemovalOptions): string[] {
  const { mcpmAvailable, manifest } = options;
  if (mcpmAvailable) bridgeRemoveToMcpm(agents, server.name, options);
  const mcpAgents = getMcpTargetAgents(agents, { mcpmAvailable });
  if (mcpmAvailable && isManagedMemoryServer(server)) {
    mcpAgents.push(...getNativeHttpTargetAgents(agents).filter((agent) => agent.name === "codex"));
  }
  const direct = mcpSetupRoute(server) === "direct";
  const nativeHttp = mcpmAvailable && requiresNativeHttpTransport(server);
  const shared = direct || nativeHttp ? getNativeHttpTargetAgents(agents) : [];
  const inShared = (agent: AgentConfig) => shared.some((other) => other.name === agent.name);
  const inFirstPass = (agent: AgentConfig) => mcpAgents.some((other) => other.name === agent.name);
  // Without mcpm, the first pass also holds intersection clients that load no remote entry.
  const guarded = direct
    ? [...shared, ...mcpAgents.filter((a) => MCP_INTERSECTION_AGENTS.has(a.name) && !inShared(a))]
    : shared.filter((a) => !inFirstPass(a));
  const native = mcpAgents.filter((a) => !guarded.some((b) => b.name === a.name));
  return pruneOwnEntries(server, [...native, ...guarded], options, (agent, entry) => {
    if (!guarded.includes(agent)) return false;
    return direct ? isOwnDirectEntry(agent, server, entry, manifest.directMcpLaunches ?? {}) : entry.url === server.url;
  });
}

/** The preview and the locked write use the same decision for the same app. */
function pruneOwnEntries(
  server: McpServer,
  agents: AgentConfig[],
  { log, dryRun, manifest }: RemovalOptions,
  legacy: (agent: AgentConfig, entry: Record<string, unknown>) => boolean,
): string[] {
  const deleted: string[] = [];
  const kept = dryRun ? "would keep" : "kept";
  for (const agent of agents) {
    if (!agent.mcpConfig) continue;
    try {
      const adapter = getAdapter(agent);
      const path = expandHome(agent.mcpConfig);
      const key = agent.mcpKey ?? "mcpServers";
      const entry = adapter.readEntries(path, key, true)[server.name];
      const record = `${agent.name}/${server.name}`;
      const mayRemove = (current: Record<string, unknown>) =>
        mayRemoveMcpEntry(
          manifest,
          record,
          current,
          () => entryRecord(current) === entryRecord(entry) && legacy(agent, current),
        );
      if (!entry) {
        log.log(log.dim(`  - ${agent.name} — not present`));
      } else if (dryRun && mayRemove(entry)) {
        log.log(`  ${agent.name} — would remove '${server.name}'`);
      } else if (!dryRun && mayRemove(entry) && adapter.removeServer(path, server.name, key, mayRemove)) {
        log.success("✓", `  ${agent.name} — removed`);
        deleted.push(record);
      } else {
        log.warn(`  ${agent.name} — ${kept} '${server.name}': it is your own entry.`);
      }
    } catch (err) {
      log.log(`  ${log.red("✗")} ${agent.name} — ${log.red(errorMessage(err))}`);
    }
  }
  return deleted;
}

function retireEntryRecords(manifest: Manifest, keys: string[]): boolean {
  let changed = false;
  for (const key of keys) {
    if (!manifest.mcpEntryOwners?.[key]) continue;
    delete manifest.mcpEntryOwners[key];
    changed = true;
  }
  return changed;
}

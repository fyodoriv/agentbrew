import { existsSync } from "node:fs";
import { getStateServers } from "../agentfile.js";
import type { Context } from "../core/context.js";
import { createContext } from "../core/context.js";
import { AgentBrewError, errorMessage } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import { loadManifest, type Manifest, saveManifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import { mcpSetupRoute } from "../mcp/direct-setup.js";
import { lazyCatalogLaunches } from "../mcp/lazy-launch.js";
import { MCPM_PREFIX } from "../mcp/mcpm-hygiene.js";
import { afterRecord } from "../mcp/recorded-server.js";
import { isManagedMemoryServer } from "../memory/enable.js";
import { requireState, saveState } from "../state.js";
import { AGENT_DEFINITIONS, type AgentConfig, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { isMcpmAvailable, readMcpmServer } from "./mcp-delegate.js";
import { mcpmDefinitionHint } from "./mcp-handover.js";
import { mayRemoveMcpEntry, wrapperEntry } from "./mcp-ownership.js";
import {
  getMcpmIntersectionAgents,
  getMcpTargetAgents,
  getNativeHttpTargetAgents,
  requiresNativeHttpTransport,
  revokeRemovedMcpPermission,
  syncMcpServers,
  warnSseSkips,
} from "./mcp-sync.js";

interface AddMcpServerOptions {
  /** Candidate publication reports success only after its final readback. */
  reportSuccess?: boolean;
  ctx?: Context;
  url?: string;
  /** The SSE form of `url`. Absent means HTTP. */
  transport?: "sse";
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
  if (options?.url !== undefined) {
    existing.url = options.url || undefined;
    if (options.transport) existing.transport = options.transport;
    else delete existing.transport;
  }
  if (options?.headers !== undefined)
    existing.headers = Object.keys(options.headers).length > 0 ? options.headers : undefined;
  if (options?.gitUrl !== undefined) existing.gitUrl = options.gitUrl;
  if (options?.gitRef !== undefined) existing.gitRef = options.gitRef;
  if (existing.personalSettings) {
    const { url, headers, transport } = options ?? {};
    existing.personalSettings = { source: "user", command, args, env, url, headers, ...(transport && { transport }) };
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
  if (options?.url && options.transport) server.transport = options.transport;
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

  const saved = state.mcpServers?.find((s) => s.name === name);
  if (saved) warnSseSkips(state.agents, [saved], log.warn);

  // Saved before the apps are written: one app that fails must not lose the server.
  if (ctx) ctx.state.save(state);
  else saveState(state);

  try {
    await syncMcpServers(undefined, ctx);
  } catch (error) {
    log.warn(`MCP server '${name}' is saved. Repair what the error names, then run agentbrew sync.`);
    throw afterRecord(error);
  }
  if (options?.reportSuccess !== false) log.success("✓", `MCP server '${name}' registered.`);
}

/** Detection can change after a write. Include recorded apps for this removal only. */
function removalAgents(agents: AgentConfig[], manifest: Manifest, name: string): AgentConfig[] {
  const targets = new Map(agents.map((agent) => [agent.name, agent]));
  for (const def of AGENT_DEFINITIONS) {
    const agent = targets.get(def.name);
    if (agent?.excludedByAgentfiles?.length) {
      targets.delete(def.name);
      continue;
    }
    if (agent?.detected || !def.mcpConfig || !manifest.mcpEntryOwners?.[`${def.name}/${name}`]) continue;
    if (existsSync(expandHome(def.mcpConfig))) targets.set(def.name, { ...def, detected: true });
  }
  return [...targets.values()];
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
  const agents = validateRemovalConfigs(removalAgents(state.agents, manifest, name), log);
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
  // An entry receipt says nothing about who granted permission.
  if (manifest.managedMcpServers?.includes(name)) {
    revokeRemovedMcpPermission({ ...state, agents }, name, log);
  }
  if (retireEntryRecords(manifest, deleted) && !ctx?.manifest) saveManifest(manifest);
  log.log("");
}

export function previewMcpRemoval(name: string, ctx = createContext()): void {
  const state = ctx.state.require();
  const server = state?.mcpServers?.find((item) => item.name === name);
  if (!state || !server) return;
  const manifest = ctx.manifest ?? loadManifest();
  const agents = validateRemovalConfigs(removalAgents(state.agents, manifest, name), ctx.logger);
  pruneRemovedServer(server, agents, {
    mcpmAvailable: isMcpmAvailable(),
    manifest,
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
  const { mcpmAvailable } = options;
  const clients = getMcpmIntersectionAgents(agents);
  const wrappers = pruneOwnEntries(`${MCPM_PREFIX}${server.name}`, clients, options, (agent) =>
    wrapperEntry(agent.name, server.name, server.env),
  );
  if (!options.dryRun && (wrappers.found || readMcpmServer(server.name))) {
    options.log.log(mcpmDefinitionHint(server.name));
  }
  const targets = new Map(getMcpTargetAgents(agents, { mcpmAvailable }).map((agent) => [agent.name, agent]));
  if (mcpmAvailable) {
    const direct = mcpSetupRoute(server) === "direct";
    const http = requiresNativeHttpTransport(server);
    for (const agent of getNativeHttpTargetAgents(agents)) {
      if (direct || http || (isManagedMemoryServer(server) && agent.name === "codex")) targets.set(agent.name, agent);
    }
  }
  // A native receipt survives a change in how the app gets its servers.
  for (const agent of clients) {
    if (options.manifest.mcpEntryOwners?.[`${agent.name}/${server.name}`]) targets.set(agent.name, agent);
  }
  let launch: McpServer | undefined;
  const native = pruneOwnEntries(server.name, [...targets.values()], options, (agent) => {
    launch ??= lazyCatalogLaunches([server])[0];
    return getAdapter(agent).toEntry(launch, agent.name);
  });
  return [...wrappers.deleted, ...native.deleted];
}

function pruneOwnEntries(
  name: string,
  agents: AgentConfig[],
  { log, dryRun, manifest }: RemovalOptions,
  expected: (agent: AgentConfig) => Record<string, unknown>,
): { deleted: string[]; found: boolean } {
  const deleted: string[] = [];
  let found = false;
  const message = dryRun ? "would keep" : "kept";
  for (const agent of agents) {
    if (!agent.mcpConfig) continue;
    const path = expandHome(agent.mcpConfig);
    try {
      const adapter = getAdapter(agent);
      const key = agent.mcpKey ?? "mcpServers";
      const entries = adapter.readEntries(path, key, true);
      if (!Object.hasOwn(entries, name)) continue;
      found = true;
      const record = `${agent.name}/${name}`;
      const approve = (current: Record<string, unknown>) =>
        mayRemoveMcpEntry(manifest, agent.name, name, current, () => expected(agent));
      const removed = dryRun ? approve(entries[name]) : adapter.removeServer(path, name, key, approve);
      if (!removed) {
        log.warn(
          `  ${agent.name} — ${message} '${name}'. To remove it yourself, delete '${name}' from ${key} in ${path}.`,
        );
        continue;
      }
      deleted.push(record);
      if (dryRun) log.log(`  ${agent.name} — would remove '${name}'`);
      else log.success("✓", `  ${agent.name} — removed '${name}'`);
    } catch (err) {
      log.warn(`  ${agent.name} — kept '${name}' in ${path}: ${errorMessage(err)}`);
    }
  }
  return { deleted, found };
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

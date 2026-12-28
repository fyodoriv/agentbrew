import { rmSync } from "node:fs";
import type { AgentBrewState, McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { MEMORY_MANAGED_SERVER_NAME, MEMORY_MANAGED_SOURCE, MEMORY_MCP_URL } from "./constants.js";
import { installMemoryLaunchAgents, memoryLaunchAgentSupported, uninstallMemoryLaunchAgents } from "./launchagent.js";

export interface MemoryEnableResult {
  enabled: boolean;
  launchAgent: {
    installed: boolean;
    upgradeBlocked?: boolean;
    reason?: string;
    daemonLoaded?: boolean;
    daemonLoadError?: string;
    daemonEnableCommand?: string;
  };
}

export function isMemoryEnabled(state: AgentBrewState): boolean {
  return state.memory?.enabled === true;
}

/** Epoch ms when the managed memory server was first registered, while memory is enabled. */
export function memoryEnabledSince(state: AgentBrewState | undefined): number | undefined {
  if (!state || !isMemoryEnabled(state)) return undefined;
  const addedAt = state.mcpServers?.find((server) => server.name === MEMORY_MANAGED_SERVER_NAME)?.addedAt;
  if (!addedAt) return undefined;
  const enabledAt = Date.parse(addedAt);
  return Number.isFinite(enabledAt) ? enabledAt : undefined;
}

function buildManagedMemoryServer(addedAt = new Date().toISOString()): McpServer {
  return {
    name: MEMORY_MANAGED_SERVER_NAME,
    command: "",
    args: [],
    env: {},
    source: MEMORY_MANAGED_SOURCE,
    url: MEMORY_MCP_URL,
    addedAt,
  };
}

function hasNoEntries(value: Record<string, string> | undefined): boolean {
  return value === undefined || Object.keys(value).length === 0;
}

/** Return true when an entry has the exact managed shared-memory transport shape. */
export function isManagedMemoryServer(server: McpServer | undefined): boolean {
  return (
    server !== undefined &&
    server.name === MEMORY_MANAGED_SERVER_NAME &&
    server.command === "" &&
    Array.isArray(server.args) &&
    server.args.length === 0 &&
    hasNoEntries(server.env) &&
    server.source === MEMORY_MANAGED_SOURCE &&
    server.url === MEMORY_MCP_URL &&
    server.headers === undefined &&
    server.gitUrl === undefined &&
    server.gitRef === undefined
  );
}

/** Repair the managed shared-memory MCP entry without changing user memory data. */
export function ensureMemoryMcpServer(state: AgentBrewState): boolean {
  if (!isMemoryEnabled(state)) return false;
  if (!state.mcpServers) state.mcpServers = [];

  const index = state.mcpServers.findIndex((server) => server.name === MEMORY_MANAGED_SERVER_NAME);
  if (index === -1) {
    state.mcpServers.push(buildManagedMemoryServer());
    return true;
  }

  const existing = state.mcpServers[index];
  // Another source means a person or their Agentfile made it: keep a copy.
  if (existing.source !== MEMORY_MANAGED_SOURCE) {
    state.memory = { ...state.memory, replacedServer: existing };
  }
  const managed = buildManagedMemoryServer(existing.addedAt);
  if (isManagedMemoryServer(existing) && existing.addedAt === managed.addedAt) return false;

  state.mcpServers[index] = managed;
  return true;
}

/** Wire shared HTTP memory MCP into state; does not delete SQLite data on disable. */
export function enableMemoryInState(state: AgentBrewState): McpServer {
  state.memory = { ...state.memory, enabled: true };
  ensureMemoryMcpServer(state);
  const managed = state.mcpServers?.find((server) => server.name === MEMORY_MANAGED_SERVER_NAME);
  if (!managed) throw new Error("failed to wire the managed memory MCP server");
  return managed;
}

export function disableMemoryInState(state: AgentBrewState): void {
  if (state.memory) {
    state.memory.enabled = false;
  } else {
    state.memory = { enabled: false };
  }
  const servers = (state.mcpServers ?? []).filter(
    (s) => !(s.name === MEMORY_MANAGED_SERVER_NAME && s.source === MEMORY_MANAGED_SOURCE),
  );
  const replaced = state.memory.replacedServer;
  // A server the person added again since then wins; the copy stays in state.
  if (replaced && !servers.some((s) => s.name === MEMORY_MANAGED_SERVER_NAME)) {
    servers.push(replaced);
    delete state.memory.replacedServer;
  }
  if (state.mcpServers || servers.length > 0) state.mcpServers = servers;
  // Preserve memory.packPaths and ledgers — disable only removes managed wiring.
}

export function enableMemory(state: AgentBrewState, options: { adoptExisting?: boolean } = {}): MemoryEnableResult {
  const launchAgent = memoryLaunchAgentSupported()
    ? installMemoryLaunchAgents(options)
    : { installed: false, upgradeBlocked: false, reason: "no boot persistence on non-macOS" };
  if (launchAgent.upgradeBlocked) return { enabled: isMemoryEnabled(state), launchAgent };
  enableMemoryInState(state);
  return { enabled: true, launchAgent };
}

/**
 * Remove the last good profile that the start hook keeps
 * (hooks/lib/session-memory-profile.pl). Call it after the off setting is saved.
 */
export function removeMemoryProfileCopy(): void {
  rmSync(expandHome("~/.local/state/agentbrew/memory-profile"), { recursive: true, force: true });
}

export function disableMemory(state: AgentBrewState): void {
  uninstallMemoryLaunchAgents();
  disableMemoryInState(state);
}

export function mergeMemoryPackPaths(state: AgentBrewState, paths: string[]): void {
  const existing = new Set(state.memory?.packPaths ?? []);
  for (const p of paths) existing.add(p);
  state.memory = { ...state.memory, enabled: state.memory?.enabled, packPaths: [...existing] };
}

export function getMemoryPackSearchPaths(state: AgentBrewState, extra: string[] = []): string[] {
  return [...new Set([...(state.memory?.packPaths ?? []), ...extra])];
}

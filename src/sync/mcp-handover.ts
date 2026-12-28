/**
 * Writes `direct` servers (see `mcpSetupRoute`) into the intersection clients
 * and retires the `mcpm_<name>` entry agentbrew wrote earlier.
 *
 * Order per client: write the direct entry, read it back, then remove the old
 * one. A stop at any point leaves at least one of the two. An entry the user
 * wrote or changed stays.
 */
import { existsSync, readFileSync } from "node:fs";
import { errorMessage } from "../core/errors.js";
import { logSkipped } from "../core/logger.js";
import { MCP_INTERSECTION_AGENTS } from "../core/mcp-agent-map.js";
import { getAdapter } from "../mcp/adapters.js";
import { matchesCatalogPinnedLaunch } from "../mcp/catalog-pin-sweep.js";
import { canSetUpDirectly, placeholderNames } from "../mcp/direct-setup.js";
import { applyResilientToValue } from "../mcp/env-vars.js";
import { MCPM_PREFIX } from "../mcp/mcpm-hygiene.js";
import { AGENT_DEFINITIONS, type AgentConfig, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { delegateMcpUninstall, mcpServerConfigEquals, readMcpmServer } from "./mcp-delegate.js";

export interface HandoverWrite {
  added: number;
  updated: number;
  pruned: number;
  error?: string;
}

interface HandoverOptions {
  dryRun: boolean;
  prune: boolean;
  warn: (line: string) => void;
  /** Adds or updates one server in one client and verifies the file. */
  write: (agent: AgentConfig, server: McpServer) => HandoverWrite;
}

/** The exact shape `mcpm client edit --add-server` writes. */
function isOwnWrapper(entry: Record<string, unknown>, name: string): boolean {
  return Object.entries(entry).every(([key, value]) => {
    if (key === "command") return value === "mcpm";
    if (key === "args") return JSON.stringify(value) === JSON.stringify(["run", name]);
    if (key === "type") return value === "stdio";
    return key === "env" && Object.keys(value ?? {}).length === 0;
  });
}

/** False when the user edited the MCPM definition. A missing one counts as ours. */
function isOwnDefinition(server: McpServer): boolean {
  const stored = readMcpmServer(server.name);
  if (!stored) return true;
  const args = matchesCatalogPinnedLaunch(server.command, stored.args, server.args) ? server.args : stored.args;
  return mcpServerConfigEquals(applyResilientToValue(server), applyResilientToValue({ ...stored, args }));
}

type Outcome = HandoverWrite & { changedByUser?: boolean };

const UNCHANGED: Outcome = { added: 0, updated: 0, pruned: 0 };

function handOverOne(agent: AgentConfig, server: McpServer, options: HandoverOptions): Outcome {
  const adapter = getAdapter(agent);
  const path = expandHome(agent.mcpConfig ?? "");
  const mcpKey = agent.mcpKey ?? "mcpServers";
  const wrapperName = `${MCPM_PREFIX}${server.name}`;
  const entries = existsSync(path) ? adapter.readEntries(path, mcpKey) : {};
  const wrapper = entries[wrapperName];
  if (wrapper) {
    const bare = entries[server.name];
    const ownPair = isOwnWrapper(wrapper, server.name) && isOwnDefinition(server);
    if (!ownPair || (bare && !adapter.entriesMatch(bare, adapter.toEntry(server, agent.name)))) {
      return { ...UNCHANGED, changedByUser: true };
    }
  }

  const written = options.write(agent, server);
  if (written.error || options.dryRun || !options.prune || !wrapper) return written;

  const after = adapter.readEntries(path, mcpKey);
  const direct = after[server.name];
  if (!direct || !adapter.entriesMatch(direct, adapter.toEntry(server, agent.name))) return written;
  delete after[wrapperName];
  adapter.writeEntries(path, after, mcpKey);
  return { ...written, pruned: written.pruned + 1 };
}

/** True when the user already added the server to a client agentbrew cannot fill. */
function isSetUpByUser(agent: AgentConfig, name: string): boolean {
  const path = expandHome(agent.mcpConfig ?? "");
  if (!existsSync(path)) return false;
  try {
    const entries = getAdapter(agent).readEntries(path, agent.mcpKey ?? "mcpServers");
    return Boolean(entries[name]) && !entries[`${MCPM_PREFIX}${name}`];
  } catch (error) {
    logSkipped(`sync/mcp-handover/isSetUpByUser(${path})`, error);
    return false;
  }
}

/** A text search, so a config that does not parse still counts as a reference. */
function isWrapperReferenced(name: string): boolean {
  return AGENT_DEFINITIONS.filter((def) => def.mcpConfig && MCP_INTERSECTION_AGENTS.has(def.name)).some((def) => {
    const path = expandHome(def.mcpConfig ?? "");
    return existsSync(path) && String(readFileSync(path, "utf-8")).includes(`${MCPM_PREFIX}${name}`);
  });
}

function retireMcpmDefinition(server: McpServer): void {
  if (!readMcpmServer(server.name) || !isOwnDefinition(server) || isWrapperReferenced(server.name)) return;
  delegateMcpUninstall({ serverName: server.name, agents: [...MCP_INTERSECTION_AGENTS] });
}

function variableList(server: McpServer): string {
  return placeholderNames(server)
    .map((name) => `\${${name}}`)
    .join(", ");
}

type Blocked = Map<McpServer, string[]>;

function handOverAgent(
  agent: AgentConfig,
  servers: readonly McpServer[],
  blocked: Blocked,
  options: HandoverOptions,
): HandoverWrite & { name: string } {
  const total: HandoverWrite & { name: string } = { name: agent.name, added: 0, updated: 0, pruned: 0 };
  for (const server of servers) {
    if (!canSetUpDirectly(server, agent.name)) {
      if (!isSetUpByUser(agent, server.name)) blocked.set(server, [...(blocked.get(server) ?? []), agent.name]);
      continue;
    }
    let outcome: Outcome;
    try {
      outcome = handOverOne(agent, server, options);
    } catch (error) {
      outcome = { ...UNCHANGED, error: errorMessage(error) };
    }
    total.added += outcome.added;
    total.updated += outcome.updated;
    total.pruned += outcome.pruned;
    total.error ??= outcome.error;
    if (outcome.changedByUser) {
      options.warn(
        `  MCP "${server.name}" in ${agent.name}: kept your changed MCPM entry. Next step: move the change to your Agentfile, delete "${MCPM_PREFIX}${server.name}", run agentbrew sync.`,
      );
    }
  }
  return total;
}

/** One result per client, in the shape of the native sync results. */
export function handOverDirectServers(
  agents: readonly AgentConfig[],
  servers: readonly McpServer[],
  options: HandoverOptions,
): Array<HandoverWrite & { name: string }> {
  const blocked: Blocked = new Map();
  const results = agents.map((agent) => handOverAgent(agent, servers, blocked, options));
  for (const [server, names] of blocked) {
    options.warn(
      `  MCP "${server.name}": not set up in ${names.join(", ")}, which cannot fill ${variableList(server)}. Next step: add it in that app's own MCP settings.`,
    );
  }
  if (options.prune && !options.dryRun) {
    for (const server of servers) retireMcpmDefinition(server);
  }
  return results;
}

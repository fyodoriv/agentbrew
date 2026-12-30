/**
 * Writes `direct` servers (see `mcpSetupRoute`) into the intersection clients
 * and retires the `mcpm_<name>` entry agentbrew wrote earlier.
 *
 * Order per client: write the direct entry, read it back, then remove the old
 * one. A stop at any point leaves at least one of the two. An entry the user
 * wrote or changed stays, under either name.
 */
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { errorMessage } from "../core/errors.js";
import { logSkipped } from "../core/logger.js";
import type { Manifest } from "../manifest.js";
import { getAdapter } from "../mcp/adapters.js";
import { matchesCatalogPinnedLaunch } from "../mcp/catalog-pin-sweep.js";
import { canSetUpDirectly, codexCannotHold } from "../mcp/direct-setup.js";
import { applyResilientToValue } from "../mcp/env-vars.js";
import { MCPM_PREFIX } from "../mcp/mcpm-hygiene.js";
import type { AgentConfig, McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { mcpServerConfigEquals, readMcpmServer } from "./mcp-delegate.js";
import { entryRecord, type McpOwnership, mayRemoveMcpEntry, mayUpdateMcpEntry } from "./mcp-ownership.js";

export interface HandoverWrite {
  added: number;
  updated: number;
  pruned: number;
  error?: string;
}

interface HandoverOptions {
  manifest: Manifest;
  ownership?: McpOwnership;
  orcaBlocked?: McpServer[];
  dryRun: boolean;
  prune: boolean;
  warn: (line: string) => void;
  /** Adds or updates one server in one client and verifies the file. */
  write: (agent: AgentConfig, server: McpServer) => HandoverWrite;
}

/** False when the user edited the MCPM definition. A missing one counts as ours. */
function isOwnDefinition(server: McpServer): boolean {
  const stored = readMcpmServer(server.name);
  if (!stored) return true;
  const args = matchesCatalogPinnedLaunch(server.command, stored.args, server.args) ? server.args : stored.args;
  return mcpServerConfigEquals(applyResilientToValue(server), applyResilientToValue({ ...stored, args }));
}

type Outcome = HandoverWrite & { kept?: "wrapper" | "entry" };

const UNCHANGED: Outcome = { added: 0, updated: 0, pruned: 0 };

function handOverOne(agent: AgentConfig, server: McpServer, options: HandoverOptions): Outcome {
  const adapter = getAdapter(agent);
  const path = expandHome(agent.mcpConfig ?? "");
  const mcpKey = agent.mcpKey ?? "mcpServers";
  const wrapperName = `${MCPM_PREFIX}${server.name}`;
  const receiptKey = `${agent.name}/${server.name}`;
  const entries = existsSync(path) ? adapter.readEntries(path, mcpKey, true) : {};
  const desired = adapter.toEntry(server, agent.name);
  const wrapper = entries[wrapperName];
  const approve = (entry: Record<string, unknown>) =>
    (options.ownership?.mayRemove(agent.name, wrapperName, entry) ??
      mayRemoveMcpEntry(options.manifest, agent.name, wrapperName, entry)) &&
    isOwnDefinition(server);
  if (wrapper && !approve(wrapper)) {
    return { ...UNCHANGED, kept: "wrapper" };
  }
  const bare = entries[server.name];
  if (bare && !mayUpdateMcpEntry(options.manifest, receiptKey, bare, desired)) {
    return { ...UNCHANGED, kept: "entry" };
  }

  const written = options.write(agent, server);
  if (written.error || options.dryRun) return written;

  // Read again right before the delete: another writer may have edited the file.
  const after = adapter.readEntries(path, mcpKey, true);
  const direct = after[server.name];
  if (!direct || !adapter.entriesMatch(direct, desired)) return written;
  if (!options.ownership) recordDirectWrite(options.manifest, receiptKey, direct, desired);
  const old = after[wrapperName];
  if (!options.prune || !old) return written;
  if (!adapter.removeServer(path, wrapperName, mcpKey, approve)) return { ...written, kept: "wrapper" };
  return { ...written, pruned: written.pruned + 1 };
}

function recordDirectWrite(manifest: Manifest, key: string, direct: unknown, desired: Record<string, unknown>): void {
  if (!isDeepStrictEqual(direct, desired)) return;
  manifest.mcpEntryOwners ??= {};
  manifest.mcpEntryOwners[key] = entryRecord(desired);
}

function keptLine(kept: "wrapper" | "entry", agent: string, name: string): string {
  const start = `  MCP "${name}" in ${agent}: kept your`;
  if (kept === "entry") {
    return `${start} own entry. Next step: rename or delete "${name}" in that app, then run agentbrew sync.`;
  }
  return `${start} changed MCPM entry. Next step: move the change to your Agentfile, delete "${MCPM_PREFIX}${name}", run agentbrew sync.`;
}

/** True when the user already added the server to a client agentbrew cannot fill. */
function isSetUpByUser(agent: AgentConfig, name: string, warn: HandoverOptions["warn"]): boolean {
  const path = expandHome(agent.mcpConfig ?? "");
  if (!existsSync(path)) return false;
  try {
    const entries = getAdapter(agent).readEntries(path, agent.mcpKey ?? "mcpServers", true);
    const own = entries[name];
    // An entry with placeholder text is not a working setup, so keep the hint.
    return Boolean(own) && !JSON.stringify(own).includes("${") && !entries[`${MCPM_PREFIX}${name}`];
  } catch (error) {
    logSkipped(`sync/mcp-handover/isSetUpByUser(${path})`, error);
    warn(`Kept ${name} in ${agent.name}. Could not read ${path}.`);
    return false;
  }
}

export function mcpmDefinitionHint(name: string): string {
  return `  The definition stays in mcpm. Run \`mcpm uninstall ${name}\` when no app uses it.`;
}

export const CODEX_HEADER_REASON =
  "a header mixes text with a variable, so an entry that is already there stays. " +
  `Codex takes Header=\${NAME} or Authorization=Bearer \${NAME}`;

export const VARIABLE_SKIP_REASON =
  "this app cannot fill their variable references. Next step: add them in the app's MCP settings";

export function skippedMcpLine(client: string, servers: McpServer[], reason: string): string {
  const names = servers.map((server) => server.name).join(", ");
  const noun = servers.length === 1 ? "server" : "servers";
  return `  Skipping ${servers.length} MCP ${noun} in ${client} (${names}): ${reason}.`;
}

type Blocked = Map<string, McpServer[]>;

function noteBlocked(blocked: Blocked, server: McpServer, agent: AgentConfig, warn: HandoverOptions["warn"]): void {
  // The sync names a header that Codex cannot hold, once.
  if (agent.name === "codex" && codexCannotHold(server)) return;
  if (isSetUpByUser(agent, server.name, warn)) return;
  const servers = blocked.get(agent.name) ?? [];
  servers.push(server);
  blocked.set(agent.name, servers);
}

function warnBlocked(blocked: Blocked, warn: HandoverOptions["warn"], orca: McpServer[] = []): void {
  if (orca.length) {
    const terminal = blocked.get("codex");
    if (terminal?.length === orca.length && terminal.every((server, i) => server === orca[i])) {
      blocked.delete("codex");
      blocked.set("codex, codex (Orca)", orca);
    } else {
      blocked.set("codex (Orca)", orca);
    }
  }
  for (const [client, servers] of blocked) {
    warn(skippedMcpLine(client, servers, VARIABLE_SKIP_REASON));
  }
}

/**
 * Without mcpm, native sync writes these clients. Returns, per client, the
 * servers it must neither write nor prune there.
 */
export function blockedForNativeSync(
  agents: readonly AgentConfig[],
  servers: readonly McpServer[],
  warn: HandoverOptions["warn"],
  orcaBlocked: McpServer[],
): Map<string, Set<string>> {
  const blocked: Blocked = new Map();
  const perAgent = new Map<string, Set<string>>();
  for (const agent of agents) {
    const refused = servers.filter((server) => !canSetUpDirectly(server, agent.name));
    for (const server of refused) noteBlocked(blocked, server, agent, warn);
    perAgent.set(agent.name, new Set(refused.map((server) => server.name)));
  }
  warnBlocked(blocked, warn, orcaBlocked);
  return perAgent;
}

function handOverAgent(
  agent: AgentConfig,
  servers: readonly McpServer[],
  blocked: Blocked,
  options: HandoverOptions,
  retired: Set<string>,
): HandoverWrite & { name: string } {
  const total: HandoverWrite & { name: string } = { name: agent.name, added: 0, updated: 0, pruned: 0 };
  for (const server of servers) {
    if (!canSetUpDirectly(server, agent.name)) {
      noteBlocked(blocked, server, agent, options.warn);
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
    if (outcome.pruned) retired.add(server.name);
    total.error ??= outcome.error;
    if (outcome.kept) options.warn(keptLine(outcome.kept, agent.name, server.name));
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
  const retired = new Set<string>();
  const results = agents.map((agent) => handOverAgent(agent, servers, blocked, options, retired));
  warnBlocked(blocked, options.warn, options.orcaBlocked);
  for (const name of retired) options.warn(mcpmDefinitionHint(name));
  return results;
}

import { isDeepStrictEqual } from "node:util";
import { agentfileOwners } from "./agentfile-owners.js";
import type { McpServer, McpServerSettings } from "./types.js";

export function serverSettings({ command, args, env, url, headers, transport }: McpServerSettings): McpServerSettings {
  return { command, args, env, url, headers, ...(transport && { transport }) };
}

/** Ordered by priority within one saved server. The last owner supplies the active settings. */
export function mcpDefinitions(server?: McpServer): Map<string, McpServerSettings> {
  const definitions = new Map<string, McpServerSettings>();
  if (!server) return definitions;
  const owners = agentfileOwners(server) ?? [];
  for (const owner of owners) {
    const settings = owner === owners.at(-1) ? server : server.fallbackSettings?.[owner];
    if (typeof settings?.command !== "string" || !Array.isArray(settings.args)) continue;
    definitions.set(owner, serverSettings(settings));
  }
  return definitions;
}

/** Inactive declarations stay in local state until released. No sync reads another project's file. */
export function withMcpDefinitions(
  saved: McpServer,
  definitions: Map<string, McpServerSettings>,
): McpServer | undefined {
  const declaredBy = [...definitions.keys()];
  const active = declaredBy.at(-1);
  if (!active) {
    if (!saved.personalSettings) return undefined;
    const { declaredBy: _owners, personalSettings, fallbackSettings: _inactive, transport: _form, ...rest } = saved;
    return { ...rest, ...serverSettings(personalSettings), source: personalSettings.source };
  }
  // An HTTP definition has no `transport` field, so it must not inherit the saved one.
  const { transport: _form, ...base } = saved;
  const next = { ...base, ...definitions.get(active), declaredBy } as McpServer;
  if (declaredBy.length === 1) delete next.fallbackSettings;
  else next.fallbackSettings = Object.fromEntries([...definitions].slice(0, -1));
  return next;
}

/** Keep claims added since the deleting writer read its snapshot. */
export function keepNewMcpOwners(target: McpServer, base: McpServer): boolean {
  const remaining = mcpDefinitions(target);
  for (const owner of mcpDefinitions(base).keys()) remaining.delete(owner);
  if (!remaining.size) return false;
  return replaceDefinitions(target, remaining);
}

function replaceDefinitions(target: McpServer, definitions: Map<string, McpServerSettings>): boolean {
  const result = withMcpDefinitions(target, definitions);
  if (!result) return false;
  delete target.fallbackSettings;
  delete target.declaredBy;
  delete target.personalSettings;
  delete target.transport;
  Object.assign(target, result);
  return true;
}

/** Replay only the local changes over the definitions read under the state write lock. */
export function mergeMcpOwners(target: McpServer, base: McpServer | undefined, local: McpServer, latest: McpServer) {
  const before = mcpDefinitions(base);
  const ours = mcpDefinitions(local);
  const merged = mcpDefinitions(latest);
  if (!merged.size || !ours.size) return true;
  for (const owner of before.keys()) if (!ours.has(owner)) merged.delete(owner);
  const winner = local.declaredBy?.at(-1);
  const previous = base?.declaredBy?.at(-1);
  for (const [owner, settings] of ours) {
    const changed = !isDeepStrictEqual(before.get(owner), settings);
    const promoted = owner === winner && previous && winner !== previous && ours.has(previous);
    if (!changed && !promoted) continue;
    if (owner === winner) merged.delete(owner);
    merged.set(owner, settings);
  }
  return replaceDefinitions(target, merged);
}

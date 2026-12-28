import { existsSync } from "node:fs";
import { logSkipped } from "../core/logger.js";
import { expandHome } from "../utils.js";
import { getAdapter } from "./adapters.js";
import { readMcpJsonStrict } from "./mcp.js";
import { MCPM_PREFIX } from "./mcpm-hygiene.js";

/** One agent config file that can hold MCP entries. */
export interface ManagedConfig {
  name: string;
  mcpConfig?: string;
  mcpKey?: string;
  mcpFormat?: string;
}

/** The entry names in one config file, project entries included. Throws if the file cannot be read. */
function entryNames(config: ManagedConfig, path: string): string[] {
  const key = config.mcpKey ?? "mcpServers";
  const adapter = getAdapter(config as Parameters<typeof getAdapter>[0]);
  if (config.mcpFormat === "yaml") return adapter.discoverServers(path, key).map((server) => server.name);
  if (config.mcpFormat === "toml") return Object.keys(adapter.readEntries(path, key));
  // The adapters read a broken JSON file as empty; the strict read throws instead.
  const json = readMcpJsonStrict(path) as { projects?: Record<string, Record<string, unknown> | undefined> };
  const projectNames = Object.values(json.projects ?? {}).flatMap((project) => Object.keys(project?.[key] ?? {}));
  return [...Object.keys(adapter.readEntries(path, key)), ...projectNames];
}

/**
 * Drop each managed name that state no longer holds and no config file still has.
 * A name stays managed while an entry is left to prune. After that, a server a
 * person adds by hand under the same name is theirs.
 *
 * Changes `managedNames` in place. A config that cannot be read releases nothing.
 */
export function releaseGoneNames(
  managedNames: Set<string>,
  stateNames: ReadonlySet<string>,
  configs: readonly ManagedConfig[],
): void {
  const gone = new Set([...managedNames].filter((name) => !stateNames.has(name)));
  for (const config of configs) {
    if (gone.size === 0) return;
    if (!config.mcpConfig) continue;
    const path = expandHome(config.mcpConfig);
    if (!existsSync(path)) continue;
    try {
      for (const entry of entryNames(config, path)) {
        gone.delete(entry);
        if (entry.startsWith(MCPM_PREFIX)) gone.delete(entry.slice(MCPM_PREFIX.length));
      }
    } catch (error) {
      logSkipped("mcp/managed-names/read", error);
      return;
    }
  }
  for (const name of gone) managedNames.delete(name);
}

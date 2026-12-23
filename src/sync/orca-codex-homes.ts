import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentConfig, McpServer } from "../types.js";
import { expandHome } from "../utils.js";

const ORCA_DIR = "~/Library/Application Support/orca";

/** Orca owns these homes. Sync can use existing directories without creating an account. */
export function getOrcaCodexHomes(): Array<{ path: string; label: string }> {
  const orca = expandHome(ORCA_DIR);
  const runtime = join(orca, "codex-runtime-home", "home");
  const accounts = join(orca, "codex-accounts");
  const homes = [];
  if (lstatSync(runtime, { throwIfNoEntry: false })?.isDirectory()) {
    homes.push({ path: runtime, label: "codex (Orca runtime)" });
  }
  if (!lstatSync(accounts, { throwIfNoEntry: false })?.isDirectory()) return homes;
  const entries = readdirSync(accounts, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(accounts, entry.name, "home");
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      homes.push({ path, label: `codex (Orca account ${entry.name})` });
    }
  }
  return homes;
}

export function getOrcaMcpHomes(agents: readonly AgentConfig[], userDataPath?: string) {
  if (!agents.some((agent) => agent.name === "codex" && agent.detected)) return [];
  // MCP sync writes only under the standard Orca data directory.
  if (userDataPath && resolve(userDataPath) !== expandHome(ORCA_DIR)) return [];
  return getOrcaCodexHomes();
}

/** Read only the names and URL transport flags from Orca's registrations. */
export function readOrcaBotTools(
  userDataPath = expandHome(ORCA_DIR),
): { names: Set<string>; urlNames: Set<string> } | undefined {
  try {
    const path = join(userDataPath, "mcp-servers", ".orca", "bot-tools.json");
    const { servers } = JSON.parse(readFileSync(path, "utf-8"));
    if (!Array.isArray(servers) || !servers.every((server) => typeof server?.name === "string")) return undefined;
    return {
      names: new Set(servers.map(({ name }) => name)),
      urlNames: new Set(servers.filter(({ url }) => typeof url === "string").map(({ name }) => name)),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { names: new Set(), urlNames: new Set() };
    return undefined;
  }
}

export function selectOrcaMcpServers(servers: readonly McpServer[], urlNames: ReadonlySet<string>) {
  const skippedServers = new Map<string, McpServer>();
  const eligible = servers.filter((server) => {
    if (server.url || !urlNames.has(server.name)) return true;
    skippedServers.set(server.name, server);
    return false;
  });
  return { eligible, skippedServers };
}

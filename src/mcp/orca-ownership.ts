import { getStateServers } from "../agentfile.js";
import { getOrcaMcpHomes, readOrcaBotTools, selectOrcaMcpServers } from "../sync/orca-codex-homes.js";
import type { AgentBrewState } from "../types.js";
import { isValidMcpServer } from "./mcp-validation.js";
import { isQuarantined } from "./quarantine.js";

export function findOrcaMcpDuplicates(state: AgentBrewState, userDataPath: string): string[] | null {
  const tools = readOrcaBotTools(userDataPath);
  if (!tools) return null;
  if (tools.names.size === 0) return [];
  try {
    if (getOrcaMcpHomes(state.agents, userDataPath).length === 0) return [];
  } catch {
    return null;
  }
  const active = getStateServers(state).filter((server) => isValidMcpServer(server) && !isQuarantined(server));
  const { eligible } = selectOrcaMcpServers(active, tools.urlNames);
  const managedNames = new Set(eligible.map(({ name }) => name));
  return [...tools.names].filter((name) => managedNames.has(name)).sort();
}

export function orcaMcpWarningLines(duplicates: string[] | null): string[] {
  if (duplicates === null) {
    return ["Check Orca's Codex homes and validate bot-tools.json, then rerun agentbrew status --ci."];
  }
  if (duplicates.length === 0) return [];
  const names = duplicates.map((name) => JSON.stringify(name)).join(", ");
  const lines = [`Duplicate server names: ${names}. Keep one owner per server.`];
  if (duplicates.includes("memory")) lines.push("Keep Agentbrew as the shared memory source.");
  lines.push("Rerun agentbrew status --ci after reviewing the two registrations.");
  return lines;
}

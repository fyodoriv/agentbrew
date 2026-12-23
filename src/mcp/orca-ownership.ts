import { getStateServers } from "../agentfile.js";
import { readOrcaToolNames } from "../sync/orca-codex-homes.js";
import type { AgentBrewState } from "../types.js";

export function findOrcaMcpDuplicates(state: AgentBrewState, userDataPath: string): string[] | null {
  const orcaNames = readOrcaToolNames(userDataPath);
  if (!orcaNames) return null;
  const managedNames = new Set(getStateServers(state).map(({ name }) => name));
  return [...orcaNames].filter((name) => managedNames.has(name)).sort();
}

export function orcaMcpWarningLines(duplicates: string[] | null): string[] {
  if (duplicates === null) {
    return ["Check that bot-tools.json is readable and valid, then rerun agentbrew status --ci."];
  }
  if (duplicates.length === 0) return [];
  const names = duplicates.map((name) => JSON.stringify(name)).join(", ");
  const lines = [`Duplicate server names: ${names}. Keep one owner per server.`];
  if (duplicates.includes("memory")) lines.push("Keep Agentbrew as the shared memory source.");
  lines.push("Rerun agentbrew status --ci after reviewing the two registrations.");
  return lines;
}

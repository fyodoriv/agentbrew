import { join } from "node:path";
import { getServers, readTomlStrict } from "../mcp/mcp.js";
import { getOrcaCodexHomes } from "../sync/orca-codex-homes.js";
import { AGENT_DEFINITIONS } from "../types.js";
import { expandHome } from "../utils.js";
import { MEMORY_LEGACY_TOOL_NAMES, MEMORY_MANAGED_SERVER_NAME, MEMORY_MCP_URL } from "./constants.js";

/** Return only missing rules. Codex applies its deny list after its allow list. */
export function missingMemoryToolRules(entry: Record<string, unknown>): Record<string, string[]> {
  const allowed: readonly string[] | undefined = Array.isArray(entry.enabled_tools) ? entry.enabled_tools : undefined;
  const denied: readonly string[] = Array.isArray(entry.disabled_tools) ? entry.disabled_tools : [];
  const aliases = Object.entries(MEMORY_LEGACY_TOOL_NAMES);
  const deny = aliases.filter(([name, old]) => denied.includes(old) && !denied.includes(name));
  const allow = aliases.filter(
    ([name, old]) =>
      allowed?.includes(old) && !allowed.includes(name) && !denied.includes(old) && !denied.includes(name),
  );
  return {
    ...(deny.length > 0 ? { disabled_tools: [...denied, ...deny.map(([name]) => name)] } : {}),
    ...(allow.length > 0 && allowed ? { enabled_tools: [...allowed, ...allow.map(([name]) => name)] } : {}),
  };
}

/** Check the saved client rules before the old job can be replaced. */
export function codexMemoryToolPolicyBlock(): string | undefined {
  try {
    const codex = AGENT_DEFINITIONS.find(({ name }) => name === "codex")?.mcpConfig;
    const paths = new Set(getOrcaCodexHomes().map(({ path }) => join(path, "config.toml")));
    if (codex) paths.add(expandHome(codex));
    if (process.env.CODEX_HOME) paths.add(join(expandHome(process.env.CODEX_HOME), "config.toml"));
    for (const path of paths) {
      const entries = getServers(readTomlStrict(path), "mcp_servers") as Record<string, Record<string, unknown>>;
      const needsUpdate = Object.entries(entries).some(
        ([name, entry]) =>
          (entry.url === MEMORY_MCP_URL || name === `mcpm_${MEMORY_MANAGED_SERVER_NAME}`) &&
          entry.enabled !== false &&
          Object.keys(missingMemoryToolRules(entry)).length > 0,
      );
      if (needsUpdate) {
        return "Codex memory tool rules need both names before upgrading. Let sync update the managed entry, or mirror the rules in a custom entry. Restart Codex, then run agentbrew sync again.";
      }
    }
  } catch {
    return "Codex memory tool rules could not be read. Fix the Codex config before running agentbrew sync again.";
  }
  return undefined;
}

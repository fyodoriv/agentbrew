import { homedir } from "node:os";
import { join } from "node:path";
import { getServers, readTomlStrict } from "../mcp/mcp.js";
import { getOrcaCodexHomes } from "../sync/orca-codex-homes.js";
import { expandHome } from "../utils.js";
import { MEMORY_LEGACY_TOOL_NAMES, MEMORY_MANAGED_SERVER_NAME, MEMORY_MCP_URL } from "./constants.js";

// Codex's approval checks are cumulative in this order: none, unsafe calls,
// all non-read-only calls, and every call.
const APPROVAL_RANK = { approve: 0, auto: 1, writes: 2, prompt: 3 } as const;
type ApprovalMode = keyof typeof APPROVAL_RANK;

function toolTable(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function approvalMode(value: unknown): ApprovalMode | undefined {
  return typeof value === "string" && Object.hasOwn(APPROVAL_RANK, value) ? (value as ApprovalMode) : undefined;
}

function missingMemoryToolApprovals(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  const tools = toolTable(entry.tools);
  if (!tools) return undefined;
  const inherited = approvalMode(entry.default_tools_approval_mode) ?? "auto";
  const updates: Record<string, unknown> = {};
  for (const [name, old] of Object.entries(MEMORY_LEGACY_TOOL_NAMES)) {
    const previous = approvalMode(toolTable(tools[old])?.approval_mode);
    if (!previous || previous === "approve") continue;
    const currentTool = toolTable(tools[name]);
    const current = approvalMode(currentTool?.approval_mode);
    if (current === previous || APPROVAL_RANK[previous] < APPROVAL_RANK[current ?? inherited]) continue;
    updates[name] = { ...currentTool, approval_mode: previous };
  }
  return Object.keys(updates).length > 0 ? { ...tools, ...updates } : undefined;
}

/** Return only missing rules. Codex applies its deny list after its allow list. */
export function missingMemoryToolRules(entry: Record<string, unknown>): Record<string, unknown> {
  const allowed: readonly string[] | undefined = Array.isArray(entry.enabled_tools) ? entry.enabled_tools : undefined;
  const denied: readonly string[] = Array.isArray(entry.disabled_tools) ? entry.disabled_tools : [];
  const aliases = Object.entries(MEMORY_LEGACY_TOOL_NAMES);
  const deny = aliases.filter(([name, old]) => denied.includes(old) && !denied.includes(name));
  const allow = aliases.filter(
    ([name, old]) =>
      allowed?.includes(old) && !allowed.includes(name) && !denied.includes(old) && !denied.includes(name),
  );
  const tools = missingMemoryToolApprovals(entry);
  return {
    ...(deny.length > 0 ? { disabled_tools: [...denied, ...deny.map(([name]) => name)] } : {}),
    ...(allow.length > 0 && allowed ? { enabled_tools: [...allowed, ...allow.map(([name]) => name)] } : {}),
    ...(tools ? { tools } : {}),
  };
}

/** Check the saved client rules before the old job can be replaced. */
export function codexMemoryToolPolicyBlock(): string | undefined {
  try {
    const paths = new Set(getOrcaCodexHomes().map(({ path }) => join(path, "config.toml")));
    paths.add(join(homedir(), ".codex", "config.toml"));
    if (process.env.CODEX_HOME) paths.add(join(expandHome(process.env.CODEX_HOME), "config.toml"));
    for (const path of paths) {
      const entries = getServers(readTomlStrict(path), "mcp_servers") as Record<string, Record<string, unknown>>;
      for (const [name, entry] of Object.entries(entries)) {
        const stdio =
          Array.isArray(entry.args) &&
          entry.args.some((arg: unknown) => typeof arg === "string" && /^mcp-memory-service(?:\[|==)/u.test(arg));
        if (
          entry.enabled === false ||
          (!stdio && entry.url !== MEMORY_MCP_URL && name !== `mcpm_${MEMORY_MANAGED_SERVER_NAME}`)
        )
          continue;
        const fields = Object.keys(missingMemoryToolRules(entry));
        if (fields.length > 0) {
          return `Codex memory tool rules need both names before upgrading: mcp_servers.${name} (${fields.join(", ")}). Mirror the rules, restart Codex, then run agentbrew memory upgrade.`;
        }
      }
    }
  } catch {
    return "Codex memory tool rules could not be read. Fix the Codex config before running agentbrew sync again.";
  }
  return undefined;
}

import { readFileSync } from "node:fs";
import { mergeAgentfiles, parseAgentfile, resolveAgentfileMcp } from "../agentfile.js";
import { getAdapter } from "../mcp/adapters.js";
import { requiresNativeHttpTransport, syncWithAdapter } from "../sync/mcp-sync.js";

const targets = {
  claude: ["claude-code", "json", "mcpServers", ".claude.json"],
  codex: ["codex", "toml", "mcp_servers", ".codex/config.toml"],
  "opencode-json": ["opencode", "opencode", "mcp", ".config/opencode/opencode.json"],
  "opencode-jsonc": ["opencode", "opencode", "mcp", ".config/opencode/opencode.jsonc"],
} as const;

const client = process.argv[2];
if (!Object.hasOwn(targets, client) || readFileSync(".mcp-writer-fixture", "utf8") !== "M13 scratch fixture\n") {
  throw new Error("Expected a writer fixture home and a supported client");
}

const [name, mcpFormat, mcpKey, path] = targets[client as keyof typeof targets];
const merged = mergeAgentfiles(["Agentfile.yaml", "overlay.Agentfile.yaml"]);
const servers = resolveAgentfileMcp(parseAgentfile(merged));
if (servers.length !== 1 || servers[0].transport || !requiresNativeHttpTransport(servers[0])) {
  throw new Error("Expected one native HTTPS server from the overlay");
}

const result = syncWithAdapter(getAdapter({ name, mcpFormat }), path, servers, name, { mcpKey });
if (result.error || result.added !== 1 || result.updated !== 0 || result.pruned !== 0) {
  // The path and underlying error are useful in the private harness log only.
  throw new Error(`Expected one server addition: ${JSON.stringify(result)}`);
}

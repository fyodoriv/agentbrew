import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseToml } from "@iarna/toml";
import yaml from "js-yaml";
import { sync as writeFileSync } from "write-file-atomic";
import { ConfigError, errorMessage } from "../core/errors.js";
import { readJsonFileStrict } from "../core/json-strict-read.js";
import { commentsIn, existingText, jsonTextFor } from "../core/json-text-edit.js";
import { logSkipped } from "../core/logger.js";
import type { McpJsonConfig, McpServer, McpServerEntry } from "../types.js";
import { parseJsonc } from "../utils.js";

/**
 * Goose extension entry in config.yaml.
 *
 * Internal-only after the `delete-dead-goose-toml-adapters` follow-up to
 * slice 4a of `delegate-mcp-to-mcpm`: `GooseAdapter` was the only external
 * consumer of this shape, and it was deleted because goose is in
 * `MCP_INTERSECTION_AGENTS` and never reaches the native sync path.
 * `GooseConfig` (line below) still references it for the `extensions:`
 * record `discoverMcpServers` reads during `agentbrew import`, so the
 * interface stays — just no longer exported.
 */
interface GooseExtension {
  name?: string;
  type?: string;
  cmd?: string;
  args?: string[];
  envs?: Record<string, string>;
  enabled?: boolean;
  timeout?: number;
  description?: string;
  bundled?: boolean;
  display_name?: string;
}

export interface GooseConfig {
  extensions?: Record<string, GooseExtension>;
  [key: string]: unknown;
}

export function readMcpJson(path: string): McpJsonConfig {
  if (!existsSync(path)) return {};
  try {
    return parseJsonc<McpJsonConfig>(readFileSync(path, "utf-8"));
  } catch (e) {
    logSkipped("mcp/mcp/readFileSync", e);
    return {};
  }
}

/** Read for write paths: a parse error throws a ConfigError naming the file.
 *  `readMcpJson` returns `{}` on error, which a round-trip would write back over the file. */
export function readMcpJsonStrict(path: string): McpJsonConfig {
  const parsed = readJsonFileStrict(path, { allowComments: true });
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as McpJsonConfig) : {};
}

export function reportMcpConfigReadFailure(context: string, error: unknown): void {
  if (error instanceof ConfigError) {
    console.warn(errorMessage(error));
  } else {
    logSkipped(context, error);
  }
}

export function writeMcpJson(path: string, config: McpJsonConfig): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const original = existingText(path);
    const next = jsonTextFor(original, config);
    if (original !== undefined) keepCopyIfCommentsGo(path, original, next);
    writeFileSync(path, next, "utf-8");
  } catch (error) {
    throw new Error(`Failed to write MCP config to ${path}: ${errorMessage(error)}`);
  }
}

/**
 * A comment inside a removed or replaced value cannot stay in the file. Save
 * the old text beside it and say where. The copy keeps the file's mode,
 * because a config can hold tokens. An earlier copy is never overwritten.
 */
function keepCopyIfCommentsGo(path: string, original: string, next: string): void {
  const kept = commentsIn(next);
  const lost = commentsIn(original).filter((comment) => {
    const index = kept.indexOf(comment);
    if (index >= 0) kept.splice(index, 1);
    return index < 0;
  });
  if (lost.length === 0) return;
  const first = `${path}.before-sync`;
  const copy = existsSync(first) && readFileSync(first, "utf-8") !== original ? `${first}-${Date.now()}` : first;
  writeFileSync(copy, original, { encoding: "utf-8", mode: statSync(path).mode & 0o777 });
  console.warn(`Some comments in ${path} could not stay. The old text is in ${copy}`);
}

/** Read the servers record from a config object using a configurable key. */
export function getServers(
  config: McpJsonConfig | Record<string, unknown>,
  mcpKey = "mcpServers",
): Record<string, McpServerEntry> {
  const raw = config as Record<string, unknown>;
  return (raw[mcpKey] as Record<string, McpServerEntry>) ?? {};
}

/** Write the servers record into a config object using a configurable key. */
export function setServers(
  config: McpJsonConfig | Record<string, unknown>,
  servers: Record<string, McpServerEntry>,
  mcpKey = "mcpServers",
): void {
  const raw = config as Record<string, unknown>;
  raw[mcpKey] = servers;
}

export function extractServersFromJson(
  config: McpJsonConfig | Record<string, unknown> | undefined,
  mcpKey = "mcpServers",
): McpServer[] {
  if (!config) return [];
  const servers = getServers(config, mcpKey);
  if (Object.keys(servers).length === 0) return [];

  return Object.entries(servers).map(([name, server]) => {
    const mcpServer: McpServer = {
      name,
      command: server.command ?? "",
      args: server.args ?? [],
      env: server.env ?? {},
      source: "discovered" as const,
    };
    if (server.url) mcpServer.url = server.url;
    if (server.headers && Object.keys(server.headers).length > 0) mcpServer.headers = server.headers;
    return mcpServer;
  });
}

export function readGooseYaml(path: string): GooseConfig {
  if (!existsSync(path)) return {};
  try {
    return (yaml.load(readFileSync(path, "utf-8")) as GooseConfig) ?? {};
  } catch (e) {
    logSkipped("mcp/mcp/readGooseYaml", e);
    return {};
  }
}

/**
 * Atomically rewrite a goose-style yaml config. The general MCP write path
 * for goose still goes through `mcpm client edit` (goose is in
 * `MCP_INTERSECTION_AGENTS`), so this writer is intentionally narrow — its
 * one live caller is `sweepOneYamlConfig` in `resilient-sweep.ts`, which
 * rewrites bare `${VAR}` placeholders to `${VAR:-}` after mcpm writes them.
 * Without this writer, goose's `extensions.<name>.envs.<KEY>: ${GITHUB_TOKEN}`
 * shape stays bare and crashes Devin's MCP loader on import.
 */
export function writeGooseYaml(path: string, config: GooseConfig): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, yaml.dump(config), "utf-8");
  } catch (error) {
    throw new Error(`Failed to write goose yaml to ${path}: ${errorMessage(error)}`);
  }
}

export function extractServersFromGoose(config: GooseConfig): McpServer[] {
  const extensions = config.extensions;
  if (!extensions) return [];

  return Object.entries(extensions)
    .filter(([, ext]) => ext.type === "stdio" && ext.cmd)
    .map(([name, ext]) => {
      const parts = (ext.cmd ?? "").split(/\s+/);
      const command = parts[0];
      const cmdArgs = [...parts.slice(1), ...(ext.args ?? [])];
      return {
        name,
        command,
        args: cmdArgs,
        env: ext.envs ?? {},
        source: "discovered" as const,
      };
    });
}

export interface TomlConfig {
  [key: string]: unknown;
}

export function readToml(path: string): TomlConfig {
  if (!existsSync(path)) return {};
  try {
    return parseToml(readFileSync(path, "utf-8")) as TomlConfig;
  } catch (e) {
    logSkipped("mcp/mcp/parseToml", e);
    return {};
  }
}

/** Read for write paths: a parse error must abort the write. `readToml`
 *  returns `{}` on error, which a round-trip would write back over the file. */
export function readTomlStrict(path: string): TomlConfig {
  if (!existsSync(path)) return {};
  return parseToml(readFileSync(path, "utf-8")) as TomlConfig;
}

/** Codex remote-server fields (`[mcp_servers.<name>]`), mapped back to the
 *  canonical `headers` shape so import round-trips what `TomlAdapter` writes. */
/** Codex accepts a name or a `{ name, source }` table. */
export type CodexEnvVar = string | { name: string };

export const envVarName = (item: CodexEnvVar): string => (typeof item === "string" ? item : item.name);

interface TomlServerEntry extends McpServerEntry {
  env_vars?: CodexEnvVar[];
  http_headers?: Record<string, string>;
  env_http_headers?: Record<string, string>;
  bearer_token_env_var?: string;
}

function codexHeaders(server: TomlServerEntry): Record<string, string> {
  const headers: Record<string, string> = { ...server.headers, ...server.http_headers };
  for (const [header, envVar] of Object.entries(server.env_http_headers ?? {})) {
    headers[header] = `\${${envVar}}`;
  }
  if (server.bearer_token_env_var) headers.Authorization = `Bearer \${${server.bearer_token_env_var}}`;
  return headers;
}

export function extractServersFromToml(config: TomlConfig, mcpKey = "mcpServers"): McpServer[] {
  const servers = config[mcpKey] as Record<string, TomlServerEntry> | undefined;
  if (!servers || typeof servers !== "object") return [];

  return Object.entries(servers).map(([name, server]) => {
    const forwarded = Array.isArray(server.env_vars) ? server.env_vars.map(envVarName) : [];
    const env = Object.fromEntries(forwarded.map((key) => [key, `\${${key}}`]));
    const mcpServer: McpServer = {
      name,
      command: server.command ?? "",
      args: server.args ?? [],
      env: { ...env, ...server.env },
      source: "discovered" as const,
    };
    if (server.url) mcpServer.url = server.url;
    const headers = codexHeaders(server);
    if (Object.keys(headers).length > 0) mcpServer.headers = headers;
    return mcpServer;
  });
}

// `discoverMcpServers` (and its `readServersFromAgent` helper) moved to
// `./adapters.ts` so the `mcpFormat` dispatch lives in exactly one place —
// the `getAdapter` factory. It is re-exported from there for the existing
// consumers of `./mcp.js`.
export { discoverMcpServers } from "./adapters.js";

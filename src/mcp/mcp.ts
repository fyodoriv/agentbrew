import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "@iarna/toml";
import yaml from "js-yaml";
import { sync as writeFileSync } from "write-file-atomic";
import { withConfigLock } from "../core/codex-config-lock.js";
import { ConfigError, errorMessage } from "../core/errors.js";
import { readJsonFileStrict } from "../core/json-strict-read.js";
import { commentsIn, existingText, jsonTextFor } from "../core/json-text-edit.js";
import { logSkipped } from "../core/logger.js";
import { matchesYaml } from "../core/yaml-text-edit.js";
import type { McpJsonConfig, McpServer, McpServerEntry } from "../types.js";
import { parseJsonc } from "../utils.js";
import type { SweepGate } from "./catalog-pin-sweep.js";
import { makeResilient } from "./env-vars.js";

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

/** A sweep must read the same document it edits. Preview never creates a lock file. */
export function withMcpPruneLock<T>(
  path: string,
  options: { prune?: boolean; dryRun?: boolean; mayRewrite?: SweepGate },
  sweep: () => T,
): T {
  if ((!options.prune && !options.mayRewrite) || options.dryRun || !existsSync(path)) return sweep();
  return withConfigLock(path, sweep, "MCP settings", 3000);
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

/** True for an app entry, or a source entry, that names the SSE form. */
export function isSseEntry(entry: object): boolean {
  const { type, transport } = entry as { type?: unknown; transport?: unknown };
  return type === "sse" || transport === "sse";
}

export function extractServersFromJson(
  config: McpJsonConfig | Record<string, unknown> | undefined,
  mcpKey = "mcpServers",
  agentName?: string,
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
    if (agentName === "gemini-cli" && server.httpUrl) {
      mcpServer.url = server.httpUrl;
    } else if (server.url) {
      mcpServer.url = server.url;
      if (agentName === "gemini-cli" || isSseEntry(server)) mcpServer.transport = "sse";
    }
    if (server.headers && Object.keys(server.headers).length > 0) mcpServer.headers = server.headers;
    return mcpServer;
  });
}

export function readGooseYaml(path: string, strict = false): GooseConfig {
  if (!existsSync(path)) return {};
  try {
    const config = yaml.load(readFileSync(path, "utf-8")) ?? {};
    if (strict && (typeof config !== "object" || Array.isArray(config))) throw new Error("Expected a YAML mapping");
    const { extensions } = config as GooseConfig;
    if (
      strict &&
      extensions !== undefined &&
      (!extensions || typeof extensions !== "object" || Array.isArray(extensions))
    ) {
      throw new Error("Expected an extensions mapping");
    }
    return config as GooseConfig;
  } catch (e) {
    if (strict) throw new ConfigError(path, "Cannot read Goose extensions. The file was left unchanged.", { cause: e });
    logSkipped("mcp/mcp/readGooseYaml", e);
    return {};
  }
}

/** Use scalar source ranges so comments and unrelated placeholders survive the sweep. */
function repairGooseText(text: string, config: GooseConfig): string {
  const starts: number[] = [];
  const sections = new Map<unknown, [number, number]>();
  const scalars: [number, number, string][] = [];
  const raw = yaml.load(text, {
    listener(event, state) {
      if (event === "open") {
        starts.push(state.position);
        return;
      }
      const start = starts.pop() ?? 0;
      if (state.kind === "mapping") sections.set(state.result, [start, state.position]);
      if (state.kind === "scalar" && typeof state.result === "string" && state.result.includes("${")) {
        scalars.push([start, state.position, state.result]);
      }
    },
  }) as GooseConfig;
  const changed = Object.entries(raw).flatMap(([key, value]) => {
    // A kept extension can share this section with a repaired one.
    if (key === "extensions" && raw.extensions) {
      return Object.entries(raw.extensions).flatMap(([name, entry]) => {
        const span = sections.get(entry);
        return span && !isDeepStrictEqual(entry, config.extensions?.[name]) ? [span] : [];
      });
    }
    const span = sections.get(value);
    return span && !isDeepStrictEqual(value, config[key]) ? [span] : [];
  });
  for (const [start, end, value] of scalars.reverse()) {
    if (!changed.some(([from, to]) => from <= start && end <= to)) continue;
    const offset = text.lastIndexOf(value, end - value.length);
    if (offset >= start) text = text.slice(0, offset) + makeResilient(value) + text.slice(offset + value.length);
  }
  if (!matchesYaml(text, config)) throw new Error("Cannot safely edit Goose placeholders");
  return text;
}

/** The resilient sweep edits existing placeholders without rewriting the rest of the YAML. */
export function writeGoosePlaceholders(path: string, config: GooseConfig): void {
  writeFileSync(path, repairGooseText(readFileSync(path, "utf-8"), config), "utf-8");
}

/** Keep blank lines and standalone comments around block-style extension entries. */
function removeGooseBlocks(text: string, kept: Record<string, GooseExtension>): string | undefined {
  const lines = text.split(/(?<=\n)/);
  const header = lines.findIndex((line) => /^extensions:\s*(?:#.*)?$/.test(line.trimEnd()));
  if (header < 0) return;
  let indent: number | undefined;
  let removing = false;
  for (let i = header + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:#|$)/.test(line)) continue;
    const spaces = line.length - line.trimStart().length;
    if (!spaces) break;
    indent ??= spaces;
    if (spaces === indent) {
      const key = /^\s*(['"]?)([\w.-]+)\1\s*:/.exec(line);
      if (!key) return;
      removing = !Object.hasOwn(kept, key[2]);
    }
    if (removing) lines[i] = "";
  }
  if (!Object.keys(kept).length) lines[header] = lines[header].replace("extensions:", "extensions: {}");
  return lines.join("");
}

function checkedGooseEdit(text: string, config: GooseConfig): string | undefined {
  if (!config.extensions) return;
  const next = removeGooseBlocks(text, config.extensions);
  if (!next) return;
  try {
    if (matchesYaml(next, config)) return next;
  } catch {
    // A removed anchor can leave an alias without a target. Use the parsed settings instead.
  }
}

/** Keep comments on simple removals. Warn once if rewriting loses comments. */
export function writeGooseYaml(path: string, config: GooseConfig): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const original = existingText(path);
    const comments = original?.match(/(?:^|\s)#/g)?.length ?? 0;
    const edited = original && comments ? checkedGooseEdit(original, config) : undefined;
    const next = edited ?? yaml.dump(config);
    writeFileSync(path, next, "utf-8");
    if (comments && (!edited || comments > (edited.match(/(?:^|\s)#/g)?.length ?? 0))) {
      console.warn(`Rewriting Goose settings in ${path} removed comments.`);
    }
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
  try {
    return parseToml(readFileSync(path, "utf-8")) as TomlConfig;
  } catch (cause) {
    throw new ConfigError(path, "Cannot read TOML. The file was left unchanged.", { cause });
  }
}

/** Codex accepts a name or a `{ name, source }` table. */
export type CodexEnvVar = string | { name: string };

export const envVarName = (item: CodexEnvVar): string => (typeof item === "string" ? item : item.name);

/** Codex remote-server fields (`[mcp_servers.<name>]`), mapped back to the
 *  canonical `headers` shape so import round-trips what `TomlAdapter` writes. */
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

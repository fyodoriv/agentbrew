// Pattern: Adapter (Gamma et al. 1994, Design Patterns). See VISION.md "Pattern conformance index".
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml } from "@iarna/toml";
import { sync as writeFileSync } from "write-file-atomic";
import { withCodexConfigLock, withConfigLock } from "../core/codex-config-lock.js";
import { sseMcpFields } from "../core/mcp-agent-map.js";
import { contentHash } from "../manifest.js";
import { missingMemoryToolRules } from "../memory/codex-tool-policy.js";
import { MEMORY_MCP_URL } from "../memory/constants.js";
import { isManagedMemoryServer } from "../memory/enable.js";
import type { AgentConfig, CodexHeaderReceipts, McpFormatAdapter, McpServer, McpServerEntry } from "../types.js";
import { expandHome } from "../utils.js";
import { codexHeaderField, isSameNameReference } from "./direct-setup.js";
import { applyEntryUpdate, containsPlaceholder, convertArgs, convertEnvVars } from "./env-vars.js";
import {
  type CodexEnvVar,
  envVarName,
  extractServersFromGoose,
  extractServersFromJson,
  extractServersFromToml,
  getServers,
  readGooseYaml,
  readMcpJson,
  readMcpJsonStrict,
  readToml,
  readTomlStrict,
  setServers,
  writeGooseYaml,
  writeMcpJson,
} from "./mcp.js";
import { editTomlServers, readTomlHeaderReceipts, writeTomlHeaderReceipts } from "./toml-server-edits.js";

// Slice 4b of `delegate-mcp-to-mcpm`: the `claude mcp add-json` /
// `claude mcp remove` CLI bridge (`ClaudeAdapter.syncViaCli`,
// `ClaudeAdapter.removeServer`) is gone — claude-code is filtered out
// of `getMcpTargetAgents` (slice 4a) so the bridge code is unreachable.
// `CLAUDE_CLI_TIMEOUT_MS` and the `node:child_process` import went with it.
//
// goose (yaml) and codex (toml) are in `MCP_INTERSECTION_AGENTS`, so their
// stdio servers go through mcpm. The remote-HTTPS carve-out in
// `syncMcpServers` still writes natively to every intersection client:
// Goose supports guarded removal, but no native installation.

// McpFormatAdapter is defined in types.ts — import it from there directly.
type JsonEntry = Record<string, unknown>;

function assertEntriesUnchanged(
  configPath: string,
  current: Record<string, unknown>,
  names: Iterable<string>,
  before: ReadonlyMap<string, JsonEntry | undefined>,
): void {
  for (const name of names) {
    if (!isDeepStrictEqual(current[name], before.get(name))) {
      throw new Error(`Kept "${name}" in ${configPath} because it changed during sync.`);
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function desiredKeysMatch(existingValue: unknown, desiredValue: unknown): boolean {
  const existing = asRecord(existingValue);
  const desired = asRecord(desiredValue);
  return Object.keys(desired).every((key) => existing[key] === desired[key]);
}

/** URL-based servers (SSE/HTTP transport with optional auth headers). */
function toJsonRemoteEntry(server: McpServer, url: string, agentName: string): JsonEntry {
  const entry: JsonEntry = agentName === "gemini-cli" && server.transport !== "sse" ? { httpUrl: url } : { url };
  if (server.transport === "sse") {
    Object.assign(entry, sseMcpFields(agentName));
  } else if (agentName === "claude-code" || agentName === "claude-desktop" || agentName === "copilot") {
    // Claude and VS Code use an explicit transport type for HTTP servers.
    entry.type = "http";
  }
  if (server.headers && Object.keys(server.headers).length > 0) {
    entry.headers = convertEnvVars(server.headers, agentName);
  }
  if (Object.keys(server.env).length > 0) {
    const env = convertEnvVars(server.env, agentName);
    if (Object.keys(env).length > 0) entry.env = env;
  }
  return entry;
}

// ── JSON adapter ────────────────────────────────────────────────────────────

/**
 * Handles the standard JSON MCP config format used by Claude Code,
 * and most other agents — servers stored as a name-keyed map under a configurable
 * `mcpKey` (e.g. `mcpServers`).
 */
export class JsonAdapter implements McpFormatAdapter {
  constructor(private readonly discoveryAgent?: string) {}

  readEntries(configPath: string, mcpKey: string, strict = false): Record<string, Record<string, unknown>> {
    const config = strict ? readMcpJsonStrict(configPath) : readMcpJson(configPath);
    return getServers(config, mcpKey) as Record<string, Record<string, unknown>>;
  }

  writeEntries(
    configPath: string,
    entries: Record<string, JsonEntry>,
    mcpKey: string,
    before?: ReadonlyMap<string, JsonEntry | undefined>,
  ): void {
    withConfigLock(
      configPath,
      () => {
        const config = readMcpJsonStrict(configPath);
        const current = getServers(config, mcpKey);
        if (before) assertEntriesUnchanged(configPath, current, Object.keys(entries), before);
        setServers(config, { ...current, ...entries } as Record<string, McpServerEntry>, mcpKey);
        writeMcpJson(configPath, config);
      },
      "MCP settings",
      3000,
    );
  }

  toEntry(server: McpServer, agentName: string): Record<string, unknown> {
    if (server.url) return toJsonRemoteEntry(server, server.url, agentName);

    // stdio-based servers
    const entry: JsonEntry = { command: server.command };
    if (agentName === "copilot") entry.type = "stdio";
    if (server.args.length > 0) entry.args = convertArgs(server.args, agentName);
    if (Object.keys(server.env).length > 0) {
      const env = convertEnvVars(server.env, agentName);
      if (Object.keys(env).length > 0) entry.env = env;
    }
    return entry;
  }

  /** Compares only agentbrew-managed fields (command, args, env, url, headers).
   *  For nested objects (env, headers), only compares the keys present in `desired` —
   *  user-added keys in `existing` are ignored so they don't trigger spurious updates. */
  entriesMatch(existing: Record<string, unknown>, desired: Record<string, unknown>): boolean {
    if (existing.command !== desired.command) return false;
    if (JSON.stringify(existing.args) !== JSON.stringify(desired.args)) return false;
    if ((existing.url ?? undefined) !== (desired.url ?? undefined)) return false;
    if (existing.httpUrl !== desired.httpUrl) return false;
    if ("type" in desired && existing.type !== desired.type) return false;
    if ("transport" in desired && existing.transport !== desired.transport) return false;

    // Compare only agentbrew-managed env/header keys; user-added keys don't trigger updates.
    return desiredKeysMatch(existing.env, desired.env) && desiredKeysMatch(existing.headers, desired.headers);
  }

  /** Merges agentbrew-managed fields into existing entry, preserving user-added
   *  fields (e.g. autoApprove, description, disabled).  For nested objects like
   *  `env` and `headers`, user-added keys survive — agentbrew keys are applied on top. */
  applyUpdate(
    entries: Record<string, Record<string, unknown>>,
    serverName: string,
    entry: Record<string, unknown>,
  ): void {
    // Pre-merge headers before delegating to the shared env-merge helper.
    // Headers use a simple spread (incoming wins) rather than the placeholder-aware merge.
    if (entries[serverName]) {
      const existing = entries[serverName];
      if (
        entry.headers &&
        typeof entry.headers === "object" &&
        existing.headers &&
        typeof existing.headers === "object"
      ) {
        entry = {
          ...entry,
          headers: { ...(existing.headers as Record<string, unknown>), ...(entry.headers as Record<string, unknown>) },
        };
      }
      // A new address without SSE must not keep the SSE mark of the old one.
      if (existing.url !== entry.url) {
        for (const key of ["type", "transport"]) if (existing[key] === "sse" && !(key in entry)) delete existing[key];
      }
    }
    applyEntryUpdate(entries, serverName, entry);
  }

  isPrunable(_name: string, _entry: Record<string, unknown>): boolean {
    return true;
  }

  discoverServers(configPath: string, mcpKey: string): McpServer[] {
    const config = readMcpJson(configPath);
    return extractServersFromJson(config, mcpKey, this.discoveryAgent);
  }

  removeServer(
    configPath: string,
    serverName: string,
    mcpKey: string,
    mayRemove: (entry: JsonEntry) => boolean,
  ): boolean {
    return withConfigLock(
      configPath,
      () => {
        const config = readMcpJsonStrict(configPath);
        const servers = getServers(config, mcpKey);
        const entry = servers[serverName];
        if (!entry || !mayRemove(entry as JsonEntry)) return false;
        delete servers[serverName];
        setServers(config, servers, mcpKey);
        writeMcpJson(configPath, config);
        return true;
      },
      "MCP settings",
      3000,
    );
  }
}

// ── OpenCode adapter ────────────────────────────────────────────────────────

/**
 * opencode 1.14+ rejects the standard MCP stdio shape (`{command, args, env}`)
 * — its config schema requires `{ type: "local", command: [cmd, ...args] }`
 * with `environment` (not `env`), or `{ type: "remote", url, headers? }`. The
 * schema sets `additionalProperties: false`, so any stray `args`/`env`/scalar
 * `command` key from the old shape blocks opencode-serve from starting.
 *
 * This adapter only overrides the shape conversion (toEntry / entriesMatch /
 * applyUpdate / discoverServers); file I/O is inherited from JsonAdapter since
 * the opencode config file is still a JSON object keyed by server name under
 * `mcp`. See [agents.yaml] (`mcpFormat: opencode`) and the schema at
 * https://opencode.ai/config.json (`McpLocalConfig` / `McpRemoteConfig`).
 */
export class OpenCodeAdapter extends JsonAdapter {
  /** Keys agentbrew owns end-to-end — when applyUpdate runs, anything else on
   *  an existing entry that is NOT user-set metadata (`enabled`, `timeout`) is
   *  stripped, because opencode's schema is `additionalProperties: false`.
   *  applyUpdate then merges back the user's `environment`, `headers`, and
   *  (remote only) `oauth`. */
  private static readonly PRESERVED_USER_KEYS = new Set(["enabled", "timeout"]);

  /** One warning per URL server with env: {@link toEntry} drops that env,
   *  because opencode's remote schema has no `environment` field. Names the
   *  env keys only, never their values. */
  static droppedEnvWarnings(servers: readonly McpServer[]): string[] {
    return servers
      .filter((server) => server.url && Object.keys(server.env ?? {}).length > 0)
      .map(
        (server) =>
          `opencode: ${server.name} is a URL server, so its env (${Object.keys(server.env).join(", ")}) is not written; opencode remote servers take headers only.`,
      );
  }

  override toEntry(server: McpServer, agentName: string): Record<string, unknown> {
    if (server.url) {
      const entry: JsonEntry = { type: "remote", url: server.url };
      if (server.headers && Object.keys(server.headers).length > 0) {
        entry.headers = convertEnvVars(server.headers, agentName);
      }
      // Remote schema has additionalProperties:false and no `environment` field;
      // env on a URL server is dropped to keep the entry valid.
      return entry;
    }

    // stdio: collapse command + args into a single string array.
    const command = convertArgs([server.command, ...server.args], agentName);
    const entry: JsonEntry = { type: "local", command };
    if (Object.keys(server.env).length > 0) {
      const env = convertEnvVars(server.env, agentName);
      if (Object.keys(env).length > 0) entry.environment = env;
    }
    return entry;
  }

  override entriesMatch(existing: Record<string, unknown>, desired: Record<string, unknown>): boolean {
    if (existing.type !== desired.type) return false;
    if (JSON.stringify(existing.command) !== JSON.stringify(desired.command)) return false;
    if ((existing.url ?? undefined) !== (desired.url ?? undefined)) return false;

    if (!desiredKeysMatch(existing.environment, desired.environment)) return false;
    return desiredKeysMatch(existing.headers, desired.headers);
  }

  override applyUpdate(
    entries: Record<string, Record<string, unknown>>,
    serverName: string,
    entry: Record<string, unknown>,
  ): void {
    const existing = entries[serverName];
    if (!existing) {
      entries[serverName] = entry;
      return;
    }

    // Save the user's values before the strip below deletes them.
    const { environment, headers, oauth } = existing;

    // Strip legacy/extra keys from the existing entry — opencode's schema is
    // additionalProperties:false, so a leftover `args` or scalar `command` from
    // the old format would block opencode-serve. Preserve only the user-set
    // metadata keys (`enabled`, `timeout`).
    for (const key of Object.keys(existing)) {
      if (!OpenCodeAdapter.PRESERVED_USER_KEYS.has(key)) delete existing[key];
    }

    // Put the saved values back so the merge below can keep them. Only the
    // remote schema has `oauth`; applyEntryUpdate clears `environment` and
    // `headers` when the desired entry has none.
    if (isPlainRecord(environment)) existing.environment = environment;
    if (oauth !== undefined && entry.type === "remote") existing.oauth = oauth;
    if (isPlainRecord(headers) && isPlainRecord(entry.headers)) {
      // Same as JsonAdapter: user header keys stay, agentbrew keys win.
      entry = { ...entry, headers: { ...headers, ...entry.headers } };
    }

    // Merge environment with user-resolved-wins semantics (same as JsonAdapter
    // env merge, but on the `environment` field).
    applyEntryUpdate(entries, serverName, entry, "environment");
  }

  override discoverServers(configPath: string, mcpKey: string): McpServer[] {
    const config = readMcpJson(configPath);
    const servers = getServers(config, mcpKey) as Record<string, Record<string, unknown>>;
    if (Object.keys(servers).length === 0) return [];

    return Object.entries(servers).map(([name, raw]) => {
      const commandArray = Array.isArray(raw.command) ? (raw.command as string[]) : [];
      const [command = "", ...args] = commandArray;
      const environment = (raw.environment as Record<string, string> | undefined) ?? {};
      const headers = raw.headers as Record<string, string> | undefined;
      const url = typeof raw.url === "string" ? raw.url : undefined;
      const mcpServer: McpServer = {
        name,
        command,
        args,
        env: environment,
        source: "discovered" as const,
      };
      if (url) mcpServer.url = url;
      if (headers && Object.keys(headers).length > 0) mcpServer.headers = headers;
      return mcpServer;
    });
  }
}

// ── Yaml / Toml adapters (read-only) ────────────────────────────────────────

/** Goose installs through mcpm. Removal checks the complete YAML extension under the file lock. */
class YamlAdapter extends JsonAdapter {
  override discoverServers(configPath: string): McpServer[] {
    return extractServersFromGoose(readGooseYaml(configPath));
  }

  override readEntries(configPath: string, mcpKey: string): Record<string, JsonEntry> {
    return getServers(readGooseYaml(configPath, true), mcpKey) as Record<string, JsonEntry>;
  }

  override removeServer(
    configPath: string,
    name: string,
    key: string,
    mayRemove: (entry: JsonEntry) => boolean,
  ): boolean {
    return withConfigLock(
      configPath,
      () => {
        const config = readGooseYaml(configPath, true);
        const entries = getServers(config, key);
        if (!Object.hasOwn(entries, name) || !mayRemove(entries[name] as JsonEntry)) return false;
        delete entries[name];
        writeGooseYaml(configPath, config);
        return true;
      },
      "Goose settings",
      3000,
    );
  }

  override writeEntries(): never {
    throw new Error("YamlAdapter is read-only — write paths go through mcpm for goose-class agents");
  }
}

const CODEX_HEADER_FIELDS = ["http_headers", "env_http_headers"] as const;
const CODEX_REMOTE_FIELDS = [...CODEX_HEADER_FIELDS, "bearer_token_env_var"] as const;
const CODEX_REMOTE_DEFAULTS = ["startup_timeout_sec", "tool_timeout_sec", "required"] as const;

function missingCodexRemoteDefaults(existing: JsonEntry, desired: JsonEntry) {
  return CODEX_REMOTE_DEFAULTS.filter(
    (key) =>
      Object.hasOwn(desired, key) &&
      !Object.hasOwn(existing, key) &&
      (key !== "startup_timeout_sec" || !Object.hasOwn(existing, "startup_timeout_ms")),
  );
}

function codexAuthorizationChanged(existing: JsonEntry, desired: JsonEntry): boolean {
  if (existing.bearer_token_env_var !== desired.bearer_token_env_var) return true;
  return CODEX_HEADER_FIELDS.some((field) => {
    const before = asRecord(existing[field]);
    const after = asRecord(desired[field]);
    return [...Object.keys(before), ...Object.keys(after)].some(
      (name) => name.toLowerCase() === "authorization" && before[name] !== after[name],
    );
  });
}

function codexRemoteFieldsMatch(existing: JsonEntry, desired: JsonEntry): boolean {
  return (
    existing.url === desired.url &&
    existing.command === undefined &&
    (desired.url !== MEMORY_MCP_URL || Object.keys(missingMemoryToolRules(existing)).length === 0) &&
    missingCodexRemoteDefaults(existing, desired).length === 0 &&
    CODEX_HEADER_FIELDS.every((field) => desiredKeysMatch(existing[field], desired[field]))
  );
}

function codexManagesAuthorization(entry: JsonEntry): boolean {
  return (
    Object.hasOwn(entry, "bearer_token_env_var") ||
    CODEX_HEADER_FIELDS.some((field) =>
      Object.keys(asRecord(entry[field])).some((name) => name.toLowerCase() === "authorization"),
    )
  );
}

function codexManagedHeaderNames(desired: JsonEntry): Set<string> {
  const managedHeaders = new Set(
    CODEX_HEADER_FIELDS.flatMap((field) => Object.keys(asRecord(desired[field])).map((name) => name.toLowerCase())),
  );
  if (Object.hasOwn(desired, "bearer_token_env_var")) managedHeaders.add("authorization");
  return managedHeaders;
}

function mergeCodexRemoteHeaders(
  existing: JsonEntry,
  desired: JsonEntry,
  managedHeaders = codexManagedHeaderNames(desired),
): JsonEntry {
  const entry = { ...desired };
  for (const field of CODEX_HEADER_FIELDS) {
    const ownerHeaders = Object.entries(asRecord(existing[field])).filter(
      ([name]) => !managedHeaders.has(name.toLowerCase()),
    );
    if (ownerHeaders.length > 0) entry[field] = { ...Object.fromEntries(ownerHeaders), ...asRecord(desired[field]) };
  }
  if (!managedHeaders.has("authorization") && Object.hasOwn(existing, "bearer_token_env_var")) {
    entry.bearer_token_env_var = existing.bearer_token_env_var;
  }
  return entry;
}

function preserveCodexRemoteHeaders(existing: JsonEntry, desired: JsonEntry): JsonEntry {
  // Headers may contain credentials. Keep them on the same endpoint during another update.
  if (
    typeof desired.url !== "string" ||
    existing.url !== desired.url ||
    (codexRemoteFieldsMatch(existing, desired) && !codexManagesAuthorization(desired))
  ) {
    return desired;
  }
  return mergeCodexRemoteHeaders(existing, desired);
}

function assertCodexHelperUpdateAllowed(existing: JsonEntry, desired: JsonEntry): void {
  if (
    Object.hasOwn(existing, "http_headers_helper") &&
    (existing.url !== desired.url || codexAuthorizationChanged(existing, desired))
  ) {
    throw new Error("Codex MCP update refused to preserve native HTTP headers helper configuration.");
  }
}

function applyCodexEntryUpdate(entries: Record<string, JsonEntry>, serverName: string, entry: JsonEntry): void {
  const existing = entries[serverName];
  if (existing) {
    const missing = missingCodexRemoteDefaults(existing, entry);
    const memoryRules = entry.url === MEMORY_MCP_URL ? missingMemoryToolRules(existing) : {};
    entry = { ...entry, ...memoryRules };
    for (const key of CODEX_REMOTE_DEFAULTS) {
      if (!missing.includes(key)) delete entry[key];
    }
  }
  applyEntryUpdate(entries, serverName, entry);
  const updated = entries[serverName];
  for (const key of CODEX_REMOTE_FIELDS) {
    if (!(key in entry)) delete updated[key];
  }
}

function codexTrackedHeaderFields(entry: JsonEntry) {
  const fields = CODEX_HEADER_FIELDS.flatMap((field) =>
    Object.entries(asRecord(entry[field])).map(([name, value]) => ({
      field,
      name,
      fingerprint: contentHash(JSON.stringify([entry.url, value])),
    })),
  );
  const bearer = "bearer_token_env_var" as const;
  return [
    ...fields,
    ...(Object.hasOwn(entry, bearer)
      ? [{ field: bearer, name: "", fingerprint: contentHash(JSON.stringify([entry.url, entry[bearer]])) }]
      : []),
  ];
}

function codexHeaderKey(field: string, name: string): string {
  return name ? `${field}.${name}` : field;
}

function retireCodexHeaders(
  entry: JsonEntry,
  current: ReturnType<typeof codexTrackedHeaderFields>,
  previous: Record<string, string> | undefined,
  managedHeaders: ReadonlySet<string>,
): Set<string> {
  const uncertain = new Set<string>();
  for (const { field, name, fingerprint } of current) {
    if (managedHeaders.has(name.toLowerCase() || "authorization")) continue;
    const key = codexHeaderKey(field, name);
    if (previous?.[key] !== fingerprint) {
      uncertain.add(key);
    } else if (field === "bearer_token_env_var") {
      delete entry[field];
    } else {
      const headers = asRecord(entry[field]);
      delete headers[name];
      if (Object.keys(headers).length === 0) delete entry[field];
    }
  }
  return uncertain;
}

/** Plan the Codex write and the ownership evidence to retain after it succeeds. */
export function planCodexRemoteUpdate(
  existing: JsonEntry | undefined,
  desired: JsonEntry,
  previous: Record<string, string> | undefined,
) {
  const current = existing?.url === desired.url ? existing : undefined;
  const managedHeaders = codexManagedHeaderNames(desired);
  const entry = current ? mergeCodexRemoteHeaders(current, desired, managedHeaders) : { ...desired };
  const currentHeaders = codexTrackedHeaderFields(current ?? {});
  const uncertain = retireCodexHeaders(entry, currentHeaders, previous, managedHeaders);
  const before = new Map(
    currentHeaders.map(({ field, name, fingerprint }) => [codexHeaderKey(field, name), fingerprint]),
  );
  const receipt = Object.fromEntries(
    codexTrackedHeaderFields(desired).flatMap(({ field, name, fingerprint }) => {
      const key = codexHeaderKey(field, name);
      // An existing setting that already matched may have been written by the owner.
      return before.get(key) !== fingerprint || previous?.[key] === fingerprint ? [[key, fingerprint]] : [];
    }),
  );
  const entries: Record<string, JsonEntry> = existing ? { remote: { ...existing } } : {};
  applyCodexEntryUpdate(entries, "remote", entry);
  const updated = entries.remote;
  const changed = !isDeepStrictEqual(existing, updated);
  if (changed && existing) assertCodexHelperUpdateAllowed(existing, updated);
  return { updated: changed ? updated : undefined, receipt, uncertain };
}

/** Codex rejects `env`, `args`, and `bearer_token` next to `url`, and never
 *  expands `${VAR}` inside a header value, so each header maps to the one
 *  Codex field that can carry it. */
function toCodexRemoteEntry(server: McpServer, url: string): Record<string, unknown> {
  const entry: Record<string, unknown> = { url };
  if (isManagedMemoryServer(server)) {
    entry.startup_timeout_sec = 3;
    entry.tool_timeout_sec = 3;
    entry.required = false;
  }
  const httpHeaders: Record<string, string> = {};
  const envHttpHeaders: Record<string, string> = {};
  for (const [header, raw] of Object.entries(server.headers ?? {})) {
    const held = codexHeaderField(header, raw);
    if (!held) {
      throw new Error(
        `Codex cannot express header "${header}" of MCP server "${server.name}": it mixes literal text with an env var`,
      );
    }
    if (held.field === "bearer") entry.bearer_token_env_var = held.value;
    else if (held.field === "env") envHttpHeaders[header] = held.value;
    else httpHeaders[header] = held.value;
  }
  if (Object.keys(httpHeaders).length > 0) entry.http_headers = httpHeaders;
  if (Object.keys(envHttpHeaders).length > 0) entry.env_http_headers = envHttpHeaders;
  return entry;
}

const codexEnvVars = (entry: JsonEntry): CodexEnvVar[] =>
  Array.isArray(entry.env_vars) ? (entry.env_vars as CodexEnvVar[]) : [];

/** True when every forwarded name is listed and no `env` value hides it. */
function codexForwards(existing: JsonEntry, desired: JsonEntry): boolean {
  const listed = new Set(codexEnvVars(existing).map(envVarName));
  const env = asRecord(existing.env);
  return codexEnvVars(desired).every((item) => listed.has(envVarName(item)) && !(envVarName(item) in env));
}

/** An old `K = "${K}"` value would reach the server as literal text. */
function dropForwardedPlaceholders(entry: JsonEntry): void {
  const env = { ...asRecord(entry.env) };
  for (const name of codexEnvVars(entry).map(envVarName)) {
    if (containsPlaceholder(env[name])) delete env[name];
  }
  if (Object.keys(env).length > 0) entry.env = env;
  else delete entry.env;
}

/** Keep a value the user typed for a forwarded variable, and their own `env_vars`. */
function withUserCodexEnv(existing: JsonEntry, desired: JsonEntry): JsonEntry {
  if (!Array.isArray(desired.env_vars)) return desired;
  const literal = Object.entries(asRecord(existing.env)).filter(
    ([key, value]) => (desired.env_vars as string[]).includes(key) && !containsPlaceholder(value),
  );
  const typed = new Set(literal.map(([key]) => key));
  const own = codexEnvVars(existing);
  const added = (desired.env_vars as string[]).filter((name) => !own.some((item) => envVarName(item) === name));
  const names = [...own, ...added].filter((item) => !typed.has(envVarName(item)));
  const env = { ...asRecord(desired.env), ...Object.fromEntries(literal) };
  return { ...desired, env_vars: names, ...(Object.keys(env).length > 0 ? { env } : {}) };
}

/**
 * Codex `config.toml` (`[mcp_servers.<name>]` tables). Codex stays in
 * `MCP_INTERSECTION_AGENTS`, so stdio servers reach it through
 * `mcpm client edit`. This adapter writes the remote HTTPS servers that
 * `requiresNativeHttpTransport` withholds from mcpm.
 */
class TomlAdapter extends JsonAdapter {
  override readEntries(configPath: string, mcpKey: string): Record<string, Record<string, unknown>> {
    return getServers(readTomlStrict(configPath), mcpKey) as Record<string, Record<string, unknown>>;
  }

  override writeEntries(configPath: string, entries: Record<string, Record<string, unknown>>, mcpKey: string): void {
    const before = this.readEntries(configPath, mcpKey);
    const changes = new Map<string, JsonEntry | undefined>();
    for (const name of new Set([...Object.keys(before), ...Object.keys(entries)])) {
      if (!isDeepStrictEqual(before[name], entries[name])) changes.set(name, entries[name]);
    }
    if (changes.size > 0) this.writeChanges(configPath, mcpKey, changes, undefined, new Map(Object.entries(before)));
  }

  protected readText(configPath: string): string {
    return existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
  }

  readHeaderReceipts(configPath: string): CodexHeaderReceipts | undefined {
    return readTomlHeaderReceipts(this.readText(configPath));
  }

  writeChanges(
    configPath: string,
    mcpKey: string,
    changes: Map<string, JsonEntry | undefined>,
    headerReceipts?: CodexHeaderReceipts,
    before?: ReadonlyMap<string, JsonEntry | undefined>,
  ): void {
    withCodexConfigLock(configPath, () => {
      const text = this.readText(configPath);
      if (before && changes.size) {
        assertEntriesUnchanged(configPath, getServers(parseToml(text), mcpKey), changes.keys(), before);
      }
      this.writeLocked(configPath, text, mcpKey, changes, headerReceipts);
    });
  }

  private writeLocked(
    configPath: string,
    text: string,
    mcpKey: string,
    changes: Map<string, JsonEntry | undefined>,
    headerReceipts?: CodexHeaderReceipts,
  ): void {
    const receipts = headerReceipts ?? readTomlHeaderReceipts(text);
    for (const [name, entry] of changes) {
      if (receipts && !entry?.url) delete receipts[name];
    }
    const edited = changes.size > 0 ? editTomlServers(text, mcpKey, changes) : text;
    const next = receipts ? writeTomlHeaderReceipts(edited, receipts) : edited;
    if (text === next) return;
    writeFileSync(configPath, next, { encoding: "utf-8", mode: existsSync(configPath) ? undefined : 0o600 });
  }

  override toEntry(server: McpServer, agentName: string): Record<string, unknown> {
    if (server.url) return toCodexRemoteEntry(server, server.url);
    // Codex expands no `${VAR}` in config; `env_vars` forwards a variable by name.
    const forwarded = Object.keys(server.env).filter((key) => isSameNameReference(key, server.env[key]));
    if (forwarded.length === 0) return super.toEntry(server, agentName);
    const env = Object.fromEntries(Object.entries(server.env).filter(([key]) => !forwarded.includes(key)));
    return { ...super.toEntry({ ...server, env }, agentName), env_vars: forwarded };
  }

  override entriesMatch(existing: Record<string, unknown>, desired: Record<string, unknown>): boolean {
    const merged = withUserCodexEnv(existing, desired);
    const matches =
      "url" in desired
        ? codexRemoteFieldsMatch(existing, desired) &&
          (existing.bearer_token_env_var === desired.bearer_token_env_var ||
            (!Object.hasOwn(existing, "http_headers_helper") && !codexManagesAuthorization(desired)))
        : super.entriesMatch(existing, merged) && codexForwards(existing, merged);
    if (!matches) assertCodexHelperUpdateAllowed(existing, preserveCodexRemoteHeaders(existing, desired));
    return matches;
  }

  override applyUpdate(
    entries: Record<string, Record<string, unknown>>,
    serverName: string,
    entry: Record<string, unknown>,
  ): void {
    const existing = entries[serverName];
    if (existing) {
      entry = preserveCodexRemoteHeaders(existing, entry);
      assertCodexHelperUpdateAllowed(existing, entry);
    }
    applyCodexEntryUpdate(entries, serverName, existing ? withUserCodexEnv(existing, entry) : entry);
    dropForwardedPlaceholders(entries[serverName]);
  }

  override discoverServers(configPath: string, mcpKey: string): McpServer[] {
    return extractServersFromToml(readToml(configPath), mcpKey);
  }

  override removeServer(
    configPath: string,
    serverName: string,
    mcpKey: string,
    mayRemove: (entry: JsonEntry) => boolean,
  ): boolean {
    return withCodexConfigLock(configPath, () => {
      const text = this.readText(configPath);
      const entry = getServers(parseToml(text), mcpKey)[serverName];
      if (!entry || !mayRemove(entry as JsonEntry)) return false;
      this.writeLocked(configPath, text, mcpKey, new Map([[serverName, undefined]]));
      return true;
    });
  }
}

// ── Factory ─────────────────────────────────────────────────────────────────

const jsonAdapter = new JsonAdapter();
const opencodeAdapter = new OpenCodeAdapter();
const yamlAdapter = new YamlAdapter();
const tomlAdapter = new TomlAdapter();

class OrcaCodexAdapter extends TomlAdapter {
  override readEntries(configPath: string, mcpKey: string): Record<string, Record<string, unknown>> {
    const stat = lstatSync(configPath, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error("The Orca Codex config must be a regular file.");
    try {
      return super.readEntries(configPath, mcpKey);
    } catch {
      throw new Error("Could not read the Orca Codex config as TOML.");
    }
  }

  protected override readText(configPath: string): string {
    const stat = lstatSync(configPath, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new Error("The Orca Codex config must be a regular file.");
    return stat ? readFileSync(configPath, "utf-8") : "";
  }
}

export const orcaCodexMcpAdapter: McpFormatAdapter = new OrcaCodexAdapter();

/**
 * Returns the adapter for an agent's MCP config format.
 *
 * Single source of `mcpFormat` dispatch — `import.ts` (`readDiscoveredServers`)
 * and `mcp.ts` (`readServersFromAgent`) used to maintain parallel if-chains
 * that drifted (`fix-opencode-adapter-format` added the opencode branch to
 * one but missed the other, breaking `agentbrew init` against opencode 1.14+
 * configs). Both paths now call `getAdapter().discoverServers()` instead, so
 * registering a new `mcpFormat` is a one-line change here.
 *
 * The exhaustive switch over the `mcpFormat` union (typed via the
 * `MCP_FORMAT_DISPATCH satisfies` map) is the load-bearing property — adding
 * a literal to the `mcpFormat` union without a corresponding adapter is a
 * TypeScript compile error, not a runtime discovery silent-fall-through.
 *
 * Write-path note: after slice 4a/4b of `delegate-mcp-to-mcpm`, MCP_INTERSECTION_AGENTS
 * intersection gets stdio servers through mcpm. Only the remote-HTTPS
 * carve-out writes to them natively: TomlAdapter (codex) supports it, and
 * YamlAdapter (goose) still throws on `readEntries`/`writeEntries`.
 */
// Core formats are statically dispatched (exhaustiveness-checked via the
// `satisfies` below). Executable overlay adapters were removed in agentbrew
// 1.0 (#208): no plugin code is loaded into the sync process.
type CoreMcpFormat = "json" | "yaml" | "toml" | "opencode";

const MCP_FORMAT_DISPATCH = {
  json: jsonAdapter,
  yaml: yamlAdapter,
  toml: tomlAdapter,
  opencode: opencodeAdapter,
} satisfies Record<CoreMcpFormat, McpFormatAdapter>;

export function getAdapter(agent: Pick<AgentConfig, "name" | "mcpFormat">): McpFormatAdapter {
  const format = agent.mcpFormat ?? "json";
  if (format === "json" && agent.name === "gemini-cli") return new JsonAdapter(agent.name);
  const core = (MCP_FORMAT_DISPATCH as Record<string, McpFormatAdapter>)[format];
  if (core) return core;

  throw new Error(
    `No MCP adapter for format "${format}" (agent "${agent.name}"). ` +
      `Core formats: ${Object.keys(MCP_FORMAT_DISPATCH).join(", ")}.`,
  );
}

// ── Discovery (init / import) ───────────────────────────────────────────────

/**
 * Read every detected agent's MCP config via the format-specific adapter
 * and merge into a deduplicated server list. Used by `agentbrew init` (to
 * bootstrap state from existing configs) and re-exported from `./mcp.js`
 * for backward compatibility.
 */
export function discoverMcpServers(agents: AgentConfig[]): McpServer[] {
  const allServers = new Map<string, McpServer>();

  for (const agent of agents) {
    if (!agent.detected || !agent.mcpConfig) continue;
    const configPath = expandHome(agent.mcpConfig);
    if (!existsSync(configPath)) continue;

    for (const server of getAdapter(agent).discoverServers(configPath, agent.mcpKey ?? "mcpServers")) {
      if (!allServers.has(server.name)) {
        allServers.set(server.name, server);
      }
    }
  }

  return Array.from(allServers.values());
}

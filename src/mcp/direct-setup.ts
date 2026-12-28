/**
 * Direct or MCPM: how an MCP server reaches the intersection clients (issue #1047).
 *
 * MCPM passes a `${VAR}` placeholder to the server as literal text, and
 * agentbrew writes no secret value into the MCPM file. So a server that needs a
 * variable is written into each agent, in the form that agent expands itself.
 */
import type { McpServer } from "../types.js";
import { toCanonical } from "./env-vars.js";

const PLACEHOLDERS = /\$\{([A-Z_][A-Z0-9_]*)(:-[^}]*)?\}/g;

function serverStrings(server: McpServer): string[] {
  return [
    server.command,
    ...(server.args ?? []),
    ...Object.values(server.env ?? {}),
    server.url ?? "",
    ...Object.values(server.headers ?? {}),
  ];
}

/** Variable names only, never values. */
export function placeholderNames(server: McpServer): string[] {
  const names = serverStrings(server).flatMap((value) =>
    [...toCanonical(value ?? "").matchAll(PLACEHOLDERS)].map((match) => match[1]),
  );
  return [...new Set(names)].sort();
}

/**
 * The one decision: does MCPM get this server? Remote HTTPS servers are split
 * off earlier by `requiresNativeHttpTransport`.
 */
export function mcpSetupRoute(server: McpServer): "mcpm" | "direct" {
  return placeholderNames(server).length > 0 ? "direct" : "mcpm";
}

const hasPlaceholder = (value: string): boolean => toCanonical(value).search(PLACEHOLDERS) !== -1;

/** True for `K: ${K}`: the only env reference Codex can express, as `env_vars`. */
export function isSameNameReference(key: string, value: string): boolean {
  const canonical = toCanonical(value);
  return canonical === `\${${key}}` || canonical === `\${${key}:-}`;
}

function codexCanExpress(server: McpServer): boolean {
  // A URL server maps to header fields; `toCodexRemoteEntry` rejects the rest.
  if (server.url) return true;
  if ([server.command, ...server.args].some(hasPlaceholder)) return false;
  return Object.entries(server.env).every(([key, value]) => !hasPlaceholder(value) || isSameNameReference(key, value));
}

/** Roo Code documents expansion in `args` only. */
function rooCanExpress(server: McpServer): boolean {
  const elsewhere = [
    server.command,
    ...Object.values(server.env),
    server.url ?? "",
    ...Object.values(server.headers ?? {}),
  ];
  return !elsewhere.some(hasPlaceholder);
}

/**
 * Intersection clients with no documented expansion for part of this server.
 * Other agents keep their native sync, so they are never blocked here.
 */
export function canSetUpDirectly(server: McpServer, agentName: string): boolean {
  switch (agentName) {
    case "claude-desktop":
    case "cline":
    case "goose":
      return false;
    case "codex":
      return codexCanExpress(server);
    case "roo-code":
      return rooCanExpress(server);
    default:
      return true;
  }
}

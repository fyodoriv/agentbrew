/**
 * Detects resolved secrets in configuration values.
 * Warns when values look like hardcoded API tokens, keys, or credentials
 * that should use ${VAR} placeholders instead.
 */
import { redactUrlCredentials } from "./redact-url.js";

export interface SecretFinding {
  /** Which server or config section the secret was found in. */
  location: string;
  /** The field where the secret was found (e.g. "env.GITHUB_TOKEN"). */
  field: string;
  /** Which pattern matched. */
  pattern: string;
}

interface SecretPattern {
  /** Human-readable label for the pattern. */
  label: string;
  /** Regex to test values against. */
  regex: RegExp;
}

/**
 * Patterns that indicate a resolved secret rather than a placeholder.
 * Each regex is tested against individual config values.
 */
const SECRET_PATTERNS: readonly SecretPattern[] = [
  { label: "GitHub PAT (classic)", regex: /^ghp_[A-Za-z0-9]{36,}$/ },
  { label: "GitHub PAT (fine-grained)", regex: /^github_pat_[A-Za-z0-9_]{40,}$/ },
  { label: "GitHub OAuth token", regex: /^gho_[A-Za-z0-9]{36,}$/ },
  { label: "GitHub App token", regex: /^ghu_[A-Za-z0-9]{36,}$/ },
  { label: "GitHub App install token", regex: /^ghs_[A-Za-z0-9]{36,}$/ },
  { label: "GitHub App refresh token", regex: /^ghr_[A-Za-z0-9]{36,}$/ },
  { label: "Slack bot token", regex: /^xoxb-[0-9]+-[A-Za-z0-9-]+$/ },
  { label: "Slack user token", regex: /^xoxp-[0-9]+-[0-9]+-[A-Za-z0-9-]+$/ },
  { label: "Slack app token", regex: /^xapp-[0-9]+-[A-Za-z0-9-]+$/ },
  { label: "OpenAI API key", regex: /^sk-[A-Za-z0-9]{20,}$/ },
  { label: "Anthropic API key", regex: /^sk-ant-[A-Za-z0-9_-]{20,}$/ },
  { label: "AWS access key", regex: /^AKIA[0-9A-Z]{16}$/ },
  { label: "Atlassian API token", regex: /^ATATT3x[A-Za-z0-9_-]{20,}$/ },
  { label: "Bearer token in header", regex: /^Bearer\s+[A-Za-z0-9._-]{20,}$/ },
  { label: "Basic auth header", regex: /^Basic\s+[A-Za-z0-9+/=]{20,}$/ },
  { label: "npm token", regex: /^npm_[A-Za-z0-9]{36,}$/ },
  { label: "PyPI token", regex: /^pypi-[A-Za-z0-9_-]{50,}$/ },
];

/** Returns true if the value looks like a ${VAR} placeholder (not a resolved secret). */
function isPlaceholder(value: string): boolean {
  return /\$\{[^}]+\}/.test(value);
}

/** Names of sensitive headers whose value is written out instead of a ${VAR} reference. */
export function literalSensitiveHeaders(headers: Record<string, string>): string[] {
  return Object.entries(headers)
    .filter(([name, value]) => HEADER_NAME.test(name) && value !== "" && !isPlaceholder(value))
    .map(([name]) => name);
}

/**
 * Scan a set of key-value pairs for values that look like resolved secrets.
 * Skips values that contain ${VAR} placeholders — those are intentional references.
 */
function detectSecretsInRecord(record: Record<string, string>, location: string, fieldPrefix: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string" || value === "" || isPlaceholder(value)) continue;
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(value)) {
        findings.push({
          location,
          field: `${fieldPrefix}${key}`,
          pattern: pattern.label,
        });
        break; // one match per value is enough
      }
    }
  }
  return findings;
}

/**
 * Scan an array of string values (e.g. args) for resolved secrets.
 */
function detectSecretsInArgs(args: string[], location: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    if (typeof value !== "string" || value === "" || isPlaceholder(value)) continue;
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(value)) {
        findings.push({
          location,
          field: `args[${i}]`,
          pattern: pattern.label,
        });
        break;
      }
    }
  }
  return findings;
}

export interface McpServerLike {
  name: string;
  env?: Record<string, string>;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
}

/** Scan a single string value against secret patterns. */
function detectSecretInValue(value: string, location: string, field: string): SecretFinding | undefined {
  if (!value || isPlaceholder(value)) return undefined;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.regex.test(value)) {
      return { location, field, pattern: pattern.label };
    }
  }
  return undefined;
}

/**
 * Scan an array of MCP server definitions for resolved secrets in env, args, url, and headers.
 * Pure function — no I/O, no side effects.
 */
export function detectSecretsInServers(servers: McpServerLike[]): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const server of servers) {
    if (server.env) findings.push(...detectSecretsInRecord(server.env, server.name, "env."));
    if (server.args) findings.push(...detectSecretsInArgs(server.args, server.name));
    const urlFinding = server.url ? detectSecretInValue(server.url, server.name, "url") : undefined;
    if (urlFinding) findings.push(urlFinding);
    if (server.headers) findings.push(...detectSecretsInRecord(server.headers, server.name, "headers."));
  }
  return findings;
}

/** A name that marks the value beside it as a secret. */
const COMMON_NAME =
  /token|secret|passw(?:or)?d|pwd$|api[-_]?key|credential|cookie|private[-_]?key|access[-_]?key|(?:^|[-_])(?:key|pat|sig)$/i;
const SECRET_NAME = new RegExp(`${COMMON_NAME.source}|auth`, "i");
// Headers also accept "key" anywhere in the name, as in X-Key-Id.
const HEADER_AUTH = /(?:^|[^a-z0-9])auth(?:$|[^a-z0-9])|authorization|authentication|authenticate|oauth/i;
const HEADER_NAME = new RegExp(`${COMMON_NAME.source}|${HEADER_AUTH.source}|key`, "i");
const HIDDEN = "***";

/** A value that is only a `${NAME}` reference, with or without a scheme word. */
function isReference(value: string): boolean {
  return /^(?:(?:Bearer|Basic|Token)\s+)?\$\{[^}]+\}$/i.test(value);
}

/** `value` without the parts that look secret. Safe to print. */
function redactValue(value: string): string {
  if (SECRET_PATTERNS.some(({ regex }) => regex.test(value))) return HIDDEN;
  // `Name: value` (a header) or `NAME=value` (a flag or a variable).
  const pair = /^(-*[A-Za-z_][\w.-]*)(:\s*(?!\/\/)|=)(.+)$/s.exec(value);
  if (pair && SECRET_NAME.test(pair[1])) return isReference(pair[3]) ? value : `${pair[1]}${pair[2]}${HIDDEN}`;
  return redactUrlCredentials(value)
    .replace(/([?&;\s]([\w.-]+)=)([^&;#\s"']+)/g, (match, prefix: string, name: string, part: string) =>
      SECRET_NAME.test(name) && !isReference(part) ? `${prefix}${HIDDEN}` : match,
    )
    .replace(/\b(Bearer|Basic)\s+(?!\$\{)[^\s"',*]+/g, `$1 ${HIDDEN}`);
}

/** Command arguments with each secret-looking value hidden, also the one after `--api-key`. */
export function redactArgs(args: string[]): string[] {
  let hideNext = false;
  return args.map((arg) => {
    // A secret can begin with "-", so only a flag-shaped word ends the wait.
    const hidden = hideNext && !/^(?:--[A-Za-z][\w-]*(?:=.*)?|-[A-Za-z])$/.test(arg) && !isReference(arg);
    hideNext = !hidden && /^--?[\w-]+$/.test(arg) && SECRET_NAME.test(arg);
    return hidden ? HIDDEN : redactValue(arg);
  });
}

/** Names of a server's fields that hold a literal secret. Never the values. */
export function literalSecretFields({ args = [], env = {}, headers = {}, url = "" }: McpServerLike): string[] {
  const shown = redactArgs(args);
  const inRecord = (record: Record<string, string>, prefix: string, sensitive: RegExp): string[] =>
    Object.entries(record)
      .filter(([, value]) => value !== "" && !isReference(value))
      .filter(([name, value]) => sensitive.test(name) || redactValue(value) !== value)
      .map(([name]) => `${prefix}${name}`);
  return [
    ...args.flatMap((arg, index) => (shown[index] === arg ? [] : [`args[${index}]`])),
    ...inRecord(env, "env.", SECRET_NAME),
    ...inRecord(headers, "headers.", HEADER_NAME),
    ...(redactValue(url) === url ? [] : ["url"]),
  ];
}

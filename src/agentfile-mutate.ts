import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import chalk from "chalk";
import yaml from "js-yaml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { loadAgentfile } from "./agentfile.js";
import { loadCatalog } from "./catalog/types.js";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";
import { logSkipped } from "./core/logger.js";
import { literalSensitiveHeaders } from "./core/secret-detector.js";
import { copySkillDirectory, projectSkillRelativePath } from "./skills/copy-skill-directory.js";
import { parseSkillsOff } from "./skills-off.js";
import { loadState } from "./state.js";
import type { McpServer } from "./types.js";
import { ICON_SUCCESS } from "./ui/output.js";
import { expandHome } from "./utils.js";

/** Safely parse YAML from a file path. Returns empty object on parse error. */
function safeLoadYaml(filePath: string): Record<string, unknown> {
  try {
    return (yaml.load(readFileSync(filePath, "utf-8")) as Record<string, unknown> | undefined) ?? {};
  } catch (e) {
    logSkipped("agentfile-mutate/yaml.load", e);
    return {};
  }
}

/** The directory where the global Agentfile lives. */
export function globalAgentfileDir(): string {
  return expandHome("~/.config/agentbrew");
}

/** Find the path to the Agentfile in a directory, or undefined if none exists. */
export function findAgentfilePath(directory: string): string | undefined {
  for (const name of AGENTFILE_NAMES) {
    const path = join(directory, name);
    if (existsSync(path)) return path;
  }
  return undefined;
}

/** Write an Agentfile to the specified directory. Uses .yaml extension for tooling compatibility. */
export function writeAgentfile(directory: string, content: string): string {
  const path = join(directory, "Agentfile.yaml");
  writeFileAtomicSync(path, content, "utf-8");
  return path;
}

/** The transport settings of one server, without empty fields, for comparison. */
function transportOf({ command, args, env, url, headers }: Partial<McpServer>): Partial<McpServer> {
  return { command: command ?? "", args: args ?? [], env: env ?? {}, url: url ?? "", headers: headers ?? {} };
}

/**
 * The servers a person added, as entries of a new global Agentfile. An apply
 * drops a server that this file does not list. A catalog name stays shorthand
 * only while its settings are the catalog's.
 */
function addedServerEntries(): Array<string | Record<string, unknown>> {
  const added = (loadState()?.mcpServers ?? []).filter((server) => server.source === "user");
  if (added.length === 0) return [];
  const catalog = loadCatalog().mcp_servers;
  return added.map((server) => {
    const shipped = catalog.find((s) => s.name === server.name);
    const unchanged = shipped && isDeepStrictEqual(transportOf(shipped), transportOf(server));
    return unchanged ? server.name : buildFullSpec(server);
  });
}

/**
 * Ensure an Agentfile exists in the directory. Creates Agentfile.yaml if none found.
 * A new global one starts with the servers a person already added.
 */
export function ensureAgentfile(directory: string): string {
  const existing = findAgentfilePath(directory);
  if (existing) return existing;
  const newPath = join(directory, "Agentfile.yaml");
  mkdirSync(directory, { recursive: true });
  const isGlobal = directory === globalAgentfileDir();
  const added = isGlobal ? addedServerEntries() : [];
  const body = added.length > 0 ? yaml.dump({ mcp: added }, { lineWidth: 120, quotingType: '"' }) : "";
  writeFileAtomicSync(newPath, `# Agentfile — declarative agent configuration manifest\n${body}`, {
    encoding: "utf-8",
    // The global file can hold env and header values, so only the owner reads it, as state.yaml.
    ...(isGlobal ? { mode: 0o600 } : {}),
  });
  return newPath;
}

/** Build a full MCP spec entry for non-catalog servers. */
function buildFullSpec(server: McpServer): Record<string, unknown> {
  const entry: Record<string, unknown> = { name: server.name, command: server.command };
  if (server.args.length > 0) entry.args = server.args;
  if (Object.keys(server.env).length > 0) entry.env = server.env;
  if (server.url) entry.url = server.url;
  if (server.headers && Object.keys(server.headers).length > 0) entry.headers = server.headers;
  return entry;
}

/** Name the headers that hold a literal value. Never print the value. */
function noteLiteralHeaders(server: McpServer): void {
  for (const name of literalSensitiveHeaders(server.headers ?? {})) {
    console.warn(
      `  Agentfile: header ${name} holds a literal value. Better: ${name}=\${NAME}, with NAME in your environment.`,
    );
  }
}

/** The transport settings of one server, without empty fields, for comparison. */
function settingsOf(server: Partial<McpServer>): Partial<McpServer> {
  const { command, args, env, url, headers } = server;
  return {
    command: command ?? "",
    args: args ?? [],
    env: env ?? {},
    url: url ?? "",
    headers: headers ?? {},
  };
}

/** A catalog name stays shorthand only while its settings are the catalog's. */
function buildEntry(server: McpServer): string | Record<string, unknown> {
  const shipped = loadCatalog().mcp_servers.find((s) => s.name === server.name);
  if (!shipped) return buildFullSpec(server);
  return isDeepStrictEqual(settingsOf(shipped), settingsOf(server)) ? server.name : buildFullSpec(server);
}

/**
 * Add an MCP server to the Agentfile. Creates the file if `create` is true.
 * An entry with the same name stays, unless `replace` is true: a person who
 * gives new settings means them, and the next sync reads this file.
 */
export function addToAgentfile(
  directory: string,
  server: McpServer,
  options?: { create?: boolean; replace?: boolean },
): boolean {
  let filePath = findAgentfilePath(directory);
  if (!filePath) {
    if (options?.create) {
      filePath = ensureAgentfile(directory);
    } else {
      return false;
    }
  }

  const agentfile = loadAgentfile(directory);
  if (!agentfile) return false;

  const nameOf = (entry: unknown) => (typeof entry === "string" ? entry : (entry as { name?: string } | null)?.name);
  const present = (agentfile.mcp ?? []).some((entry) => nameOf(entry) === server.name);
  if (present && !options?.replace) return false;

  // Parse, modify, serialize
  const raw = safeLoadYaml(filePath);
  const list: unknown[] = Array.isArray(raw.mcp) ? [...raw.mcp] : [];
  const at = list.findIndex((entry) => nameOf(entry) === server.name);
  const newEntry = buildEntry(server);
  if (at === -1) list.push(newEntry);
  else if (isDeepStrictEqual(list[at], newEntry)) return false;
  else list[at] = newEntry;
  raw.mcp = list;
  writeFileAtomicSync(filePath, yaml.dump(raw, { lineWidth: 120, quotingType: '"', forceQuotes: false }), "utf-8");
  if (directory === globalAgentfileDir()) noteLiteralHeaders(server);
  return true;
}

/** Remove an MCP server, or with `kind` a skill, from the Agentfile by name. */
export function removeFromAgentfile(directory: string, name: string, kind: "mcp" | "skills" = "mcp"): boolean {
  const filePath = findAgentfilePath(directory);
  if (!filePath) return false;

  const raw = safeLoadYaml(filePath);
  const list = raw?.[kind];
  if (!raw || !Array.isArray(list)) return false;

  const filtered = (list as (string | Record<string, unknown>)[]).filter((entry) => {
    if (typeof entry === "string") return entry !== name;
    if (typeof entry === "object" && entry !== null && "name" in entry)
      return (entry as { name: string }).name !== name;
    return true;
  });

  if (filtered.length === list.length) return false;
  if (filtered.length === 0) delete raw[kind];
  else raw[kind] = filtered;

  writeFileAtomicSync(filePath, yaml.dump(raw, { lineWidth: 120, quotingType: '"', forceQuotes: false }), "utf-8");
  return true;
}

/** Add a skill name to the Agentfile's `skills:` section. */
export function addSkillToAgentfile(directory: string, skillName: string): boolean {
  let filePath = findAgentfilePath(directory);
  if (!filePath) {
    filePath = ensureAgentfile(directory);
  }

  const raw = safeLoadYaml(filePath);
  const skills = Array.isArray(raw.skills) ? (raw.skills as string[]) : [];
  if (skills.includes(skillName)) return false;

  raw.skills = [...skills, skillName];
  writeFileAtomicSync(filePath, yaml.dump(raw, { lineWidth: 120, quotingType: '"', forceQuotes: false }), "utf-8");
  return true;
}

/**
 * Turn a skill off for this machine: add it to `skillsOff:` of the Agentfile,
 * in the form (map or list) that the file already uses. Returns the file, or
 * undefined when the file cannot be read, so it is never overwritten blind.
 */
export function addSkillOffToAgentfile(directory: string, name: string): string | undefined {
  try {
    const filePath = ensureAgentfile(directory);
    const raw = (yaml.load(readFileSync(filePath, "utf-8")) as Record<string, unknown> | undefined) ?? {};
    const off = Object.keys(parseSkillsOff(raw) ?? {});
    if (off.some((entry) => entry.toLowerCase() === name.toLowerCase())) return filePath;
    raw.skillsOff = Array.isArray(raw.skillsOff)
      ? [...raw.skillsOff, name]
      : { ...(raw.skillsOff as Record<string, string> | null), [name]: "removed with agentbrew remove" };
    writeFileAtomicSync(filePath, yaml.dump(raw, { lineWidth: 120, quotingType: '"', forceQuotes: false }), "utf-8");
    return filePath;
  } catch (e) {
    logSkipped("agentfile-mutate/skillsOff", e);
    return undefined;
  }
}

/** Add a source URL to the Agentfile. */
export function addSourceToAgentfile(directory: string, sourceUrl: string): boolean {
  const filePath = findAgentfilePath(directory);
  if (!filePath) return false;

  const raw = safeLoadYaml(filePath);
  const sources = Array.isArray(raw.sources) ? (raw.sources as string[]) : [];
  if (sources.includes(sourceUrl)) return false;

  raw.sources = [...sources, sourceUrl];
  writeFileAtomicSync(filePath, yaml.dump(raw, { lineWidth: 120, quotingType: '"', forceQuotes: false }), "utf-8");
  return true;
}

/**
 * Install an MCP server to the project Agentfile only (not global state).
 * Creates an Agentfile if none exists. Then syncs to per-project agent configs.
 */
export function installToProject(directory: string, server: McpServer, options?: { replace?: boolean }): void {
  // Create Agentfile if it doesn't exist
  const existing = findAgentfilePath(directory);
  if (!existing) {
    writeFileAtomicSync(join(directory, "Agentfile.yaml"), "# Agentfile — project agent config\n", "utf-8");
  }

  addToAgentfile(directory, server, options);
  console.log(`  ${ICON_SUCCESS} Added ${server.name} to Agentfile`);
  console.log(chalk.dim("  Run `agentbrew sync` to deploy to per-project agent configs.\n"));
}

/**
 * Install a skill to the project directory (local scope).
 * Copies skill files to `.agentbrew/skills/<name>/` and adds to Agentfile `skills:`.
 */
export function installSkillToProject(
  directory: string,
  skillName: string,
  sourcePath: string,
  preserveExisting?: boolean,
): void {
  const relativePath = projectSkillRelativePath(skillName);
  const copied = copySkillDirectory(sourcePath, join(directory, relativePath), preserveExisting, () => {
    addSkillToAgentfile(directory, skillName);
  });
  if (!copied) {
    console.log(`  Kept existing skill '${skillName}' at ${relativePath}.`);
    return;
  }

  console.log(`  ${ICON_SUCCESS} Skill '${skillName}' installed to ${relativePath}`);
  console.log(`  ${ICON_SUCCESS} Added '${skillName}' to Agentfile skills`);
  console.log(chalk.dim("  Run `agentbrew sync` to deploy to per-project agent configs.\n"));
}

/**
 * Remove an MCP server from the project Agentfile only (not global state).
 */
export function removeFromProject(directory: string, serverName: string): boolean {
  const removed = removeFromAgentfile(directory, serverName);
  if (removed) {
    console.log(`  ${ICON_SUCCESS} Removed ${serverName} from Agentfile`);
  }
  return removed;
}

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import chalk from "chalk";
import yaml from "js-yaml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { loadAgentfile } from "./agentfile.js";
import { editAgentfile } from "./agentfile-edit.js";
import { assertAgentfileReadable } from "./agentfile-readable.js";
import { loadCatalog } from "./catalog/types.js";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";
import { logSkipped } from "./core/logger.js";
import { literalSecretFields, literalSensitiveHeaders } from "./core/secret-detector.js";
import { copySkillDirectory, projectSkillRelativePath } from "./skills/copy-skill-directory.js";
import { parseSkillsOff } from "./skills-off.js";
import { loadState, saveState } from "./state.js";
import type { AgentBrewState, McpServer } from "./types.js";
import { ICON_SUCCESS } from "./ui/output.js";
import { expandHome } from "./utils.js";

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
  // The content comes from state and can hold tokens, so only the owner reads it.
  writeFileAtomicSync(path, content, { encoding: "utf-8", mode: 0o600 });
  return path;
}

/**
 * A generated Agentfile is a file people commit, so a server whose entry would
 * hold a literal secret stays out of it. State keeps that server as
 * "discovered", which an apply never drops. Returns the servers to list and one
 * note, without any value, for each server left out.
 */
export function leaveOutSecretServers(state: AgentBrewState, servers: McpServer[]) {
  const listed: McpServer[] = [];
  const notes: string[] = [];
  let changed = false;
  for (const server of servers) {
    // A catalog name alone writes no setting of this machine.
    const fields = typeof buildEntry(server) === "string" ? [] : literalSecretFields(server);
    if (fields.length === 0) {
      listed.push(server);
      continue;
    }
    notes.push(
      `MCP server ${JSON.stringify(server.name)} is not listed: literal secret in ${fields.join(", ")}. Your agents keep it. To list it, write it under mcp: with a \${NAME} reference for each value.`,
    );
    if (server.source !== "discovered") {
      server.source = "discovered";
      changed = true;
    }
  }
  if (changed) saveState(state);
  for (const note of notes) console.warn(`  ${note}`);
  return { listed, notes };
}

/**
 * The servers a person added, as the body of a new global Agentfile. An apply
 * drops a server that this file does not list. The caller writes `adding` itself.
 */
function addedServersBody(adding?: string): string {
  const state = loadState();
  const added = (state?.mcpServers ?? []).filter((server) => server.source === "user" && server.name !== adding);
  if (!state || added.length === 0) return "";
  const { listed, notes } = leaveOutSecretServers(state, added);
  const comments = notes.map((note) => `# ${note}\n`).join("");
  if (listed.length === 0) return comments;
  return comments + yaml.dump({ mcp: listed.map(buildEntry) }, { lineWidth: 120, quotingType: '"' });
}

/**
 * Ensure an Agentfile exists in the directory. Creates Agentfile.yaml if none found.
 * A new global one starts with the servers a person already added.
 */
export function ensureAgentfile(directory: string, adding?: string): string {
  const existing = findAgentfilePath(directory);
  if (existing) return existing;
  const newPath = join(directory, "Agentfile.yaml");
  mkdirSync(directory, { recursive: true });
  const isGlobal = directory === globalAgentfileDir();
  const body = isGlobal ? addedServersBody(adding) : "";
  writeFileAtomicSync(newPath, `# Agentfile — declarative agent configuration manifest\n${body}`, {
    encoding: "utf-8",
    // The global file holds this machine's settings, so only the owner reads it, as state.yaml.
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
export function buildEntry(server: McpServer): string | Record<string, unknown> {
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
  const locate = () =>
    findAgentfilePath(directory) ?? (options?.create ? ensureAgentfile(directory, server.name) : undefined);
  const nameOf = (entry: unknown) => (typeof entry === "string" ? entry : (entry as { name?: string } | null)?.name);
  const written = editAgentfile(locate, (raw) => {
    const agentfile = loadAgentfile(directory);
    if (!agentfile) return undefined;
    const present = (agentfile.mcp ?? []).some((entry) => nameOf(entry) === server.name);
    if (present && !options?.replace) return undefined;

    const list: unknown[] = Array.isArray(raw.mcp) ? [...raw.mcp] : [];
    const at = list.findIndex((entry) => nameOf(entry) === server.name);
    const newEntry = buildEntry(server);
    if (at === -1) list.push(newEntry);
    else if (isDeepStrictEqual(list[at], newEntry)) return undefined;
    else list[at] = newEntry;
    return { key: "mcp", next: list };
  });
  if (written && directory === globalAgentfileDir()) noteLiteralHeaders(server);
  return written;
}

/** Remove an MCP server, or with `kind` a skill, from the Agentfile by name. */
export function removeFromAgentfile(directory: string, name: string, kind: "mcp" | "skills" = "mcp"): boolean {
  return editAgentfile(
    () => findAgentfilePath(directory),
    (raw) => {
      const list = raw[kind];
      if (!Array.isArray(list)) return undefined;
      const filtered = (list as (string | Record<string, unknown>)[]).filter((entry) => {
        if (typeof entry === "string") return entry !== name;
        if (typeof entry === "object" && entry !== null && "name" in entry)
          return (entry as { name: string }).name !== name;
        return true;
      });
      if (filtered.length === list.length) return undefined;
      return { key: kind, next: filtered.length === 0 ? undefined : filtered };
    },
  );
}

/** Add one string to a list section of the Agentfile, unless it is there. */
function addToList(locate: () => string | undefined, key: "skills" | "sources", value: string): boolean {
  return editAgentfile(locate, (raw) => {
    const list = Array.isArray(raw[key]) ? (raw[key] as string[]) : [];
    return list.includes(value) ? undefined : { key, next: [...list, value] };
  });
}

/** Add a skill name to the Agentfile's `skills:` section. */
export function addSkillToAgentfile(directory: string, skillName: string): boolean {
  return addToList(() => findAgentfilePath(directory) ?? ensureAgentfile(directory), "skills", skillName);
}

/**
 * Turn a skill off for this machine: add it to `skillsOff:` of the Agentfile,
 * in the form (map or list) that the file already uses. Returns the file, or
 * undefined when the file cannot be read, so it is never overwritten blind.
 */
export function addSkillOffToAgentfile(directory: string, name: string): string | undefined {
  try {
    let filePath: string | undefined;
    const locate = () => {
      filePath = ensureAgentfile(directory);
      return filePath;
    };
    editAgentfile(locate, (raw) => {
      const off = Object.keys(parseSkillsOff(raw) ?? {});
      if (off.some((entry) => entry.toLowerCase() === name.toLowerCase())) return undefined;
      const next = Array.isArray(raw.skillsOff)
        ? [...raw.skillsOff, name]
        : { ...(raw.skillsOff as Record<string, string> | null), [name]: "removed with agentbrew remove" };
      return { key: "skillsOff", next };
    });
    return filePath;
  } catch (e) {
    logSkipped("agentfile-mutate/skillsOff", e);
    return undefined;
  }
}

/** Add a source URL to the Agentfile. */
export function addSourceToAgentfile(directory: string, sourceUrl: string): boolean {
  return addToList(() => findAgentfilePath(directory), "sources", sourceUrl);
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
  // Before the copy: a refresh removes the old skill folder first.
  assertAgentfileReadable(directory);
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

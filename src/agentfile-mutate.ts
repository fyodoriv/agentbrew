import { existsSync, mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import chalk from "chalk";
import yaml from "js-yaml";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { loadAgentfile } from "./agentfile.js";
import { editAgentfile } from "./agentfile-edit.js";
import { assertAgentfileReadable, readAgentfileMapping } from "./agentfile-readable.js";
import { loadCatalog } from "./catalog/types.js";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";
import { isManagedCopy, isOneFolderName } from "./core/folder-name.js";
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
export function leaveOutSecretServers(state: AgentBrewState, servers: McpServer[], { readOnly = false } = {}) {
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
  // A read-only pass only builds the text: nothing is saved and nothing is printed.
  if (readOnly) return { listed, notes };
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
  if (server.transport) entry.transport = server.transport;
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
  const { command, args, env, url, headers, transport } = server;
  return {
    transport,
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

/**
 * Remove an MCP server, or with `kind` a skill or a source, from the Agentfile.
 * True when the file lists it. `dryRun` writes nothing.
 */
export function removeFromAgentfile(
  directory: string,
  name: string,
  kind: "mcp" | "skills" | "sources" = "mcp",
  dryRun = false,
): boolean {
  let listed = false;
  editAgentfile(
    () => findAgentfilePath(directory),
    (raw) => {
      const list = raw[kind];
      if (!Array.isArray(list)) return undefined;
      const filtered = (list as (string | Record<string, unknown>)[]).filter((entry) => {
        // A relative `sources:` entry names a folder next to the Agentfile, as the sync reads it.
        if (
          kind === "sources" &&
          typeof entry === "string" &&
          isAbsolute(name) &&
          (isAbsolute(entry) || /^\.\.?\//.test(entry))
        )
          return resolve(directory, entry) !== resolve(name);
        if (typeof entry === "string") return entry !== name;
        if (typeof entry === "object" && entry !== null && "name" in entry)
          return (entry as { name: string }).name !== name;
        return true;
      });
      listed = filtered.length < list.length;
      if (!listed || dryRun) return undefined;
      return { key: kind, next: filtered.length === 0 ? undefined : filtered };
    },
  );
  return listed;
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
  // First: a damaged file stops with its line number. The load finds the other faults.
  const path = findAgentfilePath(directory);
  if (path) readAgentfileMapping(path);
  if (path && !loadAgentfile(directory)) {
    console.error(chalk.red(`  ${server.name} was not added: the Agentfile does not load.`));
    process.exitCode = 1;
    return;
  }
  // `create` makes the file under the lock, so two first installs keep both entries.
  if (!addToAgentfile(directory, server, { ...options, create: true })) {
    console.log(`  ${server.name} is already in the Agentfile. Nothing was changed.`);
    return;
  }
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
 * Remove an MCP server or a skill from the project Agentfile only (not global
 * state). A skill also loses its copy in `.agentbrew/skills/`.
 */
export function removeFromProject(directory: string, name: string, options?: { dryRun?: boolean }): boolean {
  const dryRun = options?.dryRun ?? false;
  const server = removeFromAgentfile(directory, name, "mcp", dryRun);
  // One item per run, the server first, as the global `remove` does.
  const skill = !server && removeFromAgentfile(directory, name, "skills", dryRun);
  const done = dryRun ? `${chalk.blue("~")} Would remove` : `${ICON_SUCCESS} Removed`;
  if (server || skill) console.log(`  ${done} ${name} from Agentfile`);
  if (server && removeFromAgentfile(directory, name, "skills", true))
    console.log(`  The skill ${name} is still listed. Run the command again to remove it.`);
  const copy = projectSkillRelativePath(name);
  if (skill && isOneFolderName(name) && existsSync(join(directory, copy))) {
    const kept = !isManagedCopy(directory, copy);
    if (!kept && !dryRun) rmSync(join(directory, copy), { recursive: true });
    console.log(kept ? `  Kept ${copy}: a link redirects the managed path.` : `  ${done} ${copy}`);
  }
  return server || skill;
}

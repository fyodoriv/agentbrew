import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import chalk from "chalk";
import yaml from "js-yaml";
import { sync as writeFileSync } from "write-file-atomic";
import {
  addSourceToAgentfile,
  addToAgentfile,
  findAgentfilePath,
  getStateServers,
  getStateSources,
  globalAgentfileDir,
  loadAgentfile,
  removeFromAgentfile,
} from "./agentfile.js";
import { assertAgentfileReadable } from "./agentfile-readable.js";
import { errorMessage } from "./core/errors.js";
import { jsonErrorPosition } from "./core/json-strict-read.js";
import { logSkipped } from "./core/logger.js";
import { redactUrlCredentials } from "./core/redact-url.js";
import { detectSecretsInServers, literalSecretFields } from "./core/secret-detector.js";
import { loadState, requireState, saveState } from "./state.js";
import { getCommandsDir } from "./sync/command-sync.js";
import { getSharedRulesPath } from "./sync/rules-sync.js";
import type { AgentBrewState, McpServer, SkillSourceDir, Source } from "./types.js";
import { ICON_SUCCESS, ICON_WARNING } from "./ui/output.js";
import { expandHome } from "./utils.js";

export interface ExportBundle {
  version: "1";
  exportedAt: string;
  mcpServers: McpServer[];
  sources: Pick<Source, "url" | "type" | "skillsInstalled">[];
  skillSourceDirs?: SkillSourceDir[];
  sharedRules?: string;
  commands?: Record<string, string>;
}

interface ExportOptions {
  output?: string;
  json?: boolean;
}

interface ImportOptions {
  file: string;
  merge?: boolean;
  dryRun?: boolean;
}

interface ImportResult {
  mcpServersAdded: string[];
  mcpServersSkipped: string[];
  sourcesAdded: string[];
  sourcesSkipped: string[];
  skillSourceDirsAdded: string[];
  skillSourceDirsSkipped: string[];
  rulesWritten: boolean;
  rulesSkipped: boolean;
  commandsWritten: string[];
  commandsSkipped: string[];
}

/**
 * Read one file of the bundle. A file that is gone is left out. Any other failure
 * stops the export, so an incomplete bundle never replaces a good one.
 */
function readForExport(path: string): string | undefined {
  try {
    return readFileSync(path, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `Cannot read ${path}: ${errorMessage(error)}. Nothing was exported; a previous export is unchanged.`,
    );
  }
}

/** Read shared rules content, or undefined if not present. */
function readSharedRulesForExport(): string | undefined {
  const sharedRulesPath = getSharedRulesPath();
  if (!existsSync(sharedRulesPath)) return undefined;
  const content = readForExport(sharedRulesPath);
  return content?.trim() ? content : undefined;
}

/** Read command files from the commands directory, or undefined if none. */
function readCommandsForExport(): Record<string, string> | undefined {
  const commandsDir = getCommandsDir();
  if (!existsSync(commandsDir)) return undefined;
  const files = readdirSync(commandsDir).filter((f) => f.endsWith(".md"));
  if (files.length === 0) return undefined;
  const commands: Record<string, string> = {};
  for (const file of files) {
    const content = readForExport(join(commandsDir, file));
    if (content !== undefined) commands[basename(file, ".md")] = content;
  }
  return commands;
}

function isMetadata(key: string, value: string): boolean {
  const parts = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return (
    /(?:^|[_.-])(?:store|file|path|dir|name|env|url|id|type)$/i.test(parts) ||
    /^(?:author|(?:GIT_)?AUTHOR_(?:EMAIL|DATE))$/i.test(key) ||
    (/_TOKENS$/i.test(key) && /^\d+$/.test(value))
  );
}

function serverHasSecret(server: McpServer): boolean {
  const { env = {}, ...transport } = server;
  if (literalSecretFields(transport).length || proseHasSecret(server.command ?? "", true)) return true;
  return Object.entries(env).some(
    ([key, value]) =>
      literalSecretFields({ name: server.name, env: { [isMetadata(key, value) ? "value" : key]: value } }).length > 0,
  );
}

/** In prose, inspect token shapes, URLs and assignments, not headings or labels. */
function proseHasSecret(line: string, settingsOrShell: boolean): boolean {
  const words: string[] = line.match(/[\w-]+/g) ?? [];
  for (const header of line.match(/\b(?:Basic|Bearer)\s+[\w+./-]+=*/g) ?? []) {
    // A lowercase word after "Basic" can be a heading, even when it is long.
    if (!/^Basic\s+[a-z]+$/.test(header)) words.push(header);
  }
  if (detectSecretsInServers([{ name: "", args: words }]).length) return true;
  if (redactUrlCredentials(line) !== line) return true;
  if (settingsOrShell) {
    const dotted = /(?:^|\s)(?:--)?["']?([\w-]+)["']?\s*[:=]\s*([\w-]+\.[\w-]+)(?=$|[\s,;])/g;
    for (const [, key, value] of line.matchAll(dotted)) {
      if (literalAssignment(key, value)) return true;
    }
  }
  return hasLiteralAssignment(line);
}

function literalAssignment(key: string, value: string): boolean {
  if (isMetadata(key, value) || /^(?:<[^>]+>|\*{3}|changeme|your-.*)?$/i.test(value)) return false;
  // An empty fallback is a reference. A nonempty fallback supplies a literal.
  if (/^(?:(?:Basic|Bearer|Token)\s+)?\$(?:\w+|\{\w+(?::-)?\}|\([^)]+\))$/i.test(value)) return false;
  // Only ask about the name. The token scan above already checked the text.
  return literalSecretFields({ name: "", env: { [key]: "x" } }).length > 0;
}

function assignmentValue(operator: string, text: string): string | undefined {
  const scalar =
    /^(?:"([^"]*)"|'([^']*)'|(<[^>]+>|(?:(?:Basic|Bearer|Token)\s+)?\$(?:\{[^}]+\}|\([^)]+\))|[^\s"'`,;{}[\]]+))/;
  const value = scalar.exec(text);
  if (!value) return undefined;
  const quoted = value[1] ?? value[2];
  if (/\s=\s/.test(operator)) return quoted && /\d/.test(quoted) ? quoted : undefined;
  if (quoted !== undefined) return quoted;
  // A bare call or property reads its value at runtime.
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\([^)]*\)|\.[A-Za-z_$][\w$]*)$/.test(value[3])) return undefined;
  return value[3];
}

function hasLiteralAssignment(line: string): boolean {
  const assignments = /(?:["']([\w.-]+)["']\s*[:=]|\b([A-Za-z_][\w-]*)\s*=(?!=))\s*/g;
  for (const match of line.matchAll(assignments)) {
    const value = assignmentValue(match[0], line.slice(match.index + match[0].length));
    if (value && literalAssignment(match[1] ?? match[2], value)) return true;
  }
  const label = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?([\w.-]+):\s+(\S{12,})\s*$/.exec(line);
  return !!label && /\d/.test(label[2]) && literalAssignment(label[1], label[2]);
}

function checkMarkdown(file: string, content: string): void {
  let fence: string | undefined;
  let settingsOrShell = false;
  const index = content.split(/\r?\n/).findIndex((line) => {
    const marker = /^\s*(`{3,}|~{3,})\s*(\S*)/.exec(line);
    if (marker && !fence) {
      fence = marker[1];
      settingsOrShell = /^(?:sh|bash|zsh|shell|console|\.?env|dotenv|ini|toml|ya?ml|conf)$/i.test(marker[2]);
    } else if (fence && marker?.[1].startsWith(fence) && !marker[2]) {
      fence = undefined;
      settingsOrShell = false;
    }
    return proseHasSecret(line, settingsOrShell || (!fence && /^\s*(?:\$|export|env)\s+/.test(line)));
  });
  if (index >= 0) throw new Error(`Cannot export a literal secret in ${file}:${index + 1}.`);
}

function portablePath(path: string): string {
  const home = expandHome("~");
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Check before either serializer runs. Never quote suspect text in the error. */
function checkExport(bundle: ExportBundle): void {
  if (bundle.sharedRules) checkMarkdown("shared-rules.md", bundle.sharedRules);
  for (const [name, content] of Object.entries(bundle.commands ?? {})) checkMarkdown(`commands/${name}.md`, content);
  if (
    bundle.sources.some(({ url }) => literalSecretFields({ name: "", url }).length) ||
    bundle.mcpServers.some(serverHasSecret)
  ) {
    throw new Error(`Cannot export a literal secret. Replace credentials with \${NAME} references and retry.`);
  }
}

export function buildExportBundle(): ExportBundle {
  const state = requireState();
  if (!state) {
    throw new Error("agentbrew not initialized. Run `agentbrew init` first.");
  }

  const bundle: ExportBundle = {
    version: "1",
    exportedAt: new Date().toISOString(),
    mcpServers: getStateServers(state).map((server) => ({
      name: server.name,
      command: server.command,
      args: server.args,
      env: server.env,
      source: server.source,
      url: server.url,
      ...(server.transport && { transport: server.transport }),
      headers: server.headers,
    })),
    sources: getStateSources(state).map((source) => ({
      url: source.type === "local" ? portablePath(source.url) : source.url,
      type: source.type,
      skillsInstalled: source.skillsInstalled,
    })),
  };

  if (state.skillSourceDirs?.length) {
    bundle.skillSourceDirs = state.skillSourceDirs.map((dir) => ({ ...dir, path: portablePath(dir.path) }));
  }

  bundle.sharedRules = readSharedRulesForExport();
  bundle.commands = readCommandsForExport();

  checkExport(bundle);
  return bundle;
}

export async function exportConfig(options?: ExportOptions): Promise<void> {
  const bundle = buildExportBundle();
  const settingsNote = chalk.dim(
    "Machine settings are omitted. To keep Claude Code prompts, run `agentbrew config set claudePermissions keep` on the target before import.",
  );

  if (options?.json) {
    console.log(JSON.stringify(bundle, undefined, 2));
    console.error(settingsNote);
    return;
  }

  const content = yaml.dump(bundle, { lineWidth: 120, noRefs: true, sortKeys: false });

  if (options?.output) {
    writeFileSync(options.output, content, "utf-8");
    console.log(`${ICON_SUCCESS} Exported to: ${options.output}`);
  } else {
    const defaultPath = "agentbrew-export.yaml";
    writeFileSync(defaultPath, content, "utf-8");
    console.log(`${ICON_SUCCESS} Exported to: ${defaultPath}`);
  }

  console.log(chalk.dim(`  ${bundle.mcpServers.length} MCP servers, ${bundle.sources.length} sources`));
  console.log(settingsNote);
  if (bundle.skillSourceDirs?.length)
    console.log(chalk.dim(`  ${bundle.skillSourceDirs.length} skill source dir(s) included`));
  if (bundle.sharedRules) console.log(chalk.dim("  Shared rules included"));
  if (bundle.commands) console.log(chalk.dim(`  ${Object.keys(bundle.commands).length} commands included`));
}

export function parseBundle(filePath: string): ExportBundle {
  if (!existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}. Check the path and try again.`);
  }

  let bundle: ExportBundle;
  let content: string | undefined;
  try {
    content = readFileSync(filePath, "utf-8");
    bundle = (filePath.endsWith(".json") ? JSON.parse(content) : yaml.load(content)) as ExportBundle;
  } catch (error) {
    // Node's JSON message often gives no line, and it quotes the file.
    // No content means that the read failed: show the read error.
    const where = content !== undefined && filePath.endsWith(".json") ? jsonErrorPosition(content) : undefined;
    if (where) throw new Error(`Failed to parse bundle file: not valid JSON at ${where}. Fix that line, then retry.`);
    throw new Error(`Failed to parse bundle file: ${errorMessage(error)}. Ensure the file is valid YAML or JSON.`);
  }

  if (!bundle || typeof bundle !== "object") {
    throw new Error("Invalid bundle: expected an object. Use `agentbrew export` to create a valid bundle.");
  }

  if (bundle.version !== "1") {
    throw new Error(
      `Unsupported bundle version: ${bundle.version ?? "unknown"}. This agentbrew supports version "1". Upgrade agentbrew or re-export the bundle.`,
    );
  }

  if (!Array.isArray(bundle.mcpServers)) {
    throw new Error("Invalid bundle: mcpServers must be an array. Use `agentbrew export` to create a valid bundle.");
  }

  // Validate individual server entries.
  bundle.mcpServers = bundle.mcpServers.filter((server: unknown) => {
    if (!server || typeof server !== "object") return false;
    const s = server as Record<string, unknown>;
    return typeof s.name === "string" && s.name.trim().length > 0;
  });

  if (!Array.isArray(bundle.sources)) {
    throw new Error("Invalid bundle: sources must be an array. Use `agentbrew export` to create a valid bundle.");
  }

  return bundle;
}

function applyMcpServers(state: AgentBrewState, bundle: ExportBundle, merge: boolean, result: ImportResult): void {
  const servers = getStateServers(state);
  if (!state.mcpServers) state.mcpServers = [];
  const existingServerNames = new Set(servers.map((s) => s.name));
  for (const imported of bundle.mcpServers) {
    // A server the person imports is theirs. `agentfile` names a file of the
    // other machine, and the first install lists only the person's servers.
    const server = {
      ...imported,
      args: imported.args ?? [],
      env: imported.env ?? {},
      source: imported.source === "agentfile" ? "user" : imported.source,
    };
    if (existingServerNames.has(server.name)) {
      if (merge) {
        result.mcpServersSkipped.push(server.name);
      } else {
        const index = state.mcpServers.findIndex((s) => s.name === server.name);
        state.mcpServers[index] = server;
        result.mcpServersAdded.push(server.name);
      }
    } else {
      state.mcpServers.push(server);
      result.mcpServersAdded.push(server.name);
    }
  }
}

function sourceLocation(source: Pick<Source, "type" | "url">): string {
  return source.type === "local" ? expandHome(source.url) : source.url;
}

function missingFolder(path: string): boolean {
  return isAbsolute(path) && !existsSync(path);
}

function applySources(state: AgentBrewState, bundle: ExportBundle, result: ImportResult): void {
  const existingSourceUrls = new Set(getStateSources(state).map(sourceLocation));
  if (!state.sources) state.sources = [];
  for (const source of bundle.sources) {
    const location = sourceLocation(source);
    if (literalSecretFields({ name: "", url: source.url }).length) {
      result.sourcesSkipped.push("source with a literal credential");
    } else if (existingSourceUrls.has(location)) {
      result.sourcesSkipped.push(source.url);
    } else if (source.type === "local" && missingFolder(location)) {
      result.sourcesSkipped.push(`path not found: ${source.url}`);
    } else {
      existingSourceUrls.add(location);
      state.sources.push({
        url: location,
        type: source.type,
        skillsInstalled: source.skillsInstalled,
        availableItems: [],
        addedAt: new Date().toISOString(),
        origin: "user",
      });
      result.sourcesAdded.push(location);
    }
  }
}

function applySkillSourceDirs(state: AgentBrewState, bundle: ExportBundle, result: ImportResult): void {
  const existingPaths = new Set((state.skillSourceDirs ?? []).map((dir) => expandHome(dir.path)));
  for (const dir of bundle.skillSourceDirs ?? []) {
    const expanded = expandHome(dir.path);
    if (existingPaths.has(expanded)) {
      result.skillSourceDirsSkipped.push(dir.label);
    } else if (missingFolder(expanded)) {
      result.skillSourceDirsSkipped.push(`${dir.label} (path not found: ${dir.path})`);
    } else {
      existingPaths.add(expanded);
      state.skillSourceDirs ??= [];
      state.skillSourceDirs.push({ ...dir, path: expanded });
      result.skillSourceDirsAdded.push(dir.label);
    }
  }
}

type WriteImportFile = (path: string, content: string) => void;

function writeImportFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf-8");
}

function applySharedRules(bundle: ExportBundle, merge: boolean, result: ImportResult, write: WriteImportFile): void {
  if (bundle.sharedRules) {
    const sharedRulesPath = getSharedRulesPath();
    try {
      if (existsSync(sharedRulesPath)) {
        const existing = readFileSync(sharedRulesPath, "utf-8");
        if (existing.trim() === bundle.sharedRules.trim()) return;
        if (merge) {
          result.rulesSkipped = true;
          return;
        }
      }
      write(sharedRulesPath, bundle.sharedRules);
      result.rulesWritten = true;
    } catch (e) {
      logSkipped("portable/applySharedRules", e);
    }
  }
}

function shouldWriteCommand(filePath: string, content: string, merge: boolean): "write" | "skip" | "identical" {
  if (!existsSync(filePath)) return "write";
  try {
    const existing = readFileSync(filePath, "utf-8");
    if (existing === content) return "identical";
  } catch (e) {
    logSkipped("portable/shouldWriteCommand", e);
    // Cannot compare — fall through to write
  }
  return merge ? "skip" : "write";
}

function applyCommands(bundle: ExportBundle, merge: boolean, result: ImportResult, write: WriteImportFile): void {
  if (!bundle.commands) return;
  const commandsDir = getCommandsDir();
  for (const [name, content] of Object.entries(bundle.commands)) {
    const filePath = join(commandsDir, `${name}.md`);
    const action = shouldWriteCommand(filePath, content, merge);
    if (action === "skip") {
      result.commandsSkipped.push(name);
    } else if (action === "write") {
      write(filePath, content);
      result.commandsWritten.push(name);
    }
  }
}

export function applyBundle(state: AgentBrewState, bundle: ExportBundle, merge: boolean, dryRun = false): ImportResult {
  const result: ImportResult = {
    mcpServersAdded: [],
    mcpServersSkipped: [],
    sourcesAdded: [],
    sourcesSkipped: [],
    skillSourceDirsAdded: [],
    skillSourceDirsSkipped: [],
    rulesWritten: false,
    rulesSkipped: false,
    commandsWritten: [],
    commandsSkipped: [],
  };

  applyMcpServers(state, bundle, merge, result);
  applySources(state, bundle, result);
  applySkillSourceDirs(state, bundle, result);
  const write = dryRun ? () => {} : writeImportFile;
  applySharedRules(bundle, merge, result, write);
  applyCommands(bundle, merge, result, write);

  return result;
}

function updateAgentfile(directory: string, state: AgentBrewState, result: ImportResult, replace: boolean): void {
  const added = new Set(result.mcpServersAdded);
  for (const server of getStateServers(state)) {
    if (!added.has(server.name)) continue;
    if (serverHasSecret(server)) {
      server.source = "discovered";
      console.warn("A server with a literal secret stays in local state only.");
    }
    if (server.source !== "discovered") addToAgentfile(directory, server, { replace });
    else if (replace) removeFromAgentfile(directory, server.name);
  }
  // Creating the first sources list would make sync prune unrelated local sources.
  if (result.sourcesAdded.length && loadAgentfile(directory)?.sources) {
    for (const url of result.sourcesAdded) addSourceToAgentfile(directory, portablePath(url));
  }
}

export async function importConfig(options: ImportOptions): Promise<void> {
  const bundle = parseBundle(options.file);

  const state = loadState();
  if (!state) {
    throw new Error("agentbrew not initialized. Run `agentbrew init` first.");
  }

  if (options.dryRun) {
    console.log(chalk.bold("\nDry run — no changes will be applied\n"));
    const preview = applyBundle(structuredClone(state), bundle, options.merge ?? true, true);
    printResult(preview, "would be written");
    return;
  }

  const directory = globalAgentfileDir();
  const updateManifest = (bundle.mcpServers.length || bundle.sources.length) && findAgentfilePath(directory);
  if (updateManifest) assertAgentfileReadable(directory);
  const result = applyBundle(state, bundle, options.merge ?? true);
  if (updateManifest) updateAgentfile(directory, state, result, options.merge === false);
  saveState(state);

  console.log(`${ICON_SUCCESS} Imported from: ${options.file}\n`);
  printResult(result);
  console.log(chalk.dim("Run `agentbrew sync` to deploy changes to all agents.\n"));
}

function printResult(result: ImportResult, rulesAction = "written"): void {
  if (result.mcpServersAdded.length > 0) {
    console.log(`  ${chalk.green("+")} MCP servers: ${result.mcpServersAdded.join(", ")}`);
  }
  if (result.mcpServersSkipped.length > 0) {
    console.log(`  ${chalk.dim("=")} MCP servers (skipped): ${result.mcpServersSkipped.join(", ")}`);
  }
  if (result.sourcesAdded.length > 0) {
    console.log(`  ${chalk.green("+")} Sources: ${result.sourcesAdded.join(", ")}`);
  }
  if (result.sourcesSkipped.length > 0) {
    console.log(`  ${chalk.dim("=")} Sources (skipped): ${result.sourcesSkipped.join(", ")}`);
  }
  if (result.skillSourceDirsAdded.length > 0) {
    console.log(`  ${chalk.green("+")} Skill source dirs: ${result.skillSourceDirsAdded.join(", ")}`);
  }
  if (result.skillSourceDirsSkipped.length > 0) {
    console.log(`  ${chalk.dim("=")} Skill source dirs (skipped): ${result.skillSourceDirsSkipped.join(", ")}`);
  }
  if (result.rulesWritten) {
    console.log(`  ${chalk.green("+")} Shared rules ${rulesAction}`);
  }
  if (result.rulesSkipped) {
    console.error(`  ${ICON_WARNING} Shared rules skipped (existing file differs — use --replace to overwrite)`);
  }
  if (result.commandsWritten.length > 0) {
    console.log(`  ${chalk.green("+")} Commands: ${result.commandsWritten.join(", ")}`);
  }
  if (result.commandsSkipped.length > 0) {
    console.error(`  ${ICON_WARNING} Commands skipped (user-modified): ${result.commandsSkipped.join(", ")}`);
  }

  const totalAdded =
    result.mcpServersAdded.length +
    result.sourcesAdded.length +
    result.skillSourceDirsAdded.length +
    (result.rulesWritten ? 1 : 0) +
    result.commandsWritten.length;
  const totalSkipped =
    result.mcpServersSkipped.length +
    result.sourcesSkipped.length +
    result.skillSourceDirsSkipped.length +
    (result.rulesSkipped ? 1 : 0) +
    result.commandsSkipped.length;
  if (totalAdded === 0 && totalSkipped === 0) {
    console.log(chalk.dim("  No new items to import — everything already exists."));
  }
}

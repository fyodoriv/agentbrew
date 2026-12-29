import { existsSync, lstatSync, readFileSync } from "node:fs";
import { parse } from "@iarna/toml";
import semver from "semver";
import { sync as writeFileSync } from "write-file-atomic";
import { type CatalogMcpServer, loadCatalog } from "../catalog/types.js";
import { loadAgentDefinitions } from "../core/agents.js";
import { withCodexConfigLock } from "../core/codex-config-lock.js";
import { logSkipped } from "../core/logger.js";
import type { AgentConfig, McpServer } from "../types.js";
import { expandHome } from "../utils.js";
import { readGooseYaml, readMcpJsonStrict, reportMcpConfigReadFailure, writeGooseYaml, writeMcpJson } from "./mcp.js";

import { pinTomlServerArgs, type TomlArgPin } from "./toml-server-edits.js";

/** `pkg@1.2.3` or `@scope/pkg@1.2.3-rc.1`: an npm package pinned to an exact version. */
const EXACT_VERSION_ARG = /^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)@\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/i;

export interface CatalogPinFinding {
  path: string;
  /** The package argument found, for example `tasks-mcp@0.5.0`. */
  from?: string;
  /** The catalog's pinned argument it should be, for example `tasks-mcp@0.10.2`. */
  to?: string;
}

export interface CatalogPinFileResult {
  path: string;
  agentName: string;
  fixedCount: number;
  findings: CatalogPinFinding[];
}

/** False keeps the entry. A callback records the mutated entry only after a successful write. */
export type SweepGate = (
  agentName: string,
  entryName: string,
  entry: unknown,
  project?: string,
) => boolean | (() => void);

export interface EntryGate {
  (entryName: string, entry: unknown, project?: string): boolean;
  written?(): void;
}

export function entryGate(mayChange: SweepGate | undefined, agentName: string): EntryGate | undefined {
  if (!mayChange) return undefined;
  const receipts: (() => void)[] = [];
  const gate: EntryGate = (name, entry, project) => {
    const decision = mayChange(agentName, name, entry, project);
    if (typeof decision === "function") receipts.push(decision);
    return decision !== false;
  };
  gate.written = () => {
    for (const record of receipts) record();
  };
  return gate;
}

export interface CatalogPinSweepOptions {
  mayChange?: SweepGate;
  dryRun?: boolean;
  detected?: AgentConfig[];
  extraTomlConfigs?: readonly { path: string; agentName: string; serverNames: ReadonlySet<string> }[];
}

interface CatalogPin {
  serverName: string;
  command: string;
  packageArg: string;
  packageName: string;
  /** The exact version the catalog pins, for example 0.10.2. */
  version: string;
}

interface CatalogPinSlice {
  basePath: string;
  changes: LaunchPin[];
  apply(): void;
}

interface LaunchPin {
  index: number;
  from: string;
  to: string;
}

interface CatalogCommandShape {
  command: string;
  args: string[];
  tomlArgsKey: "args" | "command";
  tomlArgsOffset: number;
  replaceArgs(args: string[]): void;
}

interface CatalogPinFormatHandler<T extends Record<string, unknown>> {
  read(path: string): T;
  write(path: string, config: T): void;
  logTag: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

export function catalogLaunchEntries(): CatalogMcpServer[] {
  const catalog = (() => {
    try {
      return loadCatalog();
    } catch (e) {
      logSkipped("mcp/catalog-pin-sweep/catalog", e);
      return undefined;
    }
  })();
  if (!catalog || !Array.isArray(catalog.mcp_servers)) return [];
  return catalog.mcp_servers;
}

function getCatalogPins(): CatalogPin[] {
  return pinsFromCatalog(catalogLaunchEntries());
}

/**
 * The pin policy is catalog data: a stdio server whose catalog args name an
 * npm package at an exact version (`tasks-mcp@0.10.2`) is pinned, and the
 * sweep rewrites floating copies (`tasks-mcp`, `tasks-mcp@latest`) and exact
 * pins older than the catalog's to it. Newer exact pins, ranges (`^0.5.0`),
 * and tags (`@next`) are left alone on purpose.
 */
export function pinsFromCatalog(servers: CatalogMcpServer[]): CatalogPin[] {
  return servers.flatMap((server) => {
    if (!server.command || !server.args) return [];
    const pinned = server.args.map((arg) => EXACT_VERSION_ARG.exec(arg)).find((match) => match !== null);
    return pinned
      ? [
          {
            serverName: server.name,
            command: server.command,
            packageArg: pinned[0],
            packageName: pinned[1],
            version: pinned[0].slice(pinned[1].length + 1),
          },
        ]
      : [];
  });
}

/**
 * True when `arg` runs the pinned package at a version the sweep must raise:
 * floating (`tasks-mcp`, `tasks-mcp@latest`) or an exact version older than
 * the catalog's. A newer exact version is the user's choice and stays.
 */
function argNeedsPin(arg: string, pin: CatalogPin): boolean {
  if (arg === pin.packageName || arg === `${pin.packageName}@latest`) return true;
  if (!arg.startsWith(`${pin.packageName}@`)) return false;
  const version = arg.slice(pin.packageName.length + 1);
  return semver.valid(version) !== null && semver.lt(version, pin.version);
}

function getCommandShape(entry: Record<string, unknown>): CatalogCommandShape | undefined {
  const launcher = typeof entry.command === "string" ? entry.command : entry.cmd;
  if (typeof launcher === "string" && isStringArray(entry.args)) {
    return {
      command: launcher,
      args: entry.args,
      tomlArgsKey: "args",
      tomlArgsOffset: 0,
      replaceArgs: (args) => (entry.args = args),
    };
  }
  const command = entry.command;
  if (isStringArray(command) && command.length > 0) {
    return {
      command: command[0],
      args: command.slice(1),
      tomlArgsKey: "command",
      tomlArgsOffset: 1,
      replaceArgs: (args) => (entry.command = [command[0], ...args]),
    };
  }
  return undefined;
}

const NPM_VALUE_OPTIONS = new Set([
  "--allow-scripts",
  "--cache",
  "--call",
  "--globalconfig",
  "--location",
  "--loglevel",
  "--package",
  "--prefix",
  "--registry",
  "--script-shell",
  "--userconfig",
  "--workspace",
  "-c",
  "-w",
]);
const NPM_EXPLICIT_COMMAND_OPTIONS = new Set(["--package", "-p", "--call", "-c"]);

function npmPositionalIndex(args: readonly string[], start: number): number {
  for (let index = start; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") return index + 1;
    if (!arg.startsWith("-")) return index;
    const option = arg.split("=", 1)[0];
    if (arg === option && NPM_VALUE_OPTIONS.has(option)) index++;
  }
  return -1;
}

function npmExecPackageArgs(args: readonly string[]): { index: number; prefix?: string }[] {
  const subcommand = npmPositionalIndex(args, 0);
  if (!["exec", "x"].includes(args[subcommand])) return [];

  const separator = args.indexOf("--");
  const end = separator === -1 ? args.length : separator;
  if (end < subcommand) return [];

  const packages: { index: number; prefix?: string }[] = [];
  let explicitCommand = false;
  for (let index = 0; index < end; index++) {
    const arg = args[index];
    const option = arg.split("=", 1)[0];
    const takesNext = arg === option && NPM_VALUE_OPTIONS.has(option);
    if (NPM_EXPLICIT_COMMAND_OPTIONS.has(option)) explicitCommand = true;
    if (option === "--package") {
      packages.push(takesNext ? { index: index + 1 } : { index, prefix: "--package=" });
    }
    if (takesNext) index++;
  }
  return explicitCommand ? packages : [{ index: npmPositionalIndex(args, subcommand + 1) }];
}

function findLaunchPins(shape: Pick<McpServer, "command" | "args">, pins: CatalogPin[]): LaunchPin[] {
  const { command, args } = shape;
  const packageArgs =
    command === "npm"
      ? npmExecPackageArgs(args)
      : [{ index: args.findIndex((arg) => arg !== "-y" && arg !== "--yes") }];
  const launcher = command === "npm" ? "npx" : command;
  const selectors = packageArgs.map(({ index, prefix = "" }) => ({
    index,
    prefix,
    from: args[index],
    packageArg: args[index]?.slice(prefix.length) ?? "",
  }));
  return selectors.flatMap(({ index, prefix, from, packageArg }) => {
    if (!from) return [];
    const pin = pins.find((candidate) => candidate.command === launcher && argNeedsPin(packageArg, candidate));
    if (!pin) return [];
    const hasKeptVersion = selectors.some(
      (selector) => selector.packageArg.startsWith(`${pin.packageName}@`) && !argNeedsPin(selector.packageArg, pin),
    );
    return hasKeptVersion ? [] : [{ index, from, to: prefix + pin.packageArg }];
  });
}

function pinArgs(args: string[], changes: LaunchPin[]): string[] {
  const next = [...args];
  for (const { index, to } of changes) next[index] = to;
  return next;
}

/** Apply the same policy to desired launches before writing any client config. */
export function pinCatalogLaunches(servers: McpServer[], entries = catalogLaunchEntries()): McpServer[] {
  if (servers.length === 0) return servers;
  const pins = pinsFromCatalog(entries);
  return servers.map((server) => {
    if (server.url || !isStringArray(server.args)) return server;
    const changes = findLaunchPins(server, pins);
    return changes.length ? { ...server, args: pinArgs(server.args, changes) } : server;
  });
}

/** True if applying the catalog pin makes the existing launch match the desired one. */
export function matchesCatalogPinnedLaunch(
  command: string,
  existingArgs: unknown,
  desiredArgs: readonly string[],
): boolean {
  if (!isStringArray(existingArgs) || existingArgs.length !== desiredArgs.length) return false;
  const changes = findLaunchPins({ command, args: existingArgs }, getCatalogPins());
  return changes.length > 0 && pinArgs(existingArgs, changes).every((arg, index) => desiredArgs[index] === arg);
}

function pinSlice(name: string, entry: unknown, basePath: string, pins: CatalogPin[]): CatalogPinSlice | undefined {
  if (!isRecord(entry)) return undefined;
  const shape = getCommandShape(entry);
  if (!shape) return undefined;
  const changes = findLaunchPins(shape, pins);
  if (!changes.length) return undefined;
  return {
    basePath: `${basePath}.${name}`,
    changes,
    apply: () => shape.replaceArgs(pinArgs(shape.args, changes)),
  };
}

function collectServerSlices(
  servers: unknown,
  basePath: string,
  pins: CatalogPin[],
  slices: CatalogPinSlice[],
  allowed: (name: string, entry: unknown) => boolean,
): void {
  if (!isRecord(servers)) return;
  for (const [name, entry] of Object.entries(servers)) {
    const slice = pinSlice(name, entry, basePath, pins);
    if (slice && allowed(name, entry)) slices.push(slice);
  }
}

function collectCatalogPinSlices(
  config: Record<string, unknown>,
  mcpKey: string,
  pins: CatalogPin[],
  gate: EntryGate = () => true,
): CatalogPinSlice[] {
  const slices: CatalogPinSlice[] = [];
  collectServerSlices(config[mcpKey], mcpKey, pins, slices, gate);
  const projects = config.projects;
  if (!isRecord(projects)) return slices;
  for (const [projectPath, projectConfig] of Object.entries(projects)) {
    if (!isRecord(projectConfig)) continue;
    const path = `projects.${projectPath}.${mcpKey}`;
    collectServerSlices(projectConfig[mcpKey], path, pins, slices, (name, entry) => gate(name, entry, projectPath));
  }
  return slices;
}

export function sweepOneJsonConfigForCatalogPins(
  path: string,
  mcpKey: string,
  dryRun: boolean,
  gate?: EntryGate,
): { fixedCount: number; findings: CatalogPinFinding[] } {
  return sweepOneObjectConfigForCatalogPins(path, mcpKey, dryRun, JSON_HANDLER, gate);
}

export function sweepOneYamlConfigForCatalogPins(
  path: string,
  mcpKey: string,
  dryRun: boolean,
  gate?: EntryGate,
): { fixedCount: number; findings: CatalogPinFinding[] } {
  return sweepOneObjectConfigForCatalogPins(path, mcpKey, dryRun, YAML_HANDLER, gate);
}

function sweepOneObjectConfigForCatalogPins<T extends Record<string, unknown>>(
  path: string,
  mcpKey: string,
  dryRun: boolean,
  handler: CatalogPinFormatHandler<T>,
  gate?: EntryGate,
): { fixedCount: number; findings: CatalogPinFinding[] } {
  if (!existsSync(path)) return { fixedCount: 0, findings: [] };
  const pins = getCatalogPins();
  if (pins.length === 0) return { fixedCount: 0, findings: [] };
  let config: T;
  try {
    config = handler.read(path);
  } catch (e) {
    reportMcpConfigReadFailure(`${handler.logTag}/read`, e);
    return { fixedCount: 0, findings: [] };
  }
  const slices = collectCatalogPinSlices(config, mcpKey, pins, gate);
  const findings = slices.flatMap(({ basePath, changes }) =>
    changes.map(({ from, to }) => ({ path: basePath, from, to })),
  );
  if (findings.length === 0 || dryRun) return { fixedCount: 0, findings };

  for (const slice of slices) {
    slice.apply();
  }
  try {
    handler.write(path, config);
    gate?.written?.();
    return { fixedCount: findings.length, findings };
  } catch (e) {
    logSkipped(`${handler.logTag}/write`, e);
    return { fixedCount: 0, findings };
  }
}

const JSON_HANDLER: CatalogPinFormatHandler<Record<string, unknown>> = {
  read: readMcpJsonStrict,
  write: writeMcpJson,
  logTag: "mcp/catalog-pin-sweep/json",
};

const YAML_HANDLER: CatalogPinFormatHandler<Record<string, unknown>> = {
  read: (path) => ({ ...readGooseYaml(path) }),
  write: writeGooseYaml,
  logTag: "mcp/catalog-pin-sweep/yaml",
};

export function sweepOneTomlConfigForCatalogPins(
  path: string,
  mcpKey: string,
  dryRun: boolean,
  serverNames?: ReadonlySet<string>,
  gate?: EntryGate,
): { fixedCount: number; findings: CatalogPinFinding[] } {
  if (!existsSync(path)) return { fixedCount: 0, findings: [] };
  const findings: CatalogPinFinding[] = [];
  const allowed: EntryGate = (name, entry) => (serverNames?.has(name) ?? true) && (gate?.(name, entry) ?? true);
  allowed.written = gate?.written;
  const update = () => updateTomlPins(path, mcpKey, dryRun, allowed, findings);
  try {
    return dryRun ? update() : withCodexConfigLock(path, update);
  } catch (e) {
    logSkipped("mcp/catalog-pin-sweep/toml", e);
    return { fixedCount: 0, findings };
  }
}

function updateTomlPins(path: string, mcpKey: string, dryRun: boolean, gate: EntryGate, findings: CatalogPinFinding[]) {
  const pins = getCatalogPins();
  const before = readFileSync(path, "utf-8");
  const servers = parse(before)[mcpKey];
  if (!isRecord(servers)) return { fixedCount: 0, findings };
  const changes = new Map<string, TomlArgPin[]>();
  for (const [name, entry] of Object.entries(servers)) {
    if (!isRecord(entry)) continue;
    const shape = getCommandShape(entry);
    if (!shape) continue;
    const pinsForServer = findLaunchPins(shape, pins);
    if (!pinsForServer.length || !gate(name, entry)) continue;
    if (gate.written) shape.replaceArgs(pinArgs(shape.args, pinsForServer));
    changes.set(
      name,
      pinsForServer.map(({ index, from, to }) => ({
        field: shape.tomlArgsKey,
        index: index + shape.tomlArgsOffset,
        from,
        to,
      })),
    );
    findings.push(...pinsForServer.map(({ from, to }) => ({ path: `${mcpKey}.${name}`, from, to })));
  }
  if (dryRun || !changes.size) return { fixedCount: 0, findings };
  writeFileSync(path, pinTomlServerArgs(before, mcpKey, changes), "utf-8");
  gate.written?.();
  return { fixedCount: findings.length, findings };
}

export function sweepCatalogPins(options: CatalogPinSweepOptions = {}): CatalogPinFileResult[] {
  const { dryRun = false, detected, extraTomlConfigs = [], mayChange } = options;
  const detectedNames = detected
    ? new Set(detected.filter((agent) => agent.detected).map((agent) => agent.name))
    : undefined;
  const results: CatalogPinFileResult[] = [];
  for (const agent of loadAgentDefinitions()) {
    if (!agent.mcpConfig) continue;
    if (detectedNames && !detectedNames.has(agent.name)) continue;
    const path = expandHome(agent.mcpConfig);
    const mcpKey = agent.mcpKey ?? "mcpServers";
    const sweepFn = pickCatalogPinSweepFn(agent.mcpFormat);
    if (!sweepFn) continue;
    const { fixedCount, findings } = sweepFn(path, mcpKey, dryRun, entryGate(mayChange, agent.name));
    if (findings.length === 0) continue;
    results.push({ path, agentName: agent.name, fixedCount, findings });
  }
  return results.concat(sweepExtraTomlConfigs(extraTomlConfigs, dryRun, mayChange));
}

function sweepExtraTomlConfigs(
  targets: NonNullable<CatalogPinSweepOptions["extraTomlConfigs"]>,
  dryRun: boolean,
  mayChange?: SweepGate,
): CatalogPinFileResult[] {
  const results: CatalogPinFileResult[] = [];
  for (const { path, agentName, serverNames } of targets) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const { fixedCount, findings } = sweepOneTomlConfigForCatalogPins(
      path,
      "mcp_servers",
      dryRun,
      serverNames,
      entryGate(mayChange, agentName),
    );
    if (findings.length > 0) results.push({ path, agentName, fixedCount, findings });
  }
  return results;
}

function pickCatalogPinSweepFn(
  format: AgentConfig["mcpFormat"],
):
  | ((
      path: string,
      mcpKey: string,
      dryRun: boolean,
      gate?: EntryGate,
    ) => { fixedCount: number; findings: CatalogPinFinding[] })
  | undefined {
  switch (format ?? "json") {
    case "yaml":
      return sweepOneYamlConfigForCatalogPins;
    case "toml":
      return (path, mcpKey, dryRun, gate) => sweepOneTomlConfigForCatalogPins(path, mcpKey, dryRun, undefined, gate);
    default:
      return sweepOneJsonConfigForCatalogPins;
  }
}

/**
 * Outdated catalog pins in agents agentbrew does not manage: in state with
 * `detected: false`. Sync never rewrites these files, because agentbrew does
 * not own them, but the probe still starts their servers, so status names
 * each one. An agent missing from state (a fresh install) is not reported.
 */
export function outdatedPinsInUnmanagedAgents(
  agents: Array<Pick<AgentConfig, "name" | "detected">>,
): CatalogPinFileResult[] {
  const unmanaged = new Set(agents.filter((agent) => agent.detected === false).map((agent) => agent.name));
  const results: CatalogPinFileResult[] = [];
  for (const agent of loadAgentDefinitions()) {
    if (!agent.mcpConfig || !unmanaged.has(agent.name)) continue;
    const path = expandHome(agent.mcpConfig);
    if (!existsSync(path)) continue;
    const sweepFn = pickCatalogPinSweepFn(agent.mcpFormat);
    if (!sweepFn) continue;
    const { findings } = sweepFn(path, agent.mcpKey ?? "mcpServers", true);
    if (findings.length > 0) results.push({ path, agentName: agent.name, fixedCount: 0, findings });
  }
  return results;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Escape a literal for a perl regex (the s{}{} pattern side). */
function perlPattern(value: string): string {
  return value.replace(/[\\/.@$^*+?()[\]{}|-]/g, "\\$&");
}

/** Escape a literal for a perl replacement (the s{}{} replacement side). */
function perlReplacement(value: string): string {
  return value.replace(/[\\@${}]/g, "\\$&");
}

/**
 * One status line per outdated pin and file in an unmanaged agent, with the
 * exact one-line edit. The edit replaces every quoted copy of that pin in
 * the file, so a file with several findings for one pin gets one line.
 */
export function formatUnmanagedPinLines(results: CatalogPinFileResult[]): string[] {
  const lines: string[] = [];
  for (const result of results) {
    const seen = new Set<string>();
    for (const finding of result.findings) {
      const from = finding.from;
      const to = finding.to;
      if (!from || !to || seen.has(from)) continue;
      seen.add(from);
      const entries = result.findings.filter((f) => f.from === from).map((f) => f.path);
      const edit = `perl -pi -e 's{"${perlPattern(from)}"}{"${perlReplacement(to)}"}g' ${shellQuote(result.path)}`;
      lines.push(
        `${from} in ${result.agentName} (${entries.join(", ")}; not managed by agentbrew); the catalog pins ${to}. Update every copy in that file: ${edit}`,
      );
    }
  }
  return lines;
}

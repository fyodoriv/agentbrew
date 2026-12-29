import { existsSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { logSkipped } from "../core/logger.js";
import { AGENT_DEFINITIONS, type AgentConfig } from "../types.js";
import { expandHome } from "../utils.js";
import { type EntryGate, entryGate, type SweepGate } from "./catalog-pin-sweep.js";
import { readMcpJsonStrict, reportMcpConfigReadFailure, withMcpPruneLock, writeMcpJson } from "./mcp.js";

/**
 * Why this exists
 * ---------------
 * Two failure classes make an agent report "MCP server failed to connect" on
 * startup even though `agentbrew sync` reports a clean run. Neither is visible
 * to the existing sweeps, because both live in entries agentbrew never wrote.
 *
 * 1. **Unresolvable commands.** Agents accumulate MCP entries that point at
 *    absolute paths which no longer exist — a checkout that was deleted or
 *    renamed, a launcher from an uninstalled tool. Claude Code additionally
 *    keeps per-project overrides under `projects.<abs-path>.mcpServers`, and
 *    those are merged on top of the global block every time a session starts
 *    in that directory. A single deleted repo therefore produces a failed MCP
 *    connection in every project that ever referenced it.
 *
 * 2. **Missing corporate TLS trust.** MCP servers launched through a Python
 *    package runner (`uv`, `uvx`, `pipx`, `pip`) resolve their dependencies at
 *    spawn time. Behind a TLS-inspecting proxy those downloads fail with
 *    `invalid peer certificate: UnknownIssuer` unless the corporate CA bundle
 *    is on the environment, and GUI MCP hosts do not inherit it from the login
 *    shell. Node-based runners are unaffected — `npx` reads the same trust
 *    store the launcher already configures.
 *
 * The sweep checks global and per-project JSON MCP entries. It reports missing
 * paths and adds the CA bundle to Python runners. With pruning enabled it can
 * remove retired managed entries and entries held back by quarantine. Current
 * state definitions get their commands from regular sync.
 */

/** Package runners that download dependencies over TLS when the server starts. */
const PYTHON_PACKAGE_RUNNERS = new Set(["uv", "uvx", "pipx", "pip", "pip3"]);

/** Python CLIs that make their own outbound HTTPS calls rather than spawning a server. */
const PYTHON_TLS_CLIENTS = new Set(["mcpm"]);

/** Env vars that carry a CA bundle to the Python/Rust TLS stacks those runners use. */
const CA_ENV_VARS = ["SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"] as const;

/** Candidate corporate CA bundles, most specific first. */
const CA_BUNDLE_CANDIDATES = ["~/.config/ssl/corporate-combined-ca.pem", "~/.config/ssl/macos-trust-bundle.pem"];

/** Args ending in one of these are scripts the runner must be able to read. */
const SCRIPT_EXTENSION = /\.(py|js|mjs|cjs|ts|sh)$/;

export type EndpointRepairKind =
  | "prune-unresolvable-command"
  | "report-unresolvable-command"
  | "inject-corporate-ca"
  | "prune-quarantined-server";

export interface EndpointRepairFinding {
  /** Dot-path to the entry, e.g. `projects./Users/me/app.mcpServers.atlassian`. */
  path: string;
  /** MCP server name as it appears in the config. */
  server: string;
  kind: EndpointRepairKind;
  /** Human-readable reason, surfaced by `agentbrew status`. */
  detail: string;
}

export interface EndpointRepairFileResult {
  path: string;
  agentName: string;
  /** Repairs actually written. Zero on dry runs and on clean configs. */
  fixedCount: number;
  findings: EndpointRepairFinding[];
}

export interface EndpointRepairSweepOptions {
  mayRewrite?: SweepGate;
  dryRun?: boolean;
  detected?: AgentConfig[];
  prune?: boolean;
  /** Config keys derived from current and previously managed server names. */
  managedEntryKeys?: ReadonlySet<string>;
  /** Asked before each removal. */
  mayRemove?: (agent: string, name: string, entry: unknown) => boolean;
  /** Active state names get their command from regular sync. */
  stateServerNames?: ReadonlySet<string>;
  /** Config keys held back by quarantine, derived from state. */
  quarantinedEntryKeys?: ReadonlySet<string>;
  /** Overrides CA discovery. Pass `null` to disable the CA repair outright. */
  caBundlePath?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Locate the corporate CA bundle for this machine, or `undefined` when the
 * machine has none (the common case off a corporate network).
 */
export function resolveCorporateCaBundle(exists: (path: string) => boolean = existsSync): string | undefined {
  const explicit = process.env.AGENTBREW_CA_BUNDLE ?? process.env.NODE_EXTRA_CA_CERTS;
  if (explicit && exists(explicit)) return explicit;
  for (const candidate of CA_BUNDLE_CANDIDATES) {
    const expanded = expandHome(candidate);
    if (exists(expanded)) return expanded;
  }
  return undefined;
}

function isMissingEndpointPath(path: string, exists: (path: string) => boolean): boolean {
  const resolved = path.startsWith("~/") ? expandHome(path) : path;
  return isAbsolute(resolved) && !exists(resolved);
}

/**
 * Paths in an entry that must exist for the server to launch.
 *
 * Check absolute and home-relative paths. A GUI MCP host can have a different
 * PATH, so leave bare commands for the host to resolve.
 */
export function unresolvablePathsForEntry(
  entry: Record<string, unknown>,
  exists: (path: string) => boolean = existsSync,
): string[] {
  if (typeof entry.url === "string" && entry.url) return [];
  const missing: string[] = [];

  const command = typeof entry.command === "string" ? entry.command : "";
  if (isMissingEndpointPath(command, exists)) missing.push(command);

  // Args also carry flag values and URLs, so only two shapes are treated as
  // required paths: a script the runner executes, and the value of the
  // `--directory` flag that `uv run` resolves the project from.
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
  for (const [index, arg] of args.entries()) {
    const isScript = SCRIPT_EXTENSION.test(arg);
    const isProjectDir = index > 0 && args[index - 1] === "--directory";
    if (!isScript && !isProjectDir) continue;
    if (isMissingEndpointPath(arg, exists)) missing.push(arg);
  }

  return missing;
}

/** True when the entry launches through a Python package runner. */
export function usesPythonPackageRunner(entry: Record<string, unknown>): boolean {
  const command = typeof entry.command === "string" ? entry.command : "";
  if (!command) return false;
  return PYTHON_PACKAGE_RUNNERS.has(basename(command));
}

/**
 * True when the entry's TLS handshakes happen in a Python stack that ignores
 * the macOS keychain, so a corporate-intercepted HTTPS call fails without an
 * explicit bundle.
 *
 * Package runners qualify because the server they fetch and run is Python.
 * `mcpm` qualifies for a different reason: for a remote MCP it does not spawn
 * anything, it proxies the HTTPS call itself, so the failure
 * (`CERTIFICATE_VERIFY_FAILED`) is mcpm's own and no child env can fix it.
 */
export function needsCorporateCaBundle(entry: Record<string, unknown>): boolean {
  if (usesPythonPackageRunner(entry)) return true;
  const command = typeof entry.command === "string" ? entry.command : "";
  return command !== "" && PYTHON_TLS_CLIENTS.has(basename(command));
}

/** True when the entry already carries a CA bundle. */
function hasCaBundle(entry: Record<string, unknown>): boolean {
  const env = entry.env;
  if (!isRecord(env)) return false;
  return CA_ENV_VARS.some((key) => Boolean(env[key]));
}

/** Add the CA bundle env to a Python-runner entry. Returns false when already present. */
export function injectCaBundle(entry: Record<string, unknown>, caBundlePath: string): boolean {
  if (!needsCorporateCaBundle(entry) || hasCaBundle(entry)) return false;
  const env = isRecord(entry.env) ? { ...entry.env } : {};
  for (const key of CA_ENV_VARS) env[key] = caBundlePath;
  // uv/uvx ship their own rustls root store; this opts them into the system
  // trust store so the bundle above is actually consulted.
  env.UV_NATIVE_TLS = "1";
  entry.env = env;
  return true;
}

interface EntrySlice {
  basePath: string;
  server: string;
  entry: Record<string, unknown>;
  /** Container the entry lives in, so a prune can delete the key. */
  container: Record<string, unknown>;
}

function collectSlicesFrom(servers: unknown, basePathPrefix: string, slices: EntrySlice[]): void {
  if (!isRecord(servers)) return;
  for (const [server, entry] of Object.entries(servers)) {
    if (!isRecord(entry)) continue;
    slices.push({ basePath: `${basePathPrefix}.${server}`, server, entry, container: servers });
  }
}

/** Every MCP entry in the file: the global block plus each per-project block. */
export function collectMcpEntrySlices(config: Record<string, unknown>, mcpKey: string): EntrySlice[] {
  const slices: EntrySlice[] = [];
  collectSlicesFrom(config[mcpKey], mcpKey, slices);

  const projects = config.projects;
  if (isRecord(projects)) {
    for (const [projectPath, projectConfig] of Object.entries(projects)) {
      if (!isRecord(projectConfig)) continue;
      collectSlicesFrom(projectConfig[mcpKey], `projects.${projectPath}.${mcpKey}`, slices);
    }
  }

  return slices;
}

interface RepairContext {
  prune: boolean;
  managedEntryKeys: ReadonlySet<string>;
  stateServerNames: ReadonlySet<string>;
  quarantinedEntryKeys: ReadonlySet<string>;
  caBundlePath?: string;
  exists: (path: string) => boolean;
}

function findRepair(slice: EntrySlice, ctx: RepairContext): EndpointRepairFinding | undefined {
  const entry = { path: slice.basePath, server: slice.server };
  if (ctx.quarantinedEntryKeys.has(slice.server)) {
    if (!ctx.prune) return undefined;
    return { ...entry, kind: "prune-quarantined-server", detail: "quarantined in agentbrew state" };
  }

  const missing = ctx.stateServerNames.has(slice.server) ? [] : unresolvablePathsForEntry(slice.entry, ctx.exists);
  if (missing.length > 0) {
    const canPrune = ctx.prune && ctx.managedEntryKeys.has(slice.server);
    return {
      ...entry,
      kind: canPrune ? "prune-unresolvable-command" : "report-unresolvable-command",
      detail: `missing path: ${missing.join(", ")}`,
    };
  }

  if (ctx.caBundlePath && needsCorporateCaBundle(slice.entry) && !hasCaBundle(slice.entry)) {
    return { ...entry, kind: "inject-corporate-ca", detail: `added CA bundle ${ctx.caBundlePath}` };
  }

  return undefined;
}

/**
 * Sweep a single JSON-format MCP config file.
 *
 * Returns the findings (always populated) and the number of repairs written
 * (zero on dry runs and when the file is already clean).
 */
export function repairOneMcpConfig(
  path: string,
  mcpKey: string,
  {
    dryRun,
    prune = false,
    managedEntryKeys = new Set<string>(),
    mayRemove = () => true,
    mayRewrite,
    stateServerNames,
    quarantinedEntryKeys = new Set<string>(),
    caBundlePath,
    exists = existsSync,
  }: {
    dryRun: boolean;
    prune?: boolean;
    managedEntryKeys?: ReadonlySet<string>;
    /** Asked before each removal of a top-level entry. */
    mayRemove?: (name: string, entry: unknown) => boolean;
    mayRewrite?: EntryGate;
    stateServerNames: ReadonlySet<string>;
    quarantinedEntryKeys?: ReadonlySet<string>;
    caBundlePath?: string;
    exists?: (p: string) => boolean;
  },
): { fixedCount: number; findings: EndpointRepairFinding[] } {
  if (!exists(path)) return { fixedCount: 0, findings: [] };

  let config: Record<string, unknown>;
  try {
    config = readMcpJsonStrict(path);
  } catch (e) {
    reportMcpConfigReadFailure("mcp/endpoint-repair/read", e);
    return { fixedCount: 0, findings: [] };
  }

  const context = { prune, managedEntryKeys, stateServerNames, quarantinedEntryKeys, caBundlePath, exists };
  const planned = collectMcpEntrySlices(config, mcpKey).flatMap((slice) => {
    const finding = findRepair(slice, context);
    if (
      finding?.kind === "inject-corporate-ca" &&
      slice.container === config[mcpKey] &&
      mayRewrite?.(slice.server, slice.entry) === false
    )
      return [];
    return finding ? [{ slice, finding }] : [];
  });
  // A nested entry, such as one of a project, is never agentbrew's to remove.
  const checked = planned.map(({ slice, finding }) => {
    const removal = finding.kind === "prune-unresolvable-command" || finding.kind === "prune-quarantined-server";
    if (!removal || (slice.container === config[mcpKey] && mayRemove(slice.server, slice.entry))) {
      return { slice, finding };
    }
    return { slice, finding: { ...finding, kind: "report-unresolvable-command" as const } };
  });
  const findings = checked.map((item) => item.finding);
  const repairs = checked.filter(({ finding }) => finding.kind !== "report-unresolvable-command");
  if (repairs.length === 0 || dryRun) return { fixedCount: 0, findings };

  for (const { slice, finding } of repairs) {
    if (finding.kind === "inject-corporate-ca") {
      if (caBundlePath) injectCaBundle(slice.entry, caBundlePath);
    } else {
      delete slice.container[slice.server];
    }
  }

  try {
    writeMcpJson(path, config);
    mayRewrite?.written?.();
    return { fixedCount: repairs.length, findings };
  } catch (e) {
    logSkipped("mcp/endpoint-repair/write", e);
    return { fixedCount: 0, findings };
  }
}

function removalGate(agent: string, mayRemove: EndpointRepairSweepOptions["mayRemove"]) {
  return mayRemove && ((name: string, entry: unknown) => mayRemove(agent, name, entry));
}

/**
 * Sweep every detected agent's JSON-format MCP config in one pass.
 *
 * `dryRun: true` reports findings without writing — used by drift checks.
 * A live run applies repairs and returns warnings for missing paths it kept.
 */
export function sweepMcpEndpointRepairs(options: EndpointRepairSweepOptions = {}): EndpointRepairFileResult[] {
  const {
    dryRun = false,
    prune = false,
    managedEntryKeys,
    detected,
    stateServerNames = new Set<string>(),
    quarantinedEntryKeys = new Set<string>(),
  } = options;
  const caBundlePath = options.caBundlePath === null ? undefined : (options.caBundlePath ?? resolveCorporateCaBundle());
  const detectedNames = detected ? new Set(detected.filter((a) => a.detected).map((a) => a.name)) : undefined;
  const results: EndpointRepairFileResult[] = [];

  for (const agent of AGENT_DEFINITIONS) {
    if (!agent.mcpConfig) continue;
    if (agent.mcpFormat && agent.mcpFormat !== "json") continue;
    if (detectedNames && !detectedNames.has(agent.name)) continue;
    const path = expandHome(agent.mcpConfig);
    const repair = () =>
      repairOneMcpConfig(path, agent.mcpKey ?? "mcpServers", {
        dryRun,
        prune,
        managedEntryKeys,
        mayRemove: removalGate(agent.name, options.mayRemove),
        mayRewrite: entryGate(options.mayRewrite, agent.name),
        stateServerNames,
        quarantinedEntryKeys,
        caBundlePath,
      });
    const { fixedCount, findings } = withMcpPruneLock(path, options, repair);
    if (findings.length === 0) continue;
    results.push({ path, agentName: agent.name, fixedCount, findings });
  }

  return results;
}

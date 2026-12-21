import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import {
  launchdTargetsThisHome,
  ProbeTimeoutError,
  probeLaunchctl,
  runLaunchctl,
  spawnProbe,
} from "../core/launchctl.js";
import {
  buildLaunchAgentPath,
  LAUNCHAGENT_LANG,
  resolveAgentBrewCliJsPath,
  resolveSchedulerNode,
} from "../sync/scheduler-paths.js";
import { verifySqliteBackup, writeMemoryBackup } from "./backup.js";
import {
  MEMORY_DAEMON_ENVIRONMENT,
  MEMORY_MAINTENANCE_TRACE_ENV,
  MEMORY_PINNED_SPEC,
  MEMORY_UVX_ARGS,
} from "./constants.js";
import { resolveUvxBin } from "./invoke.js";
import {
  defaultMemoryBackupsDir,
  defaultMemoryDbPath,
  memoryDisableReceiptPath,
  memoryLaunchAgentLogDir,
} from "./paths.js";

export const MEMORY_AGENT_LABEL = "com.agentbrew.mcp-memory";
export const MEMORY_MAINTAIN_LABEL = "com.agentbrew.mcp-memory-maintain";

function launchAgentsDir(): string {
  return join(homedir(), "Library/LaunchAgents");
}

function memoryPlistPath(): string {
  return join(launchAgentsDir(), `${MEMORY_AGENT_LABEL}.plist`);
}

function maintainPlistPath(): string {
  return join(launchAgentsDir(), `${MEMORY_MAINTAIN_LABEL}.plist`);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * The daemon runs Python through an absolute uvx path, so its PATH must not
 * depend on the caller's Node or DOTFILES_DIR: any plist change reloads the
 * daemon, and some MCP clients do not reconnect after the refused connection.
 */
export function memoryDaemonPath(home: string, uvxBin: string): string {
  const dirs = [dirname(uvxBin), `${home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  return [...new Set(dirs), "/usr/sbin", "/sbin"].join(":");
}

export function buildMemoryDaemonPlist(home: string, logDir: string, uvxBin: string, savedPath?: string): string {
  const pathValue = savedPath ?? memoryDaemonPath(home, uvxBin);
  const daemonEnvironmentXml = Object.entries(MEMORY_DAEMON_ENVIRONMENT)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MEMORY_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${uvxBin}</string>
${MEMORY_UVX_ARGS.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")}
    <string>server</string>
    <string>--streamable-http</string>
    <string>--sse-host</string>
    <string>127.0.0.1</string>
    <string>--sse-port</string>
    <string>18765</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>WorkingDirectory</key>
  <string>${home}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${home}</string>
    <key>PATH</key>
    <string>${pathValue}</string>
    <key>LANG</key>
    <string>${LAUNCHAGENT_LANG}</string>
${daemonEnvironmentXml}
  </dict>
  <key>StandardOutPath</key>
  <string>${logDir}/mcp-memory.out.log</string>
  <key>StandardErrorPath</key>
  <string>${logDir}/mcp-memory.err.log</string>
</dict>
</plist>`;
}

/**
 * The nightly maintenance job runs the Node link that survives upgrades, like
 * the check job (#356). `process.execPath` is a versioned Homebrew Cellar
 * folder that `brew upgrade node` deletes (#456).
 */
export function buildMaintainPlist(home: string, pathValue: string, logDir: string): string {
  const node = resolveSchedulerNode();
  const maintainArgs = [node, resolveAgentBrewCliJsPath(), "memory", "maintain"];
  // Keep AGENTBREW_NODE_BIN in the job env when the job runs it, like the
  // check job (#356), so drift accepts the chosen Node and a later run keeps it.
  const nodeOverride = process.env.AGENTBREW_NODE_BIN?.trim();
  const nodeOverrideXml =
    nodeOverride && node === nodeOverride
      ? `\n    <key>AGENTBREW_NODE_BIN</key>\n    <string>${nodeOverride}</string>`
      : "";
  const programArgsXml = maintainArgs.map((arg) => `    <string>${arg}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MEMORY_MAINTAIN_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${programArgsXml}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>3</integer>
    <key>Minute</key>
    <integer>15</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${home}</string>
    <key>PATH</key>
    <string>${pathValue}</string>
    <key>LANG</key>
    <string>${LAUNCHAGENT_LANG}</string>
    <key>${MEMORY_MAINTENANCE_TRACE_ENV}</key>
    <string>1</string>${nodeOverrideXml}
  </dict>
  <key>StandardOutPath</key>
  <string>${logDir}/mcp-memory-maintain.out.log</string>
  <key>StandardErrorPath</key>
  <string>${logDir}/mcp-memory-maintain.err.log</string>
</dict>
</plist>`;
}

function loadPlist(plistPath: string): void {
  runLaunchctl(["load", plistPath], { stdio: "pipe" });
}

function unloadPlist(plistPath: string): void {
  try {
    runLaunchctl(["unload", plistPath], { stdio: "pipe" });
  } catch {
    // may not be loaded
  }
}

function isPlistLoaded(label: string): boolean {
  try {
    runLaunchctl(["print", `gui/${userInfo().uid}/${label}`], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

export function isLabelDisabledInLaunchctlOutput(output: string, label: string): boolean {
  return output.includes(`"${label}" => disabled`);
}

function isPlistDisabled(label: string): boolean {
  try {
    const output = runLaunchctl(["print-disabled", `gui/${userInfo().uid}`], {
      encoding: "utf-8",
    });
    return isLabelDisabledInLaunchctlOutput(output, label);
  } catch {
    return false;
  }
}

interface ReconcilePlistResult {
  changed: boolean;
  loaded: boolean;
  disabled: boolean;
  reloaded: boolean;
  /** Why the job did not load: launchctl's error text, or a note that the job never appeared. */
  error?: string;
}

/** launchctl's own error text: its stderr when it printed one, else the error message. */
function launchctlErrorText(error: unknown): string {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const text = typeof stderr === "string" || Buffer.isBuffer(stderr) ? String(stderr).trim() : "";
  if (text) return text;
  return error instanceof Error ? error.message.trim() : String(error);
}

/** The command that clears a disabled memory daemon label (for example after an endpoint safe mode). */
export function memoryDaemonEnableCommand(): string {
  return `launchctl enable gui/${userInfo().uid}/${MEMORY_AGENT_LABEL}`;
}

function reconcilePlist(
  plistPath: string,
  label: string,
  content: string,
  options: { required: boolean },
): ReconcilePlistResult {
  const contentChanged = !existsSync(plistPath) || readFileSync(plistPath, "utf-8") !== content;
  const wasLoaded = isPlistLoaded(label);
  if (!contentChanged && wasLoaded) {
    return { changed: false, loaded: true, disabled: false, reloaded: false };
  }
  if (contentChanged) writeFileAtomicSync(plistPath, content, "utf-8");
  if (wasLoaded) unloadPlist(plistPath);
  const disabled = !options.required && isPlistDisabled(label);
  if (disabled) return { changed: contentChanged, loaded: false, disabled: true, reloaded: false };
  try {
    if (options.required) {
      runLaunchctl(["enable", `gui/${userInfo().uid}/${label}`], { stdio: "pipe" });
    }
    loadPlist(plistPath);
    const loaded = isPlistLoaded(label);
    return {
      changed: contentChanged || !wasLoaded,
      loaded,
      disabled: false,
      reloaded: !wasLoaded && loaded,
      ...(loaded ? {} : { error: `launchctl load exited 0, but ${label} did not appear in launchd` }),
    };
  } catch (error) {
    return {
      changed: contentChanged || !wasLoaded,
      loaded: false,
      disabled: false,
      reloaded: false,
      error: launchctlErrorText(error),
    };
  }
}

/** The load error and clearing command for a daemon job that did not load; empty when it loaded. */
function daemonLoadFailure(daemon: ReconcilePlistResult): { daemonLoadError?: string; daemonEnableCommand?: string } {
  if (daemon.loaded) return {};
  return {
    daemonLoadError: daemon.error ?? "the memory daemon job did not load",
    daemonEnableCommand: memoryDaemonEnableCommand(),
  };
}

export function memoryLaunchAgentSupported(): boolean {
  return process.platform === "darwin";
}

export function isMemoryLaunchAgentInstalled(): boolean {
  return existsSync(memoryPlistPath());
}

/**
 * Read the plist path and the job's own HOME from `launchctl print` output.
 * HOME comes only from the top-level `environment` block; the inherited and
 * default blocks describe launchd, not the job.
 */
export function parseLaunchctlJobIdentity(output: string): { path: string | null; home: string | null } {
  const path = /^\tpath = (.+)$/m.exec(output)?.[1]?.trim() ?? null;
  const environment = /^\tenvironment = \{\n([\s\S]*?)^\t\}/m.exec(output)?.[1] ?? "";
  const home = /^\t\tHOME => (.+)$/m.exec(environment)?.[1]?.trim() ?? null;
  return { path, home };
}

export interface MemoryLaunchAgentIdentity {
  loaded: boolean;
  path: string | null;
  home: string | null;
  /** True when the loaded job uses the canonical plist path and the operator HOME. */
  canonical: boolean;
}

/** Identity of the loaded memory daemon job, so callers can catch a job loaded from a temporary HOME. */
export function memoryLaunchAgentIdentity(): MemoryLaunchAgentIdentity {
  let output: string;
  try {
    output = runLaunchctl(["print", `gui/${userInfo().uid}/${MEMORY_AGENT_LABEL}`], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return { loaded: false, path: null, home: null, canonical: false };
  }
  const { path, home } = parseLaunchctlJobIdentity(output);
  return { loaded: true, path, home, canonical: path === memoryPlistPath() && home === homedir() };
}

export interface MemoryMaintenanceLaunchAgentStatus {
  installed: boolean;
  loaded: boolean;
  disabled: boolean;
}

export function memoryMaintenanceLaunchAgentStatus(): MemoryMaintenanceLaunchAgentStatus {
  const installed = existsSync(maintainPlistPath());
  if (!installed) return { installed: false, loaded: false, disabled: false };
  return {
    installed,
    loaded: isPlistLoaded(MEMORY_MAINTAIN_LABEL),
    disabled: isPlistDisabled(MEMORY_MAINTAIN_LABEL),
  };
}

interface MemoryDaemonPlist {
  [key: string]: unknown;
  WorkingDirectory?: unknown;
  EnvironmentVariables?: unknown;
  ProgramArguments?: unknown;
}

function readMemoryDaemonPlist(plistPath: string): MemoryDaemonPlist | undefined {
  const result = spawnProbe("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", plistPath], 5_000);
  if (!result || result.status !== 0) return undefined;
  try {
    return JSON.parse(result.stdout) as MemoryDaemonPlist;
  } catch {
    return undefined;
  }
}

function loadedMemoryEnvironmentMatches(output: string, home: string): boolean {
  const block = /^\tenvironment = \{\n([\s\S]*?)^\t\}/m.exec(output)?.[1];
  if (!block) return false;
  const entries = [...block.matchAll(/^\t\t([^\n]+?) => (.*)$/gm)];
  const env = Object.fromEntries(entries.map((entry) => [entry[1], entry[2]]));
  if (Object.keys(env).length !== entries.length) return false;
  const saved = readMemoryDaemonPlist(memoryPlistPath())?.EnvironmentVariables;
  if (!saved || typeof saved !== "object") return false;
  const savedEnv = saved as Record<string, unknown>;
  if (env.PATH !== savedEnv.PATH || env.LANG !== savedEnv.LANG) return false;
  const expected: Record<string, string> = { HOME: home, ...MEMORY_DAEMON_ENVIRONMENT };
  if (Object.entries(expected).some(([key, value]) => env[key] !== value)) return false;
  if (
    !Object.entries(env).every(([key, value]) => {
      if (/^(XDG_DATA_HOME|XDG_CONFIG_HOME|PYTHONPATH|PYTHONHOME|VIRTUAL_ENV)$/.test(key)) return false;
      return !key.startsWith("MCP_") || expected[key] === value;
    })
  )
    return false;
  for (const name of ["inherited environment", "default environment"]) {
    const inherited = new RegExp(`^\\t${name} = \\{\\n([\\s\\S]*?)^\\t\\}`, "m").exec(output)?.[1];
    if (
      inherited === undefined ||
      /^\t\t(?:MCP_|XDG_DATA_HOME|XDG_CONFIG_HOME|PYTHONPATH|PYTHONHOME|VIRTUAL_ENV)/m.test(inherited)
    )
      return false;
  }
  return true;
}

type LoadedMemoryJob = { state: "loaded" | "absent" } | { state: "blocked"; detail: string };

const blockedJob = (detail: string): LoadedMemoryJob => ({ state: "blocked", detail });

/**
 * Compare the running job with the saved plist. A block names the first field
 * that did not match. The `properties` line only needs `keepalive` and
 * `runatload`: macOS adds informational words to it (for example `managed LWCR`),
 * and every launch setting that matters is compared on its own line (#2453).
 */
function inspectLoadedMemoryJob(): LoadedMemoryJob {
  const job = probeLaunchctl(["print", `gui/${userInfo().uid}/${MEMORY_AGENT_LABEL}`], 5_000);
  if (!job) return blockedJob("launchctl print gave no answer");
  if (job.status !== 0 && job.status !== 113) return blockedJob(`launchctl print exited ${job.status}`);
  if (!noCustomLaunchdMemoryEnvironment()) return blockedJob("launchd sets a custom memory environment variable");
  if (job.status === 113) return { state: "absent" };
  const identity = parseLaunchctlJobIdentity(job.stdout);
  const workingDirectory = /^\tworking directory = (.+)$/m.exec(job.stdout)?.[1]?.trim();
  if (/^\troot directory = /m.test(job.stdout)) return blockedJob("the job sets a root directory");
  if (identity.path !== memoryPlistPath()) return blockedJob("path is not the agentbrew memory plist");
  if (identity.home !== homedir()) return blockedJob("environment HOME is not your home folder");
  if (workingDirectory !== homedir()) return blockedJob("working directory is not your home folder");
  if (!loadedMemoryEnvironmentMatches(job.stdout, homedir())) {
    return blockedJob("environment differs from the saved plist");
  }
  const args = /^\targuments = \{\n([\s\S]*?)^\t\}/m.exec(job.stdout)?.[1] ?? "";
  const values = args
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean);
  const saved = readMemoryDaemonPlist(memoryPlistPath());
  const savedArgs = saved?.ProgramArguments;
  if (!Array.isArray(savedArgs)) return blockedJob("the saved plist has no readable ProgramArguments");
  const field = (name: string) => new RegExp(`^\\t${name} = (.*)$`, "m").exec(job.stdout)?.[1];
  const properties = field("properties")?.split(" | ") ?? [];
  const mismatch = [
    ["arguments", JSON.stringify(values) === JSON.stringify(savedArgs)],
    ["program", field("program") === savedArgs[0]],
    ["stdout path", field("stdout path") === saved?.StandardOutPath],
    ["stderr path", field("stderr path") === saved?.StandardErrorPath],
    ["minimum runtime", field("minimum runtime") === String(saved?.ThrottleInterval)],
    ["properties (keepalive)", properties.includes("keepalive")],
    ["properties (runatload)", properties.includes("runatload")],
  ].find(([, ok]) => !ok);
  return mismatch ? blockedJob(`${mismatch[0]} differs from the saved plist`) : { state: "loaded" };
}

function installedMemoryJobIdentityMatches(plistPath: string, home: string, uvxBin: string): boolean {
  if (!existsSync(plistPath)) return true;
  // Outside the try: a ProbeTimeoutError must reach installMemoryLaunchAgents.
  const plist = readMemoryDaemonPlist(plistPath);
  if (!plist) return false;
  try {
    const allowed = [
      "Label",
      "ProgramArguments",
      "RunAtLoad",
      "KeepAlive",
      "ThrottleInterval",
      "WorkingDirectory",
      "EnvironmentVariables",
      "StandardOutPath",
      "StandardErrorPath",
    ];
    const logDir = memoryLaunchAgentLogDir();
    if (
      Object.keys(plist).length !== allowed.length ||
      !allowed.every((key) => Object.hasOwn(plist, key)) ||
      plist.Label !== MEMORY_AGENT_LABEL ||
      plist.RunAtLoad !== true ||
      plist.KeepAlive !== true ||
      plist.ThrottleInterval !== 10 ||
      plist.StandardOutPath !== join(logDir, "mcp-memory.out.log") ||
      plist.StandardErrorPath !== join(logDir, "mcp-memory.err.log") ||
      plist.WorkingDirectory !== home ||
      !plist.EnvironmentVariables ||
      typeof plist.EnvironmentVariables !== "object"
    )
      return false;
    const env = plist.EnvironmentVariables as Record<string, unknown>;
    if (typeof env.PATH !== "string" || !env.PATH || env.PATH.includes("\0")) return false;
    const expected: Record<string, string> = {
      HOME: home,
      LANG: LAUNCHAGENT_LANG,
      ...MEMORY_DAEMON_ENVIRONMENT,
    };
    for (const [key, value] of Object.entries(env)) {
      if (key === "PATH") continue;
      if (!(key in expected) || expected[key] !== value) return false;
    }
    if (Object.entries(expected).some(([key, value]) => env[key] !== value)) return false;
    const args = plist.ProgramArguments;
    const expectedArgs = [
      ...MEMORY_UVX_ARGS,
      "server",
      "--streamable-http",
      "--sse-host",
      "127.0.0.1",
      "--sse-port",
      "18765",
    ];
    return (
      Array.isArray(args) &&
      // The configured uvx is trusted; this check prevents switching launchers.
      isAbsolute(uvxBin) &&
      basename(uvxBin) === "uvx" &&
      args[0] === uvxBin &&
      JSON.stringify(args.slice(1)) === JSON.stringify(expectedArgs)
    );
  } catch {
    return false;
  }
}

function installedMemoryJobPinMatches(plistPath: string): boolean {
  if (!existsSync(plistPath)) return true;
  try {
    const contents = readFileSync(plistPath, "utf-8");
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(contents)?.[1] ?? "";
    const pins = [...args.matchAll(/<string>--from<\/string>\s*<string>([^<]*)<\/string>/gu)];
    return pins.length === 1 && pins[0]?.[1] === MEMORY_PINNED_SPEC;
  } catch {
    return false;
  }
}

function knownPathAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function noKnownPriorMemory(home: string): boolean {
  const paths = [defaultMemoryDbPath(home), join(home, ".env"), join(home, ".mcp-memory", ".env")];
  if (!paths.every(knownPathAbsent)) return false;
  return noCustomLaunchdMemoryEnvironment();
}

function noCustomLaunchdMemoryEnvironment(): boolean {
  for (const name of [
    "MCP_MEMORY_SQLITE_PATH",
    "MCP_MEMORY_SQLITEVEC_PATH",
    "MCP_MEMORY_BASE_DIR",
    "MCP_MEMORY_STORAGE_BACKEND",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "PYTHONPATH",
    "PYTHONHOME",
    "VIRTUAL_ENV",
  ]) {
    if (process.env[name]) return false;
    const value = probeLaunchctl(["getenv", name], 5_000);
    if (!value || value.status !== 0 || value.stdout.trim()) return false;
  }
  return true;
}

const PRIOR_MEMORY_BLOCKED = "memory setup requires a protected backup and a verified database path";

/** True when `memory disable` stopped a verified agentbrew job that used this database. */
function disableReceiptMatches(home: string): boolean {
  try {
    const receipt = JSON.parse(readFileSync(memoryDisableReceiptPath(home), "utf-8")) as { dbPath?: unknown };
    return receipt.dbPath === defaultMemoryDbPath(home);
  } catch {
    return false;
  }
}

/**
 * A database without a daemon plist is reused only when agentbrew ran it
 * (a disable receipt) or after a verified backup (`--adopt-existing`).
 * Returns the block reason, or undefined when setup may continue.
 */
function priorMemoryBlock(home: string, daemonPlist: string, adoptExisting: boolean): string | undefined {
  if (existsSync(daemonPlist) || noKnownPriorMemory(home)) return undefined;
  const dotenvAbsent = [join(home, ".env"), join(home, ".mcp-memory", ".env")].every(knownPathAbsent);
  if (!dotenvAbsent || !noCustomLaunchdMemoryEnvironment()) return PRIOR_MEMORY_BLOCKED;
  if (disableReceiptMatches(home)) return undefined;
  if (!adoptExisting) {
    return "memory setup found an existing database that agentbrew did not start; run `agentbrew memory enable --adopt-existing` to back it up and use it";
  }
  try {
    const backup = writeMemoryBackup(defaultMemoryDbPath(home), defaultMemoryBackupsDir(home));
    if (verifySqliteBackup(backup).ok) return undefined;
  } catch {
    // reported below
  }
  return "memory setup could not verify a backup of the existing database; nothing changed";
}

interface MemoryLaunchAgentInstallResult {
  installed: boolean;
  upgradeBlocked?: boolean;
  changed?: boolean;
  daemonRestarted?: boolean;
  daemonLoaded?: boolean;
  /** launchctl's error text when the daemon job did not load. */
  daemonLoadError?: string;
  /** The command that clears a disabled daemon label; set only when the daemon did not load. */
  daemonEnableCommand?: string;
  maintainLoaded?: boolean;
  maintainDisabled?: boolean;
  maintainReloaded?: boolean;
  reason?: string;
}

/**
 * A probe that timed out twice blocks the install with a reason that names
 * the timeout, not the protected-backup checks it could not finish.
 */
export function installMemoryLaunchAgents(options: { adoptExisting?: boolean } = {}): MemoryLaunchAgentInstallResult {
  try {
    return installMemoryLaunchAgentsAfterProbes(options);
  } catch (error) {
    if (!(error instanceof ProbeTimeoutError)) throw error;
    return {
      installed: false,
      upgradeBlocked: true,
      reason: `${error.message}; the memory job was not changed. Run agentbrew sync again when the Mac is less busy`,
    };
  }
}

function installMemoryLaunchAgentsAfterProbes(options: { adoptExisting?: boolean }): MemoryLaunchAgentInstallResult {
  if (!memoryLaunchAgentSupported()) {
    return { installed: false, reason: "no boot persistence on non-macOS" };
  }
  if (!launchdTargetsThisHome()) {
    return { installed: false, reason: "launchd not changed: HOME is not your home folder" };
  }
  const home = homedir();
  const logDir = memoryLaunchAgentLogDir();
  mkdirSync(logDir, { recursive: true });
  mkdirSync(launchAgentsDir(), { recursive: true });
  const pathValue = buildLaunchAgentPath(home);
  const uvxBin = resolveUvxBin();
  if (!uvxBin) {
    return {
      installed: false,
      upgradeBlocked: true,
      reason: "uvx not found on PATH — install uv before enabling memory LaunchAgent",
    };
  }

  const daemonPlist = memoryPlistPath();
  const priorMemoryReason = priorMemoryBlock(home, daemonPlist, options.adoptExisting === true);
  if (priorMemoryReason) return { installed: false, upgradeBlocked: true, reason: priorMemoryReason };
  if (![join(home, ".env"), join(home, ".mcp-memory", ".env")].every(knownPathAbsent)) {
    return {
      installed: false,
      upgradeBlocked: true,
      reason: "memory setup requires a verified database path when upstream dotenv files exist",
    };
  }
  const loadedJob = inspectLoadedMemoryJob();
  if (loadedJob.state === "blocked") {
    return {
      installed: false,
      upgradeBlocked: true,
      reason: `memory upgrade requires a protected backup and a verified running job: ${loadedJob.detail}. Run \`agentbrew memory doctor\` to inspect the job, or \`agentbrew report\` if it looks right`,
    };
  }
  const loadedState = loadedJob.state;
  if (!installedMemoryJobIdentityMatches(daemonPlist, home, uvxBin) || !installedMemoryJobPinMatches(daemonPlist)) {
    return {
      installed: false,
      upgradeBlocked: true,
      reason: "memory upgrade requires a protected backup and a verified restart",
    };
  }
  const savedEnv = (existsSync(daemonPlist) ? readMemoryDaemonPlist(daemonPlist)?.EnvironmentVariables : undefined) as
    | Record<string, unknown>
    | undefined;
  const savedPath = typeof savedEnv?.PATH === "string" ? savedEnv.PATH : undefined;
  const daemon =
    loadedState === "loaded" && existsSync(daemonPlist)
      ? { changed: false, loaded: true, disabled: false, reloaded: false }
      : reconcilePlist(daemonPlist, MEMORY_AGENT_LABEL, buildMemoryDaemonPlist(home, logDir, uvxBin, savedPath), {
          required: true,
        });

  const maintain = maintainPlistPath();
  const maintenance = reconcilePlist(maintain, MEMORY_MAINTAIN_LABEL, buildMaintainPlist(home, pathValue, logDir), {
    required: false,
  });
  rmSync(memoryDisableReceiptPath(home), { force: true });

  return {
    installed: true,
    changed: daemon.changed || maintenance.changed,
    daemonRestarted: daemon.changed,
    daemonLoaded: daemon.loaded,
    ...daemonLoadFailure(daemon),
    maintainLoaded: maintenance.loaded,
    maintainDisabled: maintenance.disabled,
    maintainReloaded: maintenance.reloaded,
  };
}

/** Record that the job being removed was agentbrew's own, so `memory enable` can reuse its database. */
function writeDisableReceipt(home: string): void {
  const daemonPlist = memoryPlistPath();
  if (!existsSync(daemonPlist)) return;
  const launcher = readMemoryDaemonPlist(daemonPlist)?.ProgramArguments;
  const uvxBin = Array.isArray(launcher) && typeof launcher[0] === "string" ? launcher[0] : "";
  const receipt = memoryDisableReceiptPath(home);
  if (!installedMemoryJobIdentityMatches(daemonPlist, home, uvxBin) || !installedMemoryJobPinMatches(daemonPlist)) {
    rmSync(receipt, { force: true });
    return;
  }
  mkdirSync(dirname(receipt), { recursive: true });
  writeFileAtomicSync(receipt, `${JSON.stringify({ dbPath: defaultMemoryDbPath(home) })}\n`, { mode: 0o600 });
}

export function uninstallMemoryLaunchAgents(): void {
  if (!memoryLaunchAgentSupported()) return;
  writeDisableReceipt(homedir());
  for (const plist of [memoryPlistPath(), maintainPlistPath()]) {
    if (!existsSync(plist)) continue;
    unloadPlist(plist);
    unlinkSync(plist);
  }
}

export function kickstartMemoryDaemon(): boolean {
  if (!memoryLaunchAgentSupported() || !launchdTargetsThisHome()) return false;
  try {
    runLaunchctl(["kickstart", "-k", `gui/${userInfo().uid}/${MEMORY_AGENT_LABEL}`], {
      stdio: "pipe",
    });
    return true;
  } catch {
    // best effort
    return false;
  }
}

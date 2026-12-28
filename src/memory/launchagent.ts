import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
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
import { restoreUpgradeSnapshot, sqliteBackup, verifySqliteBackup, verifyUpgradeSnapshot } from "./backup.js";
import { codexMemoryToolPolicyBlock } from "./codex-tool-policy.js";
import {
  MEMORY_AGENT_LABEL,
  MEMORY_DAEMON_ENVIRONMENT_ADDED_LATER,
  MEMORY_MAINTAIN_LABEL,
  MEMORY_MAINTENANCE_TRACE_ENV,
  MEMORY_MANAGED_SERVER_NAME,
  MEMORY_MCP_URL,
  MEMORY_OLDER_PINNED_SPECS,
  MEMORY_PINNED_SPEC,
  MEMORY_UVX_ARGS,
  memoryDaemonEnvironment,
  memoryUvCacheDir,
} from "./constants.js";
import {
  acquireMemoryDbLock,
  acquireMemoryUpgradeLocks,
  authorizeMemoryUpgradeStart,
  clearMemoryUpgrade,
  MEMORY_DB_BUSY,
  memoryDbBlockReason,
  memoryPlistPath,
  memoryUpgradeStartAuthorized,
  olderMemoryPinBlockReason,
  processExists,
  readMemoryJobPin,
  recordMemoryUpgrade,
} from "./db-guard.js";
import { fillMemoryUvCache, resolveUvxBin } from "./invoke.js";
import { parseMcpResponseBody } from "./mcp-client.js";
import { launchdMemoryEnvironmentBlock, memoryChildEnvironment } from "./memory-environment.js";
import {
  defaultMemoryBackupsDir,
  defaultMemoryDbPath,
  memoryDisableReceiptPath,
  memoryLaunchAgentLogDir,
} from "./paths.js";

export { MEMORY_AGENT_LABEL, MEMORY_MAINTAIN_LABEL };

/** The memory daemon arguments that follow the `uvx` arguments. */
const MEMORY_DAEMON_SERVER_ARGS = ["server", "--streamable-http", "--sse-host", "127.0.0.1", "--sse-port", "18765"];
const DAEMON_ARGS = [...MEMORY_UVX_ARGS, ...MEMORY_DAEMON_SERVER_ARGS];

function managedLauncherPrefix(): string[] {
  return [resolveSchedulerNode(), resolveAgentBrewCliJsPath(), "memory", "serve-managed", "--"];
}

function isCurrentLauncher(args: unknown[]): boolean {
  return managedLauncherPrefix().every((arg, index) => args[index] === arg);
}

/** True for a launcher that agentbrew wrote, also with the Node and cli.js paths of an earlier install (#3062). */
function hasManagedLauncher(args: unknown[]): boolean {
  if (isCurrentLauncher(args)) return true;
  const [, , ...words] = managedLauncherPrefix();
  const [node, cli] = args;
  const isPath = (value: unknown, end: string) => typeof value === "string" && isAbsolute(value) && value.endsWith(end);
  return isPath(node, "/node") && isPath(cli, "/dist/cli.js") && words.every((word, index) => args[index + 2] === word);
}

/** Why a job with this pin must not open the store, or undefined. A new store gets its upgrade marker here. */
function storeStartBlockReason(home: string, pin: string): string | undefined {
  const pinned = pin === MEMORY_PINNED_SPEC;
  if (pinned && memoryUpgradeStartAuthorized(home)) return undefined;
  const release = acquireMemoryDbLock();
  if (!release) return MEMORY_DB_BUSY;
  try {
    const blocked = pinned ? memoryDbBlockReason(home) : olderMemoryPinBlockReason(home, pin);
    if (blocked) return blocked;
    const db = defaultMemoryDbPath(home);
    if (pinned && knownPathAbsent(db)) {
      mkdirSync(dirname(db), { recursive: true });
      closeSync(openSync(db, "wx", 0o600));
      recordMemoryUpgrade(home);
    }
    return undefined;
  } finally {
    release();
  }
}

/** Launchd uses this entry on boot and after crashes, so the guard runs on every start. */
export function serveManagedMemory(uvxBin: string, args: string[]): number {
  // A job from an earlier release keeps its own arguments and pin until `memory upgrade` (#3062).
  if (!isAbsolute(uvxBin) || basename(uvxBin) !== "uvx" || !isOlderUvxArgs(args)) {
    console.error("agentbrew did not write these memory launch arguments.");
    return 1;
  }
  const home = homedir();
  if ([join(home, ".env"), join(home, ".mcp-memory", ".env")].some((path) => !knownPathAbsent(path))) {
    console.error("Move aside the memory dotenv file before starting the managed service.");
    return 1;
  }
  const blocked = storeStartBlockReason(home, args[args.indexOf("--from") + 1] as string);
  if (blocked) {
    console.error(blocked);
    return 1;
  }
  return (
    spawnSync(uvxBin, args, {
      stdio: "inherit",
      env: {
        ...memoryChildEnvironment(process.env),
        MCP_MEMORY_SQLITE_PATH: defaultMemoryDbPath(home),
        MCP_MEMORY_STORAGE_BACKEND: "sqlite_vec",
      },
    }).status ?? 1
  );
}

function launchAgentsDir(): string {
  return join(homedir(), "Library/LaunchAgents");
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

export function buildMemoryDaemonPlist(
  home: string,
  logDir: string,
  uvxBin: string,
  savedPath?: string,
  guarded = false,
): string {
  const pathValue = savedPath ?? memoryDaemonPath(home, uvxBin);
  const daemonEnvironmentXml = Object.entries(memoryDaemonEnvironment(home))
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
${[...(guarded ? managedLauncherPrefix() : []), uvxBin, ...DAEMON_ARGS].map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>WorkingDirectory</key>
  <string>${escapeXml(home)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(home)}</string>
    <key>PATH</key>
    <string>${escapeXml(pathValue)}</string>
    <key>LANG</key>
    <string>${LAUNCHAGENT_LANG}</string>
${daemonEnvironmentXml}
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logDir)}/mcp-memory.out.log</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logDir)}/mcp-memory.err.log</string>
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
      ? `\n    <key>AGENTBREW_NODE_BIN</key>\n    <string>${escapeXml(nodeOverride)}</string>`
      : "";
  const programArgsXml = maintainArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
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
    <string>${escapeXml(home)}</string>
    <key>PATH</key>
    <string>${escapeXml(pathValue)}</string>
    <key>LANG</key>
    <string>${LAUNCHAGENT_LANG}</string>
    <key>${MEMORY_MAINTENANCE_TRACE_ENV}</key>
    <string>1</string>${nodeOverrideXml}
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logDir)}/mcp-memory-maintain.out.log</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logDir)}/mcp-memory-maintain.err.log</string>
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

export interface MemoryDaemonPlist {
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

/** Why the loaded job's environment differs from the saved plist, or undefined when it matches. Names only, never values. */
function loadedEnvironmentMismatch(output: string, home: string, savedEnvironment: unknown): string | undefined {
  const block = /^\tenvironment = \{\n([\s\S]*?)^\t\}/m.exec(output)?.[1];
  if (!block) return "the job has no environment block";
  const entries = [...block.matchAll(/^\t\t([^\n]+?) => (.*)$/gm)];
  const env = Object.fromEntries(entries.map((entry) => [entry[1], entry[2]]));
  if (Object.keys(env).length !== entries.length) return "the job environment lists a variable twice";
  if (!savedEnvironment || typeof savedEnvironment !== "object") return "the saved plist has no EnvironmentVariables";
  const savedEnv = savedEnvironment as Record<string, unknown>;
  for (const key of ["PATH", "LANG"]) {
    if (env[key] !== savedEnv[key]) return `environment ${key} differs from the saved plist`;
  }
  const expected: Record<string, string> = { HOME: home, ...memoryDaemonEnvironment(home) };
  // A key agentbrew added later, missing from both the job and the saved plist, is an older
  // agentbrew shape; classifyMemoryDaemonPlist decides whether it may be upgraded.
  const olderMissing = (key: string) =>
    MEMORY_DAEMON_ENVIRONMENT_ADDED_LATER.includes(key) && env[key] === undefined && savedEnv[key] === undefined;
  const wrong = Object.keys(expected).find((key) => env[key] !== expected[key] && !olderMissing(key));
  if (wrong) return `environment ${wrong} differs from the value agentbrew sets`;
  const foreign = Object.keys(env).find(
    (key) =>
      /^(XDG_DATA_HOME|XDG_CONFIG_HOME|PYTHONPATH|PYTHONHOME|VIRTUAL_ENV)$/.test(key) ||
      (key.startsWith("MCP_") && expected[key] !== env[key]),
  );
  if (foreign) return `environment sets ${foreign}, which agentbrew does not`;
  for (const name of ["inherited environment", "default environment"]) {
    const inherited = new RegExp(`^\\t${name} = \\{\\n([\\s\\S]*?)^\\t\\}`, "m").exec(output)?.[1];
    if (inherited === undefined) return `the job has no ${name} block`;
    if (/^\t\t(?:MCP_|XDG_DATA_HOME|XDG_CONFIG_HOME|PYTHONPATH|PYTHONHOME|VIRTUAL_ENV)/m.test(inherited)) {
      return `the ${name} sets a memory or Python path variable`;
    }
  }
  return undefined;
}

/**
 * Compare `launchctl print` output for the memory job with its saved plist.
 * Returns the first mismatch as a plain sentence, or undefined when the launch
 * settings match. Pure: no launchctl call, so it runs on any platform.
 *
 * The `properties` line only needs `keepalive` and `runatload`. macOS adds
 * informational words to it (for example `managed LWCR`), and every setting that
 * matters is compared on its own line. Words such as `disabled` are ignored on
 * purpose. This compares launch settings only: it does not read `state` or
 * `last exit code`, and the old strict word list did not either (#2453).
 */
export function compareLoadedMemoryJob(
  stdout: string,
  saved: MemoryDaemonPlist | undefined,
  home: string,
  plistPath: string,
): string | undefined {
  const identity = parseLaunchctlJobIdentity(stdout);
  const workingDirectory = /^\tworking directory = (.+)$/m.exec(stdout)?.[1]?.trim();
  if (/^\troot directory = /m.test(stdout)) return "the job sets a root directory";
  if (identity.path !== plistPath) return "the job was loaded from a different plist path";
  if (identity.home !== home) return "environment HOME is not your home folder";
  if (workingDirectory !== home) return "working directory is not your home folder";
  const environment = loadedEnvironmentMismatch(stdout, home, saved?.EnvironmentVariables);
  if (environment) return environment;
  const args = /^\targuments = \{\n([\s\S]*?)^\t\}/m.exec(stdout)?.[1] ?? "";
  const values = args
    .split("\n")
    .map((value) => value.trim())
    .filter(Boolean);
  const savedArgs = saved?.ProgramArguments;
  if (!Array.isArray(savedArgs)) return "the saved plist has no readable ProgramArguments";
  const field = (name: string) => new RegExp(`^\\t${name} = (.*)$`, "m").exec(stdout)?.[1];
  const properties = field("properties")?.split(" | ") ?? [];
  const checks: { name: string; ok: boolean }[] = [
    { name: "arguments", ok: JSON.stringify(values) === JSON.stringify(savedArgs) },
    { name: "program", ok: field("program") === savedArgs[0] },
    { name: "stdout path", ok: field("stdout path") === saved?.StandardOutPath },
    { name: "stderr path", ok: field("stderr path") === saved?.StandardErrorPath },
    { name: "minimum runtime", ok: field("minimum runtime") === String(saved?.ThrottleInterval) },
    { name: "properties (keepalive)", ok: properties.includes("keepalive") },
    { name: "properties (runatload)", ok: properties.includes("runatload") },
  ];
  const failed = checks.find((check) => !check.ok);
  return failed ? `${failed.name} differs from the saved plist` : undefined;
}

type LoadedMemoryJob = { state: "loaded" | "absent" } | { state: "blocked"; detail: string };

const blockedJob = (detail: string): LoadedMemoryJob => ({ state: "blocked", detail });

function inspectLoadedMemoryJob(): LoadedMemoryJob {
  const job = probeLaunchctl(["print", `gui/${userInfo().uid}/${MEMORY_AGENT_LABEL}`], 5_000);
  if (!job) return blockedJob("launchctl print gave no answer");
  if (job.status !== 0 && job.status !== 113) return blockedJob(`launchctl print exited ${job.status}`);
  const customEnvironment = customLaunchdMemoryEnvironment();
  if (customEnvironment) return blockedJob(customEnvironment);
  if (job.status === 113) return { state: "absent" };
  const plistPath = memoryPlistPath();
  const detail = compareLoadedMemoryJob(job.stdout, readMemoryDaemonPlist(plistPath), homedir(), plistPath);
  return detail ? blockedJob(detail) : { state: "loaded" };
}

/** "foreign" carries a reason that names fields only, never values. */
export type MemoryDaemonPlistShape = "current" | "older" | { foreign: string };

/** `uvx` argument groups in spec order. Only a flag group other than `--from` (the pin) may be missing. */
function memoryUvxArgGroups(): { args: string[]; optional: boolean }[] {
  const spec: readonly string[] = MEMORY_UVX_ARGS;
  const groups: { args: string[]; optional: boolean }[] = [];
  for (let i = 0; i < spec.length; i++) {
    const arg = spec[i] as string;
    const next = spec[i + 1];
    const pair = arg.startsWith("--") && next !== undefined && !next.startsWith("--");
    groups.push({ args: pair ? [arg, next] : [arg], optional: arg.startsWith("--") && arg !== "--from" });
    if (pair) i++;
  }
  groups.push({ args: [...MEMORY_DAEMON_SERVER_ARGS], optional: false });
  return groups;
}

/**
 * True when `installed` is the spec arguments with whole optional groups removed,
 * in the same order. The pin may be one that agentbrew shipped before.
 */
function isOlderUvxArgs(installed: unknown[]): boolean {
  let at = 0;
  for (const group of memoryUvxArgGroups()) {
    const matches = (arg: string, offset: number) => {
      const found = installed[at + offset];
      return found === arg || (arg === MEMORY_PINNED_SPEC && MEMORY_OLDER_PINNED_SPECS.includes(found as string));
    };
    if (group.args.every(matches)) at += group.args.length;
    else if (!group.optional) return false;
  }
  return at === installed.length;
}

/**
 * Decide whether an installed memory plist is the current spec, an older
 * agentbrew shape, or foreign. Older shape: same label, paths, settings and
 * launcher; the pin is the current one or one agentbrew shipped before (#2494),
 * the arguments are the current ones with whole optional groups missing (for
 * example `--with tokenizers==...`, #2401), and the environment lacks only keys
 * agentbrew added later. Anything else is foreign. Pure: no launchctl call, so
 * it runs on any platform.
 */
export function classifyMemoryDaemonPlist(
  plist: MemoryDaemonPlist | undefined,
  home: string,
  uvxBin: string,
  logDir: string,
): MemoryDaemonPlistShape {
  const fixed = plist ? fixedFieldMismatch(plist, home, logDir) : "the plist cannot be read";
  if (!plist || fixed) return { foreign: fixed ?? "the plist cannot be read" };
  const env = memoryEnvironmentShape(plist.EnvironmentVariables, home);
  if (typeof env === "object") return env;
  const program = plist.ProgramArguments;
  const guarded = Array.isArray(program) && hasManagedLauncher(program);
  const moved = guarded && !isCurrentLauncher(program);
  const args = guarded ? program.slice(managedLauncherPrefix().length) : program;
  // The configured uvx is trusted; this check prevents switching launchers.
  if (!Array.isArray(args) || !isAbsolute(uvxBin) || basename(uvxBin) !== "uvx" || args[0] !== uvxBin) {
    return { foreign: "the launcher program differs" };
  }
  const pin = args[args.indexOf("--from") + 1];
  if (args.includes("--from") && pin !== MEMORY_PINNED_SPEC && !MEMORY_OLDER_PINNED_SPECS.includes(pin as string)) {
    return { foreign: "the package pin is not one agentbrew shipped" };
  }
  if (!isOlderUvxArgs(args.slice(1))) return { foreign: "the launch arguments differ" };
  const current = JSON.stringify(args.slice(1)) === JSON.stringify([...MEMORY_UVX_ARGS, ...MEMORY_DAEMON_SERVER_ARGS]);
  return env === "older" || moved || !current ? "older" : "current";
}

const PLIST_KEYS = [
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

/** Why the top-level keys or fixed fields differ from the spec, or undefined. */
function fixedFieldMismatch(plist: MemoryDaemonPlist, home: string, logDir: string): string | undefined {
  if (Object.keys(plist).length !== PLIST_KEYS.length || !PLIST_KEYS.every((key) => Object.hasOwn(plist, key))) {
    return "the plist has different top-level keys";
  }
  const same =
    plist.Label === MEMORY_AGENT_LABEL &&
    plist.RunAtLoad === true &&
    plist.KeepAlive === true &&
    plist.ThrottleInterval === 10 &&
    plist.StandardOutPath === join(logDir, "mcp-memory.out.log") &&
    plist.StandardErrorPath === join(logDir, "mcp-memory.err.log") &&
    plist.WorkingDirectory === home;
  return same ? undefined : "the label, log paths, working directory or launch settings differ";
}

/**
 * The environment is current when it holds every key agentbrew sets, older
 * when it only lacks keys agentbrew added later, foreign when a key is unknown or differs.
 * Reasons name keys only, never values.
 */
function memoryEnvironmentShape(environment: unknown, home: string): "current" | "older" | { foreign: string } {
  if (!environment || typeof environment !== "object") return { foreign: "the plist has no EnvironmentVariables" };
  const installed = environment as Record<string, unknown>;
  if (typeof installed.PATH !== "string" || !installed.PATH || installed.PATH.includes("\0")) {
    return { foreign: "environment PATH is missing or unreadable" };
  }
  const expected: Record<string, string> = { HOME: home, LANG: LAUNCHAGENT_LANG, ...memoryDaemonEnvironment(home) };
  for (const [key, value] of Object.entries(installed)) {
    if (key === "PATH") continue;
    if (!(key in expected)) return { foreign: `environment ${key} is not set by agentbrew` };
    if (expected[key] !== value) return { foreign: `environment ${key} differs from the value agentbrew sets` };
  }
  if (installed.HOME !== home || installed.LANG !== LAUNCHAGENT_LANG) {
    return { foreign: "environment HOME or LANG is missing" };
  }
  const missing = Object.keys(expected).filter((key) => !(key in installed));
  const unknownMissing = missing.find((key) => !MEMORY_DAEMON_ENVIRONMENT_ADDED_LATER.includes(key));
  if (unknownMissing) return { foreign: `environment ${unknownMissing} is missing` };
  return missing.length === 0 ? "current" : "older";
}

function installedMemoryJobPinMatches(plistPath: string): boolean {
  const pin = readMemoryJobPin(plistPath);
  return pin === undefined || pin === MEMORY_PINNED_SPEC;
}

function knownPathAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** The block reason when launchd sets a listed name (never the caller's shell), else undefined. */
function customLaunchdMemoryEnvironment(): string | undefined {
  return launchdMemoryEnvironmentBlock((name) => {
    const value = probeLaunchctl(["getenv", name], 5_000);
    return value && value.status === 0 ? value.stdout : undefined;
  });
}

/** What `dotenvGuardReason` needs to decide; plain values so the decision runs on any platform. */
export interface DotenvGuardInput {
  home: string;
  /** The dotenv files that exist, as absolute paths. */
  present: string[];
  loadedState: "loaded" | "absent";
  /** The saved plist's shape, or undefined when none could be read. */
  shape: MemoryDaemonPlistShape | undefined;
  pinMatches: boolean;
}

/**
 * The block reason when an upstream dotenv file could point the job at another
 * database and agentbrew would rewrite the daemon plist. A loaded job that
 * matches its plist, the current shape and the current pin is left as it is,
 * so the dotenv file puts nothing at risk and the guard does not apply.
 * Reasons name the file path only, never its contents.
 */
export function dotenvGuardReason(input: DotenvGuardInput): string | undefined {
  const { home, present, loadedState, shape, pinMatches } = input;
  if (present.length === 0) return undefined;
  if (loadedState === "loaded" && shape === "current" && pinMatches) return undefined;
  const names = present.map((path) => path.replace(home, "~")).join(" and ");
  const these = present.length === 1 ? "that file" : "those files";
  return `memory setup requires a verified database path when upstream dotenv files exist (${names}). Next: run \`agentbrew memory doctor\` to see which database the job uses. The file may hold the real path, so copy ${these} to a safe place first, and remove the original only if doctor shows the right database. Then run \`agentbrew sync\` again`;
}

function dotenvBlock(
  home: string,
  daemonPlist: string,
  uvxBin: string,
  logDir: string,
  loadedState: "loaded" | "absent",
): string | undefined {
  const present = [join(home, ".env"), join(home, ".mcp-memory", ".env")].filter((path) => !knownPathAbsent(path));
  if (present.length === 0) return undefined;
  // Outside any try: a ProbeTimeoutError must reach installMemoryLaunchAgents.
  const saved = loadedState === "loaded" && existsSync(daemonPlist) ? readMemoryDaemonPlist(daemonPlist) : undefined;
  const shape = saved ? classifyMemoryDaemonPlist(saved, home, uvxBin, logDir) : undefined;
  return dotenvGuardReason({
    home,
    present,
    loadedState,
    shape,
    pinMatches: installedMemoryJobPinMatches(daemonPlist),
  });
}

interface MemoryLaunchAgentInstallResult {
  installed: boolean;
  upgradeBlocked?: boolean;
  /** Set when an older plist was rewritten: the saved copy of the old plist, for `rollbackMemoryDaemonUpgrade`. */
  upgradeBackup?: string;
  /** Set with `upgradeBackup`: the database copy taken after the old service stopped. */
  upgradeDbBackup?: string;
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
export function installMemoryLaunchAgents(
  _legacyOptions: { adoptExisting?: boolean } = {},
): MemoryLaunchAgentInstallResult {
  return reconcileMemoryLaunchAgents(false);
}

export function upgradeMemoryLaunchAgents(options: { processWait?: ProcessWait } = {}): MemoryLaunchAgentInstallResult {
  return reconcileMemoryLaunchAgents(true, options.processWait);
}

function reconcileMemoryLaunchAgents(upgrade: boolean, processWait?: ProcessWait): MemoryLaunchAgentInstallResult {
  let release: (() => void) | undefined;
  try {
    if (upgrade) {
      release = acquireMemoryUpgradeLocks();
      if (!release) return { installed: false, upgradeBlocked: true, reason: MEMORY_DB_BUSY };
    }
    return installMemoryLaunchAgentsAfterProbes(upgrade, processWait);
  } catch (error) {
    if (!(error instanceof ProbeTimeoutError)) throw error;
    return {
      installed: false,
      upgradeBlocked: true,
      reason: `${error.message}; the memory job was not changed. Run agentbrew sync again when the Mac is less busy`,
    };
  } finally {
    release?.();
  }
}

const PRE_UPGRADE_DB = /^pre-upgrade-.*\.sqlite$/u;

export function newestPreUpgradeRestore(): { dbBackup: string; command: string } | undefined {
  const dir = defaultMemoryBackupsDir();
  if (!existsSync(dir)) return undefined;
  const name = readdirSync(dir)
    .filter((entry) => PRE_UPGRADE_DB.test(entry) && existsSync(join(dir, `${entry}.plist`)))
    .sort()
    .at(-1);
  return name ? { dbBackup: join(dir, name), command: "agentbrew memory rollback --confirm" } : undefined;
}

function failedUpgradeArchivePath(home: string): string {
  let time = Date.now();
  for (;;) {
    const stamp = new Date(time++).toISOString().replace(/[:.]/g, "-");
    const path = join(defaultMemoryBackupsDir(home), `failed-upgrade-${stamp}.sqlite`);
    if (["", "-wal", "-shm"].every((suffix) => !lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }))) return path;
  }
}

/** Stop the job and its process group before asking SQLite for exclusive access. */
export function rollbackMemoryDaemonUpgrade(
  backupPath: string,
  failure: string,
  dbBackup?: string,
  wait: ProcessWait = systemProcessWait,
  options: { preserveCurrent?: boolean } = {},
): string {
  const home = homedir();
  let archive: string | undefined;
  const kept = () => (archive && existsSync(archive) ? ` The failed upgrade database is kept at ${archive}.` : "");
  const stopped = (why: string) =>
    `${failure}; ${why}.${kept()} Close all memory clients and stop outside memory services, then retry \`agentbrew memory rollback --confirm\`.`;
  let release: (() => void) | undefined;
  try {
    if (!launchdTargetsThisHome()) return stopped("HOME is not the launchd home folder");
    release = acquireMemoryUpgradeLocks();
    if (!release) return stopped("a memory command is using the database");
    if (!dbBackup || backupPath !== `${dbBackup}.plist`) return stopped("no matching rollback pair is available");
    const savedPlist = readFileSync(backupPath, "utf8");
    const pid = daemonProcessId();
    if (pid === undefined) return stopped("launchd could not show the new memory process");
    unloadPlist(memoryPlistPath());
    if (isPlistLoaded(MEMORY_AGENT_LABEL)) return stopped("the new memory job did not stop");
    if (pid !== null && !processExited(pid, wait)) return stopped("the new memory process did not stop");
    // Revoke permission before restore. A failed restore must not start another writer.
    clearMemoryUpgrade(home);
    try {
      archive = options.preserveCurrent === false ? undefined : failedUpgradeArchivePath(home);
      restoreUpgradeSnapshot(defaultMemoryDbPath(home), dbBackup, archive);
    } catch {
      return stopped("SQLite could not restore the verified copy with exclusive access");
    }
    if (!savedPlist || readMemoryJobPin(backupPath) === MEMORY_PINNED_SPEC) {
      rmSync(memoryPlistPath(), { force: true });
      return `${failure}; the database was restored and the memory job stays stopped.${kept()}`;
    }
    const restored = reconcilePlist(memoryPlistPath(), MEMORY_AGENT_LABEL, savedPlist, { required: true });
    return restored.loaded
      ? `${failure}; the previous database and memory job were restored.${kept()}`
      : stopped("the database was restored but the previous job did not load");
  } catch {
    return stopped("the previous database and job could not be restored");
  } finally {
    release?.();
  }
}

/** True unless launchd shows that no maintenance run is active. */
function maintenanceMayBeRunning(): boolean {
  let job: ReturnType<typeof probeLaunchctl>;
  try {
    job = probeLaunchctl(["print", `gui/${userInfo().uid}/${MEMORY_MAINTAIN_LABEL}`], 5_000);
  } catch (error) {
    if (!(error instanceof ProbeTimeoutError)) throw error;
    return true;
  }
  if (!job) return true;
  if (job.status === 113) return false;
  return job.status !== 0 || /^\tstate = running$/m.test(job.stdout);
}

const PRE_UPGRADE_KEEP = 3;

/** Remove copies that a killed run left half written. The caller holds the database lock. */
function removeUnverifiedCopies(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (/^pre-upgrade-.*\.sqlite\.unverified/u.test(name)) rmSync(join(dir, name), { force: true });
  }
}

/**
 * Keep `newest` and the next newest copies, so upgrades cannot fill the disk.
 * An older copy goes only when it is readable and holds no more active rows than
 * `newest`: after an upgrade that lost rows, it can be the only full copy.
 */
function prunePreUpgradeCopies(newest: string): void {
  const dir = dirname(newest);
  const older = readdirSync(dir)
    .filter((name) => PRE_UPGRADE_DB.test(name) && name !== basename(newest))
    .sort()
    .reverse();
  const rows = verifySqliteBackup(newest).activeCount;
  if (rows === undefined) return;
  for (const name of older.slice(PRE_UPGRADE_KEEP - 1)) {
    const held = verifySqliteBackup(join(dir, name)).activeCount;
    if (held !== undefined && held <= rows) {
      rmSync(join(dir, name), { force: true });
      rmSync(join(dir, `${name}.plist`), { force: true });
    }
  }
}

/** Publish the verified database and its matching plist without replacing either file. */
function writePreUpgradePair(home: string, daemonPlist: string): string | undefined {
  if (!lstatSync(defaultMemoryDbPath(home), { throwIfNoEntry: false })?.isFile()) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = join(defaultMemoryBackupsDir(home), `pre-upgrade-${stamp}.sqlite`);
  // Copy under another name first: a file with the pre-upgrade name is always verified.
  const unverified = `${dest}.unverified-${randomUUID()}`;
  const stagedPlist = `${unverified}.plist`;
  try {
    removeUnverifiedCopies(dirname(dest));
    sqliteBackup(defaultMemoryDbPath(home), unverified, { exclusive: true });
    if (!verifyUpgradeSnapshot(defaultMemoryDbPath(home), unverified)) return undefined;
    writeFileSync(stagedPlist, existsSync(daemonPlist) ? readFileSync(daemonPlist, "utf8") : "", {
      flag: "wx",
      mode: 0o600,
    });
    linkSync(unverified, dest);
    try {
      linkSync(stagedPlist, `${dest}.plist`);
    } catch (error) {
      // We own the database link because linkSync cannot replace a file.
      rmSync(dest, { force: true });
      throw error;
    }
    prunePreUpgradeCopies(dest);
    return dest;
  } catch {
    return undefined;
  } finally {
    for (const file of [unverified, `${unverified}-wal`, `${unverified}-shm`, stagedPlist]) {
      rmSync(file, { force: true });
    }
  }
}

/** Start a job again from the plist that is on disk. True when it loaded. */
function reloadJob(plistPath: string, label: string, required: boolean): boolean {
  return reconcilePlist(plistPath, label, readFileSync(plistPath, "utf-8"), { required }).loaded;
}

/** How an upgrade waits for the old service process. Tests give a fake clock. */
export interface ProcessWait {
  now(): number;
  sleep(ms: number): void;
  alive(pid: number): boolean;
}

const STOP_TIMEOUT_MS = 20_000;
const STOP_POLL_MS = 200;

const systemProcessWait: ProcessWait = {
  now: () => performance.now(),
  sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  // The job leads its process group, so the group also covers the Python child of uvx.
  alive: (pid) => processExists(pid) || processExists(-pid),
};

/** `launchctl unload` does not wait for the process, so poll until it is gone. */
function processExited(pid: number, wait: ProcessWait): boolean {
  const deadline = wait.now() + STOP_TIMEOUT_MS;
  while (wait.alive(pid)) {
    if (wait.now() >= deadline) return false;
    wait.sleep(STOP_POLL_MS);
  }
  return true;
}

/** The daemon's process ID: null when launchd lists no process, undefined when launchd cannot say. */
function daemonProcessId(): number | null | undefined {
  let job: ReturnType<typeof probeLaunchctl>;
  try {
    job = probeLaunchctl(["print", `gui/${userInfo().uid}/${MEMORY_AGENT_LABEL}`], 5_000);
  } catch (error) {
    if (!(error instanceof ProbeTimeoutError)) throw error;
    return undefined;
  }
  if (job?.status === 113) return null;
  if (job?.status !== 0) return undefined;
  const pid = /^\tpid = (\d+)$/m.exec(job.stdout)?.[1];
  return pid ? Number(pid) : null;
}

interface QuietDatabase {
  dbBackup: string;
  /** Load the maintenance job again when the upgrade does not go on to reconcile it. */
  restartMaintenance: () => void;
  restartDaemon: () => boolean;
}

/**
 * Make the database quiet for an upgrade: no memory command or maintenance run,
 * the old service stopped, and a new verified copy of what it left behind. When
 * a step fails, the stopped jobs are started again and the reason comes back.
 */
function quietDatabaseForUpgrade(
  home: string,
  daemonPlist: string,
  wait: ProcessWait,
): QuietDatabase | { why: string } {
  let restartMaintenance = () => {};
  let restartDaemon = () => true;
  const giveUp = (why: string) => {
    const reloaded = restartDaemon();
    restartMaintenance();
    return {
      why: reloaded ? why : `${why}. The old job did not load again. Next: run \`launchctl load ${daemonPlist}\``,
    };
  };
  if (maintenanceMayBeRunning()) {
    return giveUp("memory maintenance is running or launchd could not say. Next: run `agentbrew sync` again later");
  }
  const maintain = maintainPlistPath();
  if (isPlistLoaded(MEMORY_MAINTAIN_LABEL)) {
    unloadPlist(maintain);
    restartMaintenance = () => void reloadJob(maintain, MEMORY_MAINTAIN_LABEL, false);
  }
  // Read before the unload: afterwards launchd no longer names the process.
  const pid = daemonProcessId();
  if (pid === undefined) return giveUp("launchd could not show the old memory process");
  unloadPlist(daemonPlist);
  if (isPlistLoaded(MEMORY_AGENT_LABEL)) return giveUp("the old memory job did not stop");
  if (existsSync(daemonPlist)) restartDaemon = () => reloadJob(daemonPlist, MEMORY_AGENT_LABEL, true);
  if (pid !== null && !processExited(pid, wait)) {
    restartDaemon = () => true;
    return giveUp(
      `the old memory process did not stop within ${STOP_TIMEOUT_MS / 1000} s. Stop the remaining process, then run \`agentbrew memory upgrade\` again`,
    );
  }
  const dbBackup = writePreUpgradePair(home, daemonPlist);
  if (!dbBackup) return giveUp("the backup of the stopped database could not be verified");
  return { dbBackup, restartMaintenance, restartDaemon };
}

/** The next step for a job that agentbrew will not rewrite because of its pin. */
const UNKNOWN_PIN_NEXT =
  ". Next: run `agentbrew memory doctor` to compare the installed and expected pins. If the installed pin is newer, update agentbrew";

type DaemonReconcile =
  | { daemon: ReconcilePlistResult; upgradeBackup?: string; upgradeDbBackup?: string }
  | { blocked: MemoryLaunchAgentInstallResult };

const UPGRADE_READY_TIMEOUT_MS = 120_000;
const UPGRADE_PROBE_TIMEOUT_MS = 1_000;

/** Check MCP itself during the pending authorization, before opening the client gate. */
function waitForUpgradedMemory(wait: ProcessWait): boolean {
  const request = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "agentbrew-upgrade", version: "1" },
    },
  });
  const deadline = wait.now() + UPGRADE_READY_TIMEOUT_MS;
  let remaining = UPGRADE_READY_TIMEOUT_MS;
  while (remaining > 0) {
    // spawnProbe may take its first timeout plus a retry at three times that limit.
    const attemptMs = Math.floor(Math.min(UPGRADE_PROBE_TIMEOUT_MS, remaining / 4));
    if (attemptMs > 0 && upgradedMemoryAnswers(request, attemptMs) && wait.now() <= deadline) return true;
    remaining = deadline - wait.now();
    if (remaining > 0) wait.sleep(Math.min(500, remaining));
    remaining = deadline - wait.now();
  }
  return upgradedMemoryAnswers(request, UPGRADE_PROBE_TIMEOUT_MS);
}

function upgradedMemoryAnswers(request: string, timeoutMs: number): boolean {
  try {
    const response = spawnProbe(
      "/usr/bin/curl",
      [
        "--disable",
        "--noproxy",
        "*",
        "--silent",
        "--fail",
        "--max-time",
        String(timeoutMs / 1000),
        "--header",
        "Content-Type: application/json",
        "--header",
        "Accept: application/json, text/event-stream",
        "--data-binary",
        request,
        MEMORY_MCP_URL,
      ],
      timeoutMs,
    );
    if (response?.status !== 0) return false;
    const frame = parseMcpResponseBody(response.stdout);
    const result = frame?.result as { protocolVersion?: unknown; serverInfo?: { name?: unknown } } | undefined;
    return (
      frame?.jsonrpc === "2.0" &&
      frame.id === 1 &&
      !frame.error &&
      typeof result?.protocolVersion === "string" &&
      result.serverInfo?.name === MEMORY_MANAGED_SERVER_NAME
    );
  } catch (error) {
    if (error instanceof ProbeTimeoutError) return false;
    throw error;
  }
}

/**
 * Fill the new cache, stop the old job, and save its rollback pair.
 * Commit the upgrade only after the new job answers MCP.
 */
function upgradeDaemonJob(input: {
  daemonPlist: string;
  home: string;
  uvxBin: string;
  content: string;
  wait: ProcessWait;
}): DaemonReconcile {
  const { daemonPlist, home, uvxBin, content, wait } = input;
  const blocked = (reason: string): DaemonReconcile => ({
    blocked: { installed: false, upgradeBlocked: true, reason },
  });
  if (!fillMemoryUvCache(uvxBin, memoryUvCacheDir(home))) {
    return blocked(
      `memory upgrade did not start: the memory service did not download into its new uv cache in time, so the old job keeps running. It needs the network once. Next: run \`agentbrew memory upgrade\` again`,
    );
  }
  const quiet = quietDatabaseForUpgrade(home, daemonPlist, wait);
  if ("why" in quiet) return blocked(`memory upgrade did not start: ${quiet.why}`);
  const upgradeBackup = `${quiet.dbBackup}.plist`;
  try {
    const policyBlock = codexMemoryToolPolicyBlock();
    if (policyBlock) {
      quiet.restartDaemon();
      quiet.restartMaintenance();
      return blocked(policyBlock);
    }
    let daemon: ReconcilePlistResult;
    try {
      const revoke = authorizeMemoryUpgradeStart(home);
      try {
        daemon = reconcilePlist(daemonPlist, MEMORY_AGENT_LABEL, content, { required: true });
        if (daemon.loaded && waitForUpgradedMemory(wait)) {
          recordMemoryUpgrade(home);
          return { daemon, upgradeBackup, upgradeDbBackup: quiet.dbBackup };
        }
      } finally {
        revoke();
      }
    } catch (error) {
      daemon = { changed: true, loaded: false, disabled: false, reloaded: false, error: launchctlErrorText(error) };
    }
    const failure = daemon.loaded
      ? `the upgraded memory job did not answer MCP within ${UPGRADE_READY_TIMEOUT_MS / 1000} s`
      : `the upgraded memory job did not load (${daemon.error ?? "it did not appear in launchd"})`;
    const reason = rollbackMemoryDaemonUpgrade(upgradeBackup, failure, quiet.dbBackup, wait);
    quiet.restartMaintenance();
    return blocked(reason);
  } catch {
    quiet.restartDaemon();
    quiet.restartMaintenance();
    return blocked("the upgrade could not finish checking the saved pair and job");
  }
}

/**
 * Rewrite or keep the daemon plist. An older agentbrew shape is rewritten only
 * with a fresh verified backup (see `upgradeDaemonJob`).
 */
function reconcileDaemonJob(input: {
  daemonPlist: string;
  home: string;
  logDir: string;
  uvxBin: string;
  loadedState: "loaded" | "absent";
  upgradeOlderShape: boolean;
  processWait: ProcessWait;
}): DaemonReconcile {
  const { daemonPlist, home, logDir, uvxBin } = input;
  // Outside any try: a ProbeTimeoutError must reach installMemoryLaunchAgents.
  const exists = existsSync(daemonPlist);
  const saved = exists ? readMemoryDaemonPlist(daemonPlist) : undefined;
  const shape = exists ? classifyMemoryDaemonPlist(saved, home, uvxBin, logDir) : "current";
  const blocked = (reason: string): DaemonReconcile => ({
    blocked: { installed: false, upgradeBlocked: true, reason },
  });
  if (typeof shape === "object") {
    const next = shape.foreign.includes("package pin") ? UNKNOWN_PIN_NEXT : "";
    return blocked(`memory upgrade refused: ${shape.foreign}${next}`);
  }
  const guard = memoryDbBlockReason(home);
  if (guard && !input.upgradeOlderShape) return blocked(guard);
  const savedEnv = saved?.EnvironmentVariables as Record<string, unknown> | undefined;
  const savedPath = typeof savedEnv?.PATH === "string" ? savedEnv.PATH : undefined;
  if (!guard && input.loadedState === "loaded" && saved && shape === "current") {
    return { daemon: { changed: false, loaded: true, disabled: false, reloaded: false } };
  }
  const content = buildMemoryDaemonPlist(home, logDir, uvxBin, savedPath, true);
  if (guard && input.upgradeOlderShape && existsSync(defaultMemoryDbPath(home))) {
    return upgradeDaemonJob({ daemonPlist, home, uvxBin, content, wait: input.processWait });
  }
  return { daemon: reconcilePlist(daemonPlist, MEMORY_AGENT_LABEL, content, { required: true }) };
}

function installMemoryLaunchAgentsAfterProbes(
  upgrade: boolean,
  processWait?: ProcessWait,
): MemoryLaunchAgentInstallResult {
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
  const guard = memoryDbBlockReason(home);
  if (guard && !upgrade) return { installed: false, upgradeBlocked: true, reason: guard };
  if (
    !existsSync(daemonPlist) &&
    [join(home, ".env"), join(home, ".mcp-memory", ".env")].some((path) => !knownPathAbsent(path))
  ) {
    return {
      installed: false,
      upgradeBlocked: true,
      reason: "Move aside the memory dotenv file before starting the managed service.",
    };
  }
  const loadedJob = inspectLoadedMemoryJob();
  if (loadedJob.state === "blocked") {
    return {
      installed: false,
      upgradeBlocked: true,
      reason: `memory upgrade requires a protected backup and a verified job: ${loadedJob.detail}. Next: run \`launchctl print gui/$(id -u)/${MEMORY_AGENT_LABEL}\` to see the job. If it looks right, file it with \`agentbrew report\``,
    };
  }
  const dotenvReason = dotenvBlock(home, daemonPlist, uvxBin, logDir, loadedJob.state);
  if (dotenvReason) return { installed: false, upgradeBlocked: true, reason: dotenvReason };
  const reconciled = reconcileDaemonJob({
    daemonPlist,
    home,
    logDir,
    uvxBin,
    loadedState: loadedJob.state,
    upgradeOlderShape: upgrade === true,
    processWait: processWait ?? systemProcessWait,
  });
  if ("blocked" in reconciled) return reconciled.blocked;
  const { daemon, upgradeBackup, upgradeDbBackup } = reconciled;

  const maintain = maintainPlistPath();
  const maintenance = reconcilePlist(maintain, MEMORY_MAINTAIN_LABEL, buildMaintainPlist(home, pathValue, logDir), {
    required: false,
  });
  rmSync(memoryDisableReceiptPath(home), { force: true });

  return {
    installed: true,
    ...(upgradeBackup ? { upgradeBackup, upgradeDbBackup } : {}),
    changed: daemon.changed || maintenance.changed,
    daemonRestarted: daemon.changed,
    daemonLoaded: daemon.loaded,
    ...daemonLoadFailure(daemon),
    maintainLoaded: maintenance.loaded,
    maintainDisabled: maintenance.disabled,
    maintainReloaded: maintenance.reloaded,
  };
}

export function uninstallMemoryLaunchAgents(): void {
  if (!memoryLaunchAgentSupported()) return;
  if (!launchdTargetsThisHome()) throw new Error("HOME is not the launchd home folder");
  const release = acquireMemoryDbLock();
  if (!release) throw new Error(MEMORY_DB_BUSY);
  try {
    for (const plist of [memoryPlistPath(), maintainPlistPath()]) {
      if (!existsSync(plist)) continue;
      unloadPlist(plist);
      unlinkSync(plist);
    }
  } finally {
    release();
  }
}

export function kickstartMemoryDaemon(): boolean {
  if (!memoryLaunchAgentSupported() || !launchdTargetsThisHome()) return false;
  const release = acquireMemoryDbLock();
  if (!release) return false;
  try {
    if (memoryDbBlockReason()) return false;
    runLaunchctl(["kickstart", "-k", `gui/${userInfo().uid}/${MEMORY_AGENT_LABEL}`], {
      stdio: "pipe",
    });
    return true;
  } catch {
    // best effort
    return false;
  } finally {
    release();
  }
}

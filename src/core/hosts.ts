import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandHome } from "../utils.js";
import { logSkipped } from "./logger.js";

/**
 * Hosts are apps that run agents and change where the agents read config.
 * A host is not an agent: agentbrew does not sync into it. Detection reads
 * only env vars and files, never a host socket, so it stays cheap enough for
 * `agentbrew status`.
 */

export interface CodexHome {
  path: string;
  exists: boolean;
}

/** Orca (com.stablyai.orca) runs Claude Code and Codex in its own panes. */
export interface OrcaHost {
  version?: string;
  /** True when this process runs inside an Orca pane (Orca env is set). */
  inSession: boolean;
  appPath?: string;
  userDataPath: string;
  /** Codex reads `system` in a terminal and `orca` in an Orca Codex pane. */
  codexHomes: { system: CodexHome; orca: CodexHome };
  warnings: string[];
}

export interface Hosts {
  orca: OrcaHost | null;
}

interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Default app locations, searched after the paths from the Orca CLI env vars. */
  appPaths?: string[];
  platform?: NodeJS.Platform;
}

const ORCA_BUNDLE_ID = "com.stablyai.orca";

function defaultAppPaths(home: string): string[] {
  return ["/Applications/Orca.app", join(home, "Applications", "Orca.app")];
}

/** The `.app` folder that holds an Orca CLI path, such as `<app>/Contents/Resources/bin/orca`. */
function appFromCliPath(path: string | undefined): string | undefined {
  return path ? expandHome(path).match(/^(.*\.app)\/Contents\/Resources\/bin(?:\/|$)/)?.[1] : undefined;
}

/** App paths to search, in order: CLI hints, explicit setting, then defaults. */
function candidateAppPaths(env: NodeJS.ProcessEnv, defaults: string[]): string[] {
  const fromCli = [env.ORCA_CLI_COMMAND, env.ORCA_CLI_BIN_DIR].map(appFromCliPath);
  const paths = fromCli.filter((path): path is string => Boolean(path));
  if (env.AGENTBREW_ORCA_APP_PATH) paths.push(expandHome(env.AGENTBREW_ORCA_APP_PATH));
  return [...new Set([...paths, ...defaults])];
}

function plistString(plist: string, key: string): string | undefined {
  return plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`))?.[1];
}

/** Read an app's Info.plist (XML form). Returns undefined unless it is the Orca bundle. */
function readOrcaBundle(appPath: string): { version?: string } | undefined {
  const plistPath = join(appPath, "Contents", "Info.plist");
  if (!existsSync(plistPath)) return undefined;
  try {
    const plist = readFileSync(plistPath, "utf8");
    if (plistString(plist, "CFBundleIdentifier") !== ORCA_BUNDLE_ID) return undefined;
    return { version: plistString(plist, "CFBundleShortVersionString") };
  } catch (e) {
    logSkipped("hosts/readOrcaBundle", e);
    return undefined;
  }
}

/** Electron's default user-data dir for an app named orca. */
function defaultUserDataPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "orca");
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "orca");
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "orca");
}

/**
 * Detect Orca from its env vars and app path. Returns null when Orca is absent.
 * The env vars apply on every platform; the app bundle probe runs only on macOS.
 */
export function detectOrcaHost(options: DetectOptions = {}): OrcaHost | null {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const candidates = platform === "darwin" ? candidateAppPaths(env, options.appPaths ?? defaultAppPaths(home)) : [];
  let appPath: string | undefined;
  let bundle: { version?: string } | undefined;
  for (const candidate of candidates) {
    bundle = readOrcaBundle(candidate);
    if (bundle) {
      appPath = candidate;
      break;
    }
  }
  const inSession = Boolean(env.ORCA_APP_VERSION || env.ORCA_USER_DATA_PATH);
  if (!inSession && !appPath) return null;

  const warnings: string[] = [];
  if (inSession && candidates.length > 0 && !appPath) {
    warnings.push(`Orca env is set, but no Orca.app (${ORCA_BUNDLE_ID}) is at ${candidates.join(" or ")}`);
  }
  const userDataPath = env.ORCA_USER_DATA_PATH
    ? expandHome(env.ORCA_USER_DATA_PATH)
    : defaultUserDataPath(platform, env, home);
  const systemCodex = join(home, ".codex");
  const orcaCodex = join(userDataPath, "codex-runtime-home", "home");
  return {
    version: env.ORCA_APP_VERSION || bundle?.version,
    inSession,
    appPath,
    userDataPath,
    codexHomes: {
      system: { path: systemCodex, exists: existsSync(systemCodex) },
      orca: { path: orcaCodex, exists: existsSync(orcaCodex) },
    },
    warnings,
  };
}

/** Every host agentbrew knows about, for `agentbrew status`. */
export function detectHosts(): Hosts {
  return { orca: detectOrcaHost() };
}

function tildify(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function codexHomeLine(label: string, codexHome: CodexHome, home: string): string {
  return `Codex home (${label}) ${tildify(codexHome.path, home)}${codexHome.exists ? "" : " (missing)"}`;
}

/** Human-readable lines for `agentbrew status`. */
export function orcaHostLines(host: OrcaHost, home = homedir()): string[] {
  const where = host.inSession ? "in an Orca session" : "installed, not in an Orca session";
  return [
    `Orca ${host.version ?? "(version unknown)"} (${where})`,
    `user data ${tildify(host.userDataPath, home)}`,
    codexHomeLine("system", host.codexHomes.system, home),
    codexHomeLine("Orca", host.codexHomes.orca, home),
  ];
}

/** key=value lines for `agentbrew status --ci`. */
export function orcaHostCiLines(host: OrcaHost): string[] {
  return [
    `host=orca version=${host.version ?? "unknown"} session=${host.inSession ? 1 : 0}`,
    `orca-user-data=${host.userDataPath}`,
    `orca-codex-home-system=${host.codexHomes.system.path}`,
    `orca-codex-home-orca=${host.codexHomes.orca.path}`,
  ];
}

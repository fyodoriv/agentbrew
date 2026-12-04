import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  appPaths?: string[];
}

function defaultAppPaths(home: string): string[] {
  return ["/Applications/Orca.app", join(home, "Applications", "Orca.app")];
}

/** Read CFBundleShortVersionString from the app's Info.plist (XML form). */
function readAppVersion(appPath: string): string | undefined {
  try {
    const plist = readFileSync(join(appPath, "Contents", "Info.plist"), "utf8");
    return plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
  } catch (e) {
    logSkipped("hosts/readAppVersion", e);
    return undefined;
  }
}

/** Detect Orca from its env vars and app path. Returns null when Orca is absent. */
export function detectOrcaHost(options: DetectOptions = {}): OrcaHost | null {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const appPath = (options.appPaths ?? defaultAppPaths(home)).find((path) => existsSync(path));
  const inSession = Boolean(env.ORCA_APP_VERSION || env.ORCA_USER_DATA_PATH);
  if (!inSession && !appPath) return null;

  const warnings: string[] = [];
  if (inSession && !appPath) {
    const searched = (options.appPaths ?? defaultAppPaths(home)).join(" or ");
    warnings.push(`Orca env is set, but Orca.app is not at ${searched}`);
  }
  const userDataPath = env.ORCA_USER_DATA_PATH || join(home, "Library", "Application Support", "orca");
  const systemCodex = join(home, ".codex");
  const orcaCodex = join(userDataPath, "codex-runtime-home", "home");
  return {
    version: env.ORCA_APP_VERSION || (appPath ? readAppVersion(appPath) : undefined),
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

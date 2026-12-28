/**
 * Which release this install is, which one is newest, and the command that gets
 * it. Releases are on GitHub; the npm registry package is frozen.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { logSkipped } from "./core/logger.js";

const RELEASES = "https://github.com/fyodoriv/agentbrew/releases";
const LATEST_API = "https://api.github.com/repos/fyodoriv/agentbrew/releases/latest";

export type InstallKind = "homebrew" | "clone" | "npx" | "npm";

/** The package folder of the running CLI. */
export const PACKAGE_ROOT = join(import.meta.dirname, "..");

export function installKind(root: string): InstallKind {
  const path = existsSync(root) ? realpathSync(root) : root;
  if (/[\\/]Cellar[\\/]agentbrew[\\/]/.test(path)) return "homebrew";
  if (existsSync(join(path, ".git"))) return "clone";
  // Match the whole segment: a folder such as `speed-up-npx-biome` is not npx.
  return /[\\/]_npx[\\/]/.test(path) ? "npx" : "npm";
}

/** The release this install holds. A clone's package.json has no release version: its tag does. */
export function currentVersion(root: string): string | undefined {
  try {
    const version =
      installKind(root) === "clone"
        ? execFileSync("git", ["-C", root, "describe", "--tags", "--match", "v*", "--abbrev=0"], {
            stdio: "pipe",
            timeout: 5_000,
            encoding: "utf-8",
          })
        : (JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as { version: string }).version;
    return semver.valid(version.trim()) ?? undefined;
  } catch (e) {
    logSkipped("release/current", e);
    return undefined;
  }
}

/** The newest GitHub release, or nothing when GitHub does not answer in time. */
export function latestRelease(timeoutSeconds: number): string | undefined {
  try {
    const body = execFileSync("curl", ["-fsS", "--max-time", String(timeoutSeconds), LATEST_API], {
      stdio: "pipe",
      timeout: (timeoutSeconds + 1) * 1000,
      encoding: "utf-8",
    });
    return semver.valid((JSON.parse(body) as { tag_name?: string }).tag_name) ?? undefined;
  } catch (e) {
    logSkipped("release/latest", e);
    return undefined;
  }
}

export function upgradeCommand(root: string, latest: string | undefined): string {
  switch (installKind(root)) {
    case "homebrew":
      return "brew upgrade fyodoriv/tap/agentbrew";
    case "clone":
      return `cd "${root}" && git pull --ff-only && npm ci && npm run build`;
    default:
      return latest
        ? `npm install -g ${RELEASES}/download/v${latest}/agentbrew-${latest}.tgz`
        : `npm install -g <the .tgz file of the newest release at ${RELEASES}/latest>`;
  }
}

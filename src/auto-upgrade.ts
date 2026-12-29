import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import semver from "semver";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { logSkipped } from "./core/logger.js";
import { currentVersion, installKind, latestRelease, PACKAGE_ROOT, upgradeCommand } from "./release.js";
import { expandHome } from "./utils.js";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const CACHE_FILE = "upgrade-check.json";

interface UpgradeCache {
  checkedAt: string;
  /** Absent when the last automatic lookup failed. */
  latestVersion?: string;
}

function getCachePath(): string {
  return join(expandHome("~/.config/agentbrew"), CACHE_FILE);
}

function readCache(): UpgradeCache | undefined {
  const path = getCachePath();
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as UpgradeCache;
  } catch (e) {
    logSkipped("auto-upgrade/parse", e);
    return undefined;
  }
}

function writeCache(latest: string | undefined): void {
  const path = getCachePath();
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileAtomicSync(path, JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: latest }));
  } catch (e) {
    logSkipped("auto-upgrade/writeFileSync", e);
    // Best effort
  }
}

function isCacheFresh(cache: UpgradeCache): boolean {
  return Date.now() - new Date(cache.checkedAt).getTime() < CHECK_INTERVAL_MS;
}

/**
 * Check for a newer release (at most once per 24h) and print the command that
 * gets it. Failed attempts also count toward the interval. Skip npx installs.
 */
export function checkForAutoUpgrade(output: (message: string) => void = console.log, root = PACKAGE_ROOT): void {
  try {
    if (installKind(root) === "npx") return;

    const current = currentVersion(root);
    if (!current) return;

    const cache = readCache();
    let latest: string | undefined;
    if (cache && isCacheFresh(cache)) {
      latest = cache.latestVersion;
    } else {
      latest = latestRelease(3);
      writeCache(latest);
    }
    if (!latest || !semver.gt(latest, current)) return;

    output(chalk.dim(`  Update available: agentbrew ${current} → ${latest} (run: ${upgradeCommand(root, latest)})`));
  } catch (e) {
    logSkipped("auto-upgrade/log", e);
    // Never fail the user's command because of an upgrade check
  }
}

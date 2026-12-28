/**
 * The copy of a plugin that an agent installed for itself (#1545).
 *
 * Claude Code keeps its own copy of each plugin in agentbrew's marketplace,
 * so publishing a new version does not change what it runs. Only Claude
 * Code's own command does. Other agents get plain files from sync.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { ICON_SUCCESS } from "../ui/output.js";
import { MARKETPLACE_NAME, marketplaceDir } from "./claude-native.js";

interface InstalledCopy {
  scope?: unknown;
  version?: unknown;
}

const UPDATE_TIMEOUT_MS = 60_000;

function readJson<T>(path: string): T | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as T) : undefined;
}

function publishedVersion(name: string): string | undefined {
  const market = readJson<{ plugins?: { name?: string; version?: string }[] }>(
    join(marketplaceDir(), ".claude-plugin", "marketplace.json"),
  );
  return market?.plugins?.find((p) => p.name === name)?.version;
}

function installedCopies(key: string): InstalledCopy[] {
  const registry = readJson<{ plugins?: Record<string, InstalledCopy[]> }>(
    join(homedir(), ".claude", "plugins", "installed_plugins.json"),
  );
  return registry?.plugins?.[key] ?? [];
}

/** Run Claude Code's update. Its output is dropped: it can hold tokens or private addresses. */
function runClaudeUpdate(key: string): void {
  try {
    execFileSync(process.env.AGENTBREW_CLAUDE_BIN || "claude", ["plugin", "update", key, "--scope", "user"], {
      stdio: "ignore",
      timeout: UPDATE_TIMEOUT_MS,
    });
  } catch {
    // The caller reads the installed version again and reports a stale copy.
  }
}

function stale(detail: string): void {
  console.error(chalk.red(`✗ stale in claude-code: ${detail}`));
  process.exitCode = 1;
}

/**
 * Bring Claude Code's installed copy of plugin `name` to the published
 * version. When that fails, name the stale copy and the command, and set a
 * non-zero exit code. Never throws: agentbrew's own update already happened.
 */
export function refreshClaudeCopy(name: string): void {
  const key = `${name}@${MARKETPLACE_NAME}`;
  const command = (scope: string) => `claude plugin update ${key} --scope ${scope}`;
  try {
    const wanted = publishedVersion(name);
    if (!wanted) return;
    const behind = () => installedCopies(key).filter((copy) => copy.version !== wanted);
    const before = behind();
    if (before.length === 0) return;
    if (before.some((copy) => copy.scope === "user")) runClaudeUpdate(key);
    const after = behind();
    if (after.length === 0) {
      console.log(`${ICON_SUCCESS} Claude Code's copy of ${key} is now ${wanted}. Restart Claude Code to apply it.`);
      return;
    }
    for (const copy of after) {
      const scope = copy.scope === "project" || copy.scope === "local" ? copy.scope : "user";
      const where = scope === "user" ? "" : " in that project's folder";
      stale(`the ${scope} copy of ${key} is not ${wanted}. Run${where}: ${command(scope)}`);
    }
  } catch {
    stale(`could not check the installed copy of ${key}. Run: ${command("user")}`);
  }
}

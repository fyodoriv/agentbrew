/**
 * The copy of a plugin that an agent installed for itself (#1545).
 *
 * Claude Code keeps its own copy of each plugin in agentbrew's marketplace,
 * so publishing a new version does not change what it runs. Only Claude
 * Code's own command does. Other agents get plain files from sync.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { resolveAgentYamlPath } from "../core/agents.js";
import { ICON_SUCCESS } from "../ui/output.js";
import { expandHome } from "../utils.js";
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
    // The same folder as the `claude` command: CLAUDE_CONFIG_DIR counts.
    expandHome(resolveAgentYamlPath("~/.claude/plugins/installed_plugins.json")),
  );
  return registry?.plugins?.[key] ?? [];
}

function scopeOf(copy: InstalledCopy): "user" | "project" | "local" {
  return copy.scope === "project" || copy.scope === "local" ? copy.scope : "user";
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
    const before = installedCopies(key).filter((copy) => copy.version !== wanted);
    if (before.length === 0) return;
    const scopes = [...new Set(before.map(scopeOf))];
    if (scopes.includes("user")) runClaudeUpdate(key);
    const now = installedCopies(key);
    let repaired = true;
    for (const scope of scopes) {
      const copies = now.filter((copy) => scopeOf(copy) === scope);
      // A copy that left the list is not proof of an update.
      if (copies.length === 0) stale(`could not check the installed copy of ${key}. Run: ${command(scope)}`);
      else if (copies.some((copy) => copy.version !== wanted)) {
        const where = scope === "user" ? "" : " in that project's folder";
        stale(`the ${scope} copy of ${key} is not ${wanted}. Run${where}: ${command(scope)}`);
      } else continue;
      repaired = false;
    }
    if (repaired) {
      console.log(`${ICON_SUCCESS} Claude Code's copy of ${key} is now ${wanted}. Restart Claude Code to apply it.`);
    }
  } catch {
    stale(`could not check the installed copy of ${key}. Run: ${command("user")}`);
  }
}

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
  projectPath?: unknown;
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

/** A project or local copy is the person's follow-up, so it does not fail the command. */
function followUp(detail: string): void {
  console.warn(`⚠ claude-code: ${detail}`);
}

/**
 * Bring Claude Code's installed copy of plugin `name` to the published
 * version. A user-scope copy that stays old sets a non-zero exit code. A
 * project or local copy only gets a line: agentbrew publishes for the user
 * scope. Never throws: agentbrew's own update already happened.
 */
export function refreshClaudeCopy(name: string): void {
  const key = `${name}@${MARKETPLACE_NAME}`;
  const command = (scope: string) => `claude plugin update ${key} --scope ${scope}`;
  const report = (scope: string, problem: string) => {
    if (scope === "user") stale(`${problem}. Run: ${command(scope)}`);
    else followUp(`${problem}. Run in that project's folder: ${command(scope)}`);
  };
  try {
    const copies = installedCopies(key);
    if (copies.length === 0) return;
    const wanted = publishedVersion(name);
    if (!wanted) {
      // Publication skips a plugin that drifted from its lock; Claude Code keeps its old copy.
      for (const scope of new Set(copies.map(scopeOf)))
        report(scope, `could not compare the ${scope} copy of ${key}: the marketplace names no version`);
      return;
    }
    const before = copies.filter((copy) => copy.version !== wanted);
    const userWasOld = before.some((copy) => scopeOf(copy) === "user");
    if (userWasOld) runClaudeUpdate(key);
    const now = installedCopies(key);
    let userRepaired = userWasOld;
    for (const old of before) {
      const scope = scopeOf(old);
      const current = now.find((copy) => scopeOf(copy) === scope && copy.projectPath === old.projectPath);
      if (current?.version === wanted) continue;
      if (scope === "user") userRepaired = false;
      // A copy that left the list is not proof of an update.
      if (!current) report(scope, `could not check the installed ${scope} copy of ${key}`);
      else report(scope, `the ${scope} copy of ${key} is not ${wanted}`);
    }
    if (userRepaired) {
      console.log(`${ICON_SUCCESS} Claude Code's copy of ${key} is now ${wanted}. Restart Claude Code to apply it.`);
    }
  } catch {
    stale(`could not check the installed copy of ${key}. Run: ${command("user")}`);
  }
}

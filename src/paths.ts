/**
 * Central registry for well-known agentbrew config paths.
 * Call `expandHome()` before file I/O on user paths.
 */

/** Administrator-managed machine settings. */
export const PUBLISH_CONFIG_PATH = "/etc/agentbrew/publish.conf";

/** Conventional local source checkouts used by CLI diagnostics and scheduled jobs. */
export const AGENTBREW_SOURCE_CHECKOUTS = ["~/apps/tooling/agentbrew", "~/apps/agentbrew"] as const;

/** Canonical deployed instructions file (agents.md cross-tool standard). */
export const CANONICAL_INSTRUCTIONS_PATH = "~/.config/agentbrew/AGENTS.md";

/** Shared rules file deployed to all agents. */
export const SHARED_RULES_PATH = "~/.config/agentbrew/shared-rules.md";

/** Per-file rules directory (individual .md rule files). */
export const RULES_DIR = "~/.config/agentbrew/rules";

/** Shared commands directory. */
export const COMMANDS_DIR = "~/.config/agentbrew/commands";

/** Agent persona definitions directory. */
export const AGENTS_DIR = "~/.config/agentbrew/agents";

/** Skills installed from catalog sources. */
export const INSTALLED_SKILLS_DIR = "~/.config/agentbrew/installed-skills";

/** Config backup snapshots. */
export const BACKUPS_DIR = "~/.config/agentbrew/backups";

/** Sync error log for drift detection. */
export const SYNC_ERRORS_PATH = "~/.config/agentbrew/sync-errors.json";

/** Helper scripts the agent instructions call (deployed by src/sync/helper-scripts.ts). */
export const HELPER_SCRIPTS_DIR = "~/.config/agentbrew/scripts";

/** Shell hook script for cd-based project detection (bash/zsh). */
export const SHELL_HOOK_PATH = "~/.config/agentbrew/shell-hook.sh";

/** Shell hook script for fish shell. */
export const FISH_HOOK_PATH = "~/.config/agentbrew/shell-hook.fish";

/** Auto-repair log tracking what was fixed and when. */
export const REPAIR_LOG_PATH = "~/.config/agentbrew/repair-log.json";

/** Claude Desktop main log (macOS). Read-only; agentbrew never writes here. */
export const CLAUDE_DESKTOP_MAIN_LOG_PATH = "~/Library/Logs/Claude/main.log";

/** MCP probe health snapshot written by the auto-repair cron path. */
export const MCP_HEALTH_PATH = "~/.cache/agentbrew/mcp-health.json";

/** Legacy Git checkouts used by Git-backed MCP sources. */
export const MCP_GIT_REPOS_PATH = "~/.config/agentbrew/mcp-repos";

/** Last-seen timestamps for freshness checks. */
export const LAST_SEEN_PATH = "~/.config/agentbrew/last-seen.json";

/** Context-budget measurement snapshots (agentbrew measure context). */
export const CONTEXT_BUDGET_METRICS_DIR = "~/.config/agentbrew/metrics";

/** Latest context-budget snapshot — read by agents at session start. */
export const CONTEXT_BUDGET_LATEST_PATH = "~/.config/agentbrew/metrics/latest.json";

/** State path for the installed-skills label used in skillSourceDirs. */
export const INSTALLED_SKILLS_LABEL = "installed-skills";

/** SHA-256 of each catalog rule body agentbrew installed; lets refresh tell untouched blocks from user-edited ones. */
export const CATALOG_RULE_HASHES_PATH = "~/.config/agentbrew/catalog-rule-hashes.json";

/** Third-party Claude Code plugins agentbrew installed from the catalog, with their pinned commits. */
export const CLAUDE_PLUGINS_PATH = "~/.config/agentbrew/claude-plugins.json";

/** Pinned checkouts of catalog Claude Code plugins, each a directory marketplace. */
export const CLAUDE_PLUGINS_DIR = "~/.local/share/agentbrew/claude-plugins";

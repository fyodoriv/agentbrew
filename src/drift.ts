// Pattern: Reconciliation loop (Burns et al. 2016, "Borg, Omega, and Kubernetes"). See VISION.md "Pattern conformance index".

import { checkClaudePluginDrift } from "./catalog/claude-plugin.js";
import { checkAgentDefsDrift } from "./drift-checks/agents.js";
import { checkClaudeDesktopMcpDrift } from "./drift-checks/claude-desktop-mcp.js";
import { checkCommandsDrift, checkUserCreatedCommands } from "./drift-checks/commands.js";
import { checkEnvHygieneDrift } from "./drift-checks/env.js";
import { checkHooksDrift } from "./drift-checks/hooks.js";
import { checkInstructionsDrift } from "./drift-checks/instructions.js";
import { checkLaunchAgentPathDrift } from "./drift-checks/launchagent-path.js";
import {
  checkBarePlaceholdersDrift,
  checkCatalogPinDrift,
  checkMcpDrift,
  checkMcpEnvVarsDrift,
  checkMcpPermissionDrift,
  checkPlaywrightIsolatedDrift,
  checkUserAddedMcpServers,
  isAgentDetected,
  isMcpServerDeployed,
} from "./drift-checks/mcp.js";
import { checkModelsDrift } from "./drift-checks/models.js";
import { checkRulesDrift } from "./drift-checks/rules.js";
import {
  checkBrokenSymlinks,
  checkSkillsDrift,
  checkSkillsValidity,
  checkUserCreatedSkills,
} from "./drift-checks/skills.js";
import type { DriftItem } from "./drift-checks/types.js";
import { checkMcpStaleDrift } from "./mcp/health-snapshot.js";

// Re-export types and all check functions so existing `from "./drift.js"` imports keep working.
export type { DriftItem };
export {
  checkAgentDefsDrift,
  checkBarePlaceholdersDrift,
  checkBrokenSymlinks,
  checkCatalogPinDrift,
  checkCommandsDrift,
  checkEnvHygieneDrift,
  checkHooksDrift,
  checkInstructionsDrift,
  checkLaunchAgentPathDrift,
  checkMcpDrift,
  checkMcpEnvVarsDrift,
  checkMcpPermissionDrift,
  checkModelsDrift,
  checkPlaywrightIsolatedDrift,
  checkRulesDrift,
  checkSkillsDrift,
  checkSkillsValidity,
  checkUserAddedMcpServers,
  checkUserCreatedCommands,
  checkUserCreatedSkills,
};

/**
 * Map internal drift `type` identifiers to user-facing labels in the
 * `formatDriftSummary` parenthesized breakdown. Only types whose internal
 * name conflicts with another user-visible quantity get a friendlier label;
 * all other types pass through unchanged so existing tests / dashboards
 * stay stable.
 *
 * `rules` → `agent-rules-files`: the install-time message uses
 * `"already in shared-rules.md"` to refer to source-of-truth rule snippets
 * (5 rules in shared-rules.md), while drift items here are stale
 * managed-sections in agent-side rule files (CLAUDE.md, AGENTS.md, …).
 * Showing both as "rules" caused the user-reported "5 already present vs
 * 6 out of date" contradiction in `status-numbers-self-consistent`.
 */
const DRIFT_SUMMARY_LABELS: Record<string, string> = {
  rules: "agent-rules-files",
  "rules-source": "shared-rules",
};

/** Group drift items by type and return a parenthesized breakdown string like "(N mcp, M skills, …)". */
export function formatDriftSummary(items: DriftItem[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([type, count]) => `${count} ${DRIFT_SUMMARY_LABELS[type] ?? type}`);
  return parts.length > 0 ? `(${parts.join(", ")})` : "";
}

/**
 * The one list of drift checks, without side effects. `sync`, `status --fix`
 * and `status --ci` all read it, so none of them misses what another reports.
 */
export function collectDrift(options: { envHygiene?: DriftItem[]; unknownJobs?: string[] } = {}): DriftItem[] {
  const failures = new Set<string>();
  const onError = (error: Error) => failures.add(error.message);
  return [
    ...checkMcpDrift(),
    ...checkMcpEnvVarsDrift(),
    ...checkBarePlaceholdersDrift(),
    ...checkCatalogPinDrift(),
    ...checkPlaywrightIsolatedDrift(),
    // A probe record outlives its server and app: keep only what is still there.
    ...checkMcpStaleDrift(undefined, undefined, isMcpServerDeployed),
    ...checkClaudeDesktopMcpDrift(),
    ...(options.envHygiene ?? checkEnvHygieneDrift()),
    ...checkMcpPermissionDrift(),
    ...checkRulesDrift(),
    ...checkSkillsDrift(onError),
    ...checkBrokenSymlinks(),
    ...checkSkillsValidity(onError),
    ...checkCommandsDrift(),
    ...checkHooksDrift(),
    ...checkLaunchAgentPathDrift(options.unknownJobs),
    ...checkInstructionsDrift(),
    ...checkUserAddedMcpServers(),
    ...checkUserCreatedSkills({ onError }),
    ...[...failures].map((detail) => ({ agent: "agentbrew", type: "skills" as const, sourceRead: true, detail })),
    ...checkUserCreatedCommands(),
    ...checkAgentDefsDrift(),
    ...checkModelsDrift(),
    // A plugin record is no drift on a machine without Claude Code.
    ...checkClaudePluginDrift().filter((d) => d.type !== "claude-plugin" || isAgentDetected("claude-code")),
  ];
}

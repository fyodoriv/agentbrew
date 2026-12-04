/**
 * Orca (a multi-agent IDE) writes its own status hooks into files that
 * agentbrew also syncs: `~/.claude/settings.json` and `~/.codex/hooks.json`.
 * Orca owns those entries. Sync keeps them, keeps their place, and leaves
 * them out of its diff. This module finds them by the paths and markers in
 * their commands. Pure functions; no module-scope state.
 */

const ORCA_MARKERS = [
  "orca-agent-hook-form",
  "/.orca/agent-hooks/",
  "ORCA_AGENT_HOOK_ROOT",
  "/Applications/Orca.app/",
  "orca-status-hooks",
  "/Application Support/orca/",
];

interface HookItemLike {
  command?: string;
  prompt?: string;
}

interface HookGroupLike {
  matcher?: string;
  hooks: HookItemLike[];
}

export function isOrcaHookItem(item: HookItemLike): boolean {
  const command = item.command ?? "";
  return ORCA_MARKERS.some((marker) => command.includes(marker));
}

/** True when the group holds hooks and every one is Orca's. */
export function isOrcaHookGroup(group: HookGroupLike): boolean {
  return group.hooks.length > 0 && group.hooks.every(isOrcaHookItem);
}

export function withoutOrcaItems<T extends HookItemLike>(items: T[]): T[] {
  return items.filter((item) => !isOrcaHookItem(item));
}

// Only scripts that run on macOS and Linux. Windows `.cmd` paths and
// paths under `$ORCA_AGENT_HOOK_ROOT` (set only inside Orca) are skipped.
const HOME_SCRIPT = /\$\{HOME-?\}|\$HOME/;
const SCRIPT_PATTERNS: RegExp[] = [
  new RegExp(`(?:${HOME_SCRIPT.source})(/\\.orca/agent-hooks/[\\w.-]+\\.(?:sh|js|cjs|mjs))`, "g"),
  new RegExp(`(?:${HOME_SCRIPT.source})(/Library/Application Support/orca/[^"';]+?\\.(?:sh|js|cjs|mjs))`, "g"),
  /()(\/Applications\/Orca\.app\/[^\s"';]+\.(?:sh|js|cjs|mjs))/g,
];

/** Script paths an Orca hook command runs, resolved against `home`. */
export function orcaScriptPaths(command: string, home: string): string[] {
  const paths = new Set<string>();
  for (const pattern of SCRIPT_PATTERNS) {
    for (const match of command.matchAll(pattern)) {
      const path = match[2] ?? match[1];
      paths.add(path.startsWith("/Applications/") ? path : `${home}${path}`);
    }
  }
  return [...paths];
}

export interface OrcaHookIssues {
  missingScripts: string[];
  duplicateEvents: string[];
}

function orcaItems(groups: HookGroupLike[]): Array<{ id: string; command: string }> {
  return groups.flatMap((group) =>
    (group.hooks ?? [])
      .filter(isOrcaHookItem)
      .map((item) => ({ id: `${group.matcher ?? "*"} ${item.command}`, command: item.command ?? "" })),
  );
}

/** Orca entries whose script is missing, and events where an Orca entry repeats. */
export function findOrcaHookIssues(
  config: Record<string, HookGroupLike[]>,
  home: string,
  exists: (path: string) => boolean,
): OrcaHookIssues {
  const missing = new Set<string>();
  const duplicates = new Set<string>();
  for (const [event, groups] of Object.entries(config)) {
    const items = Array.isArray(groups) ? orcaItems(groups) : [];
    if (new Set(items.map((item) => item.id)).size < items.length) duplicates.add(event);
    for (const path of items.flatMap((item) => orcaScriptPaths(item.command, home))) {
      if (!exists(path)) missing.add(path);
    }
  }
  return { missingScripts: [...missing], duplicateEvents: [...duplicates] };
}

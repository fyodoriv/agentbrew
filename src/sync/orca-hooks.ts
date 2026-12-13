/**
 * Orca (a multi-agent IDE) writes its own status hooks into files that
 * agentbrew also syncs: `~/.claude/settings.json` and `~/.codex/hooks.json`.
 * Orca owns those entries. Sync keeps them in their place and leaves them
 * out of its diff. This module tells them apart by Orca's anchored command
 * forms, never by a word anywhere in a command. Pure functions; no
 * module-scope state.
 */

interface HookItemLike {
  command?: string;
  prompt?: string;
}

interface HookGroupLike {
  matcher?: string;
  hooks: HookItemLike[];
}

// A home folder spelled the ways Orca and people write it.
const HOME = String.raw`(?:\$\{HOME-?\}|\$HOME|~)`;
// Folders that hold Orca's hook scripts.
const ABS_DIRS = String.raw`(?:/[^"'\s/]+)*?`;
const ORCA_ROOT = String.raw`(?:(?:${HOME}|${ABS_DIRS})/\.orca/agent-hooks/|(?:${HOME}|${ABS_DIRS})/Library/Application Support/orca/|(?:${HOME}|${ABS_DIRS})/Orca\.app/Contents/Resources/)`;

// Codex form: starts with Orca's form marker.
const CODEX_FORM = /^: orca-agent-hook-form=\d+;/;
// Claude form: a shell `if` that runs Orca's wrapper with /bin/sh.
const CLAUDE_FORM = /^if \[ -[nz] "\$\{HOME-\}" \].*?\/bin\/sh "\$\{HOME-\}\/\.orca\/agent-hooks\/claude-hook\.sh"/s;
// Direct form: the command runs a script under an Orca folder,
// optionally through an interpreter.
const DIRECT_FORM = new RegExp(
  String.raw`^\s*(?:(?:/usr/bin/env\s+)?(?:/bin/)?(?:ba)?sh\s+|node\s+|python3?\s+)?(["']?)(${ORCA_ROOT}[^"'\s;]*?)\1(?=\s|;|$)`,
  "s",
);

export type OrcaForm = "codex-wrapper" | "claude-wrapper" | "direct";

/** Orca's form for this hook, or undefined when Orca does not own it. */
export function orcaHookForm(item: HookItemLike): OrcaForm | undefined {
  const command = item.command ?? "";
  if (CODEX_FORM.test(command)) return "codex-wrapper";
  if (CLAUDE_FORM.test(command)) return "claude-wrapper";
  if (DIRECT_FORM.test(command)) return "direct";
  return undefined;
}

export function isOrcaHookItem(item: HookItemLike): boolean {
  return orcaHookForm(item) !== undefined;
}

/** Resolve `~`, `$HOME`, `${HOME}` and `${HOME-}` at the start of a path. */
export function resolveHomePath(path: string, home: string): string {
  return path.replace(new RegExp(`^${HOME}(?=/)`), home);
}

const HOME_WRAPPER = (name: string) =>
  new RegExp(String.raw`/bin/sh "\$\{HOME-\}(/\.orca/agent-hooks/${name}-hook\.sh)"`);

export interface OrcaScripts {
  /** Scripts the hook runs on macOS and Linux. */
  checked: string[];
  /** Fallback scripts that run only when a branch we cannot see from sync is taken. */
  unchecked: string[];
}

/**
 * Scripts an Orca hook runs. The Codex wrapper first runs
 * `$ORCA_AGENT_HOOK_ROOT/agent-hooks/codex-hook.sh`; that folder is set only
 * inside Orca. Its home-folder script is a fallback, so it is unchecked
 * unless `orcaRoot` gives the primary folder. Windows `.cmd` paths never run here.
 */
export function orcaScriptPaths(item: HookItemLike, home: string, orcaRoot?: string): OrcaScripts {
  const command = item.command ?? "";
  const form = orcaHookForm(item);
  if (form === "claude-wrapper") {
    const match = HOME_WRAPPER("claude").exec(command);
    return { checked: match ? [`${home}${match[1]}`] : [], unchecked: [] };
  }
  if (form === "codex-wrapper") {
    const fallback = HOME_WRAPPER("codex").exec(command);
    const fallbacks = fallback ? [`${home}${fallback[1]}`] : [];
    if (orcaRoot) return { checked: [`${orcaRoot}/agent-hooks/codex-hook.sh`], unchecked: fallbacks };
    return { checked: [], unchecked: fallbacks };
  }
  if (form === "direct") {
    const match = DIRECT_FORM.exec(command);
    return { checked: match ? [resolveHomePath(match[2], home)] : [], unchecked: [] };
  }
  return { checked: [], unchecked: [] };
}

/**
 * Identity of one Orca hook for the duplicate check: its form, the resolved
 * scripts it runs, and (for the direct form) its arguments. Spelling of the
 * home folder and quotes do not matter. Settings such as `timeout` are not
 * part of it: two copies that differ only in a setting still run twice.
 */
export function orcaHookIdentity(item: HookItemLike, home: string): string {
  const form = orcaHookForm(item) ?? "none";
  const scripts = orcaScriptPaths(item, home);
  const command = item.command ?? "";
  const args = form === "direct" ? command.replace(DIRECT_FORM, "").trim() : "";
  return [form, ...scripts.checked, ...scripts.unchecked, args].join("\u0000");
}

export interface OrcaHookIssues {
  missingScripts: string[];
  uncheckedScripts: string[];
  duplicateEvents: string[];
}

interface IssueSets {
  missing: Set<string>;
  unchecked: Set<string>;
  duplicates: Set<string>;
}

interface IssueContext {
  home: string;
  exists: (path: string) => boolean;
  orcaRoot?: string;
}

function noteEventIssues(event: string, groups: HookGroupLike[], ctx: IssueContext, sets: IssueSets): void {
  const items = groups.flatMap((group) => (group.hooks ?? []).filter(isOrcaHookItem).map((item) => ({ group, item })));
  const ids = items.map(({ group, item }) => `${group.matcher ?? "*"} ${orcaHookIdentity(item, ctx.home)}`);
  if (new Set(ids).size < ids.length) sets.duplicates.add(event);
  for (const { item } of items) {
    const scripts = orcaScriptPaths(item, ctx.home, ctx.orcaRoot);
    for (const path of scripts.checked) if (!ctx.exists(path)) sets.missing.add(path);
    for (const path of scripts.unchecked) sets.unchecked.add(path);
  }
}

/** Orca entries whose script is missing, fallbacks sync cannot check, and events where an Orca entry repeats. */
export function findOrcaHookIssues(
  config: Record<string, HookGroupLike[]>,
  home: string,
  exists: (path: string) => boolean,
  orcaRoot?: string,
): OrcaHookIssues {
  const sets: IssueSets = { missing: new Set(), unchecked: new Set(), duplicates: new Set() };
  for (const [event, groups] of Object.entries(config)) {
    if (Array.isArray(groups)) noteEventIssues(event, groups, { home, exists, orcaRoot }, sets);
  }
  return {
    missingScripts: [...sets.missing],
    uncheckedScripts: [...sets.unchecked],
    duplicateEvents: [...sets.duplicates],
  };
}

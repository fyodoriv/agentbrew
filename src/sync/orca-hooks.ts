import { homedir } from "node:os";
import { posix } from "node:path";

/** Recognize Orca's hook commands without running them. */
interface HookItemLike {
  command?: string;
  prompt?: string;
}

interface HookGroupLike {
  matcher?: string;
  hooks: HookItemLike[];
}

const HOME_PREFIX = /^(?:\$\{HOME-?\}|\$HOME|~)(?=\/)/;
const HOME_HOOKS = ".orca/agent-hooks";
const APP_SUPPORT = "Library/Application Support/orca";
const ORCA_BUNDLE = /(?:^|\/)Orca\.app\/Contents\/Resources\/.+/;
const CODEX_MARKER = /^: orca-agent-hook-form=\d+;/;
const CLAUDE_START = /^if \[ -[nz] "\$\{HOME-\}" \]/;
const CLAUDE_SCRIPT = `"\${HOME-}/.orca/agent-hooks/claude-hook.sh"`;
const CLAUDE_PID_SETUP = [`ORCA_HOOK_AGENT_PID="\${PPID:-}"`, ";", "export", "ORCA_HOOK_AGENT_PID", ";"];

// Match whole shell words, including their quotes. Consume comments as one token.
const CLAUDE_TOKENS = /#[^\n]*|(?:'[^']*'|"(?:(?:\\.)|[^"\\])*"|\\.|[^\s'"\\;|&()<>])+|[;|&()<>]/gs;
const DIRECT_FORM =
  /^\s*(?:(?:\/usr\/bin\/env[ \t]+)?(?:\/bin\/)?(?:ba)?sh[ \t]+|node[ \t]+|python3?[ \t]+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^"'\s;|&()<>]+))(?=\s|[;|&<>]|$)/;

const CODEX_PRIMARY = `"\${ORCA_AGENT_HOOK_ROOT-}/agent-hooks/codex-hook.sh"`;
const CODEX_FALLBACK = `"\${HOME-}/.orca/agent-hooks/codex-hook.sh"`;
const CODEX_UNIX_FORM = [
  ": orca-agent-hook-form=2;",
  `if [ -n "\${ORCA_PANE_KEY-}" ] && [ -n "\${ORCA_AGENT_HOOK_ROOT-}" ]`,
  `&& [ -f ${CODEX_PRIMARY} ]; then /bin/sh ${CODEX_PRIMARY} || :;`,
  `elif [ -z "\${ORCA_AGENT_HOOK_ROOT-}" ] && [ -n "\${ORCA_PANE_KEY-}" ] && [ -n "\${ORCA_AGENT_HOOK_PORT-}" ]`,
  `&& [ -f ${CODEX_FALLBACK} ]; then /bin/sh ${CODEX_FALLBACK} || :;`,
  "else { command -p cat 2>/dev/null || cat; } >/dev/null 2>&1 || :; fi",
].join(" ");

type OrcaHook =
  | { form: "codex-wrapper"; command: string }
  | { form: "claude-wrapper"; path: string }
  | { form: "direct"; path: string; args: string };

function runsClaudeScript(command: string): boolean {
  if (!CLAUDE_START.test(command)) return false;
  const tokens = command.match(CLAUDE_TOKENS) ?? [];
  return tokens.some((token, index) => {
    if (token !== "then" || tokens[index - 1] !== ";") return false;
    let script = index + 1;
    if (CLAUDE_PID_SETUP.every((word, offset) => tokens[script + offset] === word)) {
      script += CLAUDE_PID_SETUP.length;
    }
    return tokens[script] === "/bin/sh" && tokens[script + 1] === CLAUDE_SCRIPT;
  });
}

function directHook(command: string, home: string): OrcaHook | undefined {
  const match = DIRECT_FORM.exec(command);
  if (!match) return undefined;
  const [, doubleQuoted, singleQuoted, unquoted] = match;
  const operand = doubleQuoted ?? singleQuoted ?? unquoted;
  const homePrefix = HOME_PREFIX.exec(operand)?.[0];
  if ((homePrefix === "~" && !unquoted) || (homePrefix && singleQuoted)) return undefined;
  const rest = operand.slice(homePrefix?.length ?? 0);
  if (/[\\$`]/.test(rest) || (unquoted && /[*?[#]/.test(rest))) return undefined;
  if (!rest.startsWith("/") || rest.endsWith("/") || rest.split("/").some((part) => part === "." || part === "..")) {
    return undefined;
  }

  const path = posix.normalize(resolveHomePath(operand, home));
  const fromHome = posix.relative(home, path);
  if (!fromHome.startsWith(`${HOME_HOOKS}/`) && !fromHome.startsWith(`${APP_SUPPORT}/`) && !ORCA_BUNDLE.test(path)) {
    return undefined;
  }
  return { form: "direct", path, args: command.slice(match[0].length).trim() };
}

function recognizeOrcaHook(item: HookItemLike, home: string): OrcaHook | undefined {
  const command = item.command?.trim() ?? "";
  if (CODEX_MARKER.test(command)) return { form: "codex-wrapper", command };
  if (runsClaudeScript(command))
    return { form: "claude-wrapper", path: posix.join(home, HOME_HOOKS, "claude-hook.sh") };
  return directHook(command, home);
}

export function isOrcaHookItem(item: HookItemLike): boolean {
  return recognizeOrcaHook(item, homedir()) !== undefined;
}

/** Resolve `~`, `$HOME`, `${HOME}` and `${HOME-}` at the start of a path. */
export function resolveHomePath(path: string, home: string): string {
  return path.replace(HOME_PREFIX, () => home);
}

interface OrcaHookEnv {
  root?: string;
  pane?: string;
  port?: string;
}

export interface OrcaScripts {
  checked: string[];
  unchecked: string[];
}

function scriptPaths(hook: OrcaHook | undefined, home: string, env: OrcaHookEnv): OrcaScripts {
  if (!hook) return { checked: [], unchecked: [] };
  if (hook.form !== "codex-wrapper") {
    return { checked: /\.cmd$/i.test(hook.path) ? [] : [hook.path], unchecked: [] };
  }
  // A new or old wrapper may use different guards with the same marker.
  if (hook.command !== CODEX_UNIX_FORM) return { checked: [], unchecked: [] };

  const fallback = posix.join(home, HOME_HOOKS, "codex-hook.sh");
  if (env.root) {
    const primary = posix.join(env.root, "agent-hooks", "codex-hook.sh");
    if (env.pane && posix.isAbsolute(env.root)) return { checked: [primary], unchecked: [] };
    return { checked: [], unchecked: [primary] };
  }
  if (env.pane && env.port) return { checked: [fallback], unchecked: [] };
  return { checked: [], unchecked: [fallback] };
}

export function orcaScriptPaths(item: HookItemLike, home: string, env: OrcaHookEnv = {}): OrcaScripts {
  return scriptPaths(recognizeOrcaHook(item, home), home, env);
}

/** Compare normalized script paths and arguments. Ignore hook settings such as timeout. */
export function orcaHookIdentity(item: HookItemLike, home: string): string {
  return hookIdentity(recognizeOrcaHook(item, home));
}

function hookIdentity(hook: OrcaHook | undefined): string {
  if (!hook) return "none";
  if (hook.form === "codex-wrapper") return [hook.form, hook.command].join("\u0000");
  return [hook.form, hook.path, hook.form === "direct" ? hook.args : ""].join("\u0000");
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
  env: OrcaHookEnv;
}

function noteScriptIssues(hook: OrcaHook, ctx: IssueContext, sets: IssueSets): void {
  const scripts = scriptPaths(hook, ctx.home, ctx.env);
  for (const path of scripts.checked) if (!ctx.exists(path)) sets.missing.add(path);
  for (const path of scripts.unchecked) sets.unchecked.add(path);
}

function noteEventIssues(event: string, groups: HookGroupLike[], ctx: IssueContext, sets: IssueSets): void {
  const ids = new Set<string>();
  for (const group of groups) {
    for (const item of group.hooks ?? []) {
      const hook = recognizeOrcaHook(item, ctx.home);
      if (!hook) continue;
      const id = `${group.matcher ?? "*"} ${hookIdentity(hook)}`;
      if (ids.has(id)) sets.duplicates.add(event);
      ids.add(id);
      noteScriptIssues(hook, ctx, sets);
    }
  }
}

/** Orca entries whose script is missing, fallbacks sync cannot check, and events where an Orca entry repeats. */
export function findOrcaHookIssues(
  config: Record<string, HookGroupLike[]>,
  home: string,
  exists: (path: string) => boolean,
  env: OrcaHookEnv = {},
): OrcaHookIssues {
  const sets: IssueSets = { missing: new Set(), unchecked: new Set(), duplicates: new Set() };
  for (const [event, groups] of Object.entries(config)) {
    if (Array.isArray(groups)) noteEventIssues(event, groups, { home, exists, env }, sets);
  }
  return {
    missingScripts: [...sets.missing],
    uncheckedScripts: [...sets.unchecked],
    duplicateEvents: [...sets.duplicates],
  };
}

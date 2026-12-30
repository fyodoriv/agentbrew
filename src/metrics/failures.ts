/**
 * The repeated causes of failed tool calls, for `agentbrew metrics`: the last
 * window against the window before it. It reads the local AgentsView archive
 * through the `sqlite3` CLI, read-only, and returns fixed cause labels and
 * counts only: no session text, project name, path or session id.
 *
 * It does not use the viewer's A-F grade. In a sample of 20 D and F sessions,
 * all 20 had merged pull requests: the grade grows with session length.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { logSkipped } from "../core/logger.js";

const DAY_MS = 86_400_000;

export interface FailureCause {
  cause: string;
  label: string;
  now: number;
  before: number;
  /** Sessions that hit the cause in the current window. */
  sessions: number;
}

export interface FailureWindow {
  calls: number;
  failed: number;
}

export interface FailureCauses {
  available: boolean;
  /** The archive is there but the read failed. */
  readFailed: boolean;
  now: FailureWindow;
  before: FailureWindow;
  /** Every cause, most frequent in the current window first. */
  causes: FailureCause[];
  /** Current window: `gh pr checks` still running (exit 8). Not a failure, so not in `failed`. */
  pendingChecks: number;
  /** Current window: failed calls that match no cause. */
  unclassified: number;
}

/** How a hook's refusal starts. Text inside a command's output never matches here. */
const REFUSAL = /^(PreToolUse:\S+ hook error:|Command blocked by PreToolUse hook:)/;

interface Rule {
  cause: string;
  label: string;
  head: RegExp;
  tail?: RegExp;
}

/** Only for text that starts as a refusal. First match wins; a hook id of the public manifest comes next. */
const REFUSAL_RULES: Rule[] = [
  {
    cause: "hook-timeout",
    label: "a hook ran past its time limit",
    head: /agentbrew-hook: the check '[^'\n]*' did not answer in \d+ s/,
  },
  {
    cause: "heavy-run-guard",
    label: "guard: a heavy command run outside heavy-run",
    head: /BLOCKED: a full test suite or build must queue/,
  },
  {
    cause: "local-test-guard",
    label: "guard: a test run on this machine",
    head: /\[hook block-local-tests\]|BLOCKED: [^\n]*tests run on (hosted )?CI/,
  },
  {
    cause: "git-guard",
    label: "guard: a git command that can lose work",
    head: /BLOCKED: 'git |is not permitted\. Ask the user/,
  },
];

/**
 * For every other failed call. First match wins. `head` is the first 1,000
 * characters of the error text (all of it after exit 8), `tail` its end.
 */
const RULES: Rule[] = [
  {
    cause: "stale-edit",
    label: "edit of a file that was not read, or changed since",
    head: /^<tool_use_error>(File has not been read yet|File has been modified since read|String to replace not found)/,
  },
  {
    cause: "bad-call",
    label: "wrong tool name or input",
    head: /^(<tool_use_error>(Error: No such tool|InputValidationError)|Input validation error)/,
  },
  {
    cause: "pending-checks",
    label: "",
    head: /^Exit code 8\n(?:[\s\S]*\n)?[^\t\r\n]+\tpending(?=\t|\r?\n|$)/,
  },
  {
    cause: "github-rate-limit",
    label: "GitHub refused the call: rate limit",
    head: /^Exit code \d+\n[\s\S]*?(API rate limit (already )?exceeded|exceeded a secondary rate limit)/,
  },
  { cause: "timeout", label: "command ran out of time", head: /^(Exit code (124|143)\b|Command timed out)/ },
  { cause: "zero-count", label: "a count of 0 exits 1 (grep -c)", head: /^Exit code 1\n/, tail: /(^|\n)0\s*$/ },
  { cause: "sandbox", label: "the sandbox refused an operation", head: /Operation not permitted/ },
  {
    cause: "shell-syntax",
    label: "shell syntax or glob error",
    head: /parse error near|no matches found:|bad substitution|read-only variable/,
  },
  { cause: "missing-path", label: "a file or folder that does not exist", head: /No such file or directory/ },
  { cause: "missing-command", label: "command not found", head: /command not found/ },
  { cause: "python-error", label: "a Python script raised", head: /Traceback \(most recent call/ },
];

/** The harness adds this line after some outputs; it is not part of the command's result. */
const CWD_NOTE = /\n?Shell cwd was reset to [^\n]*\s*$/;

/** A fixed label for one failed call. A hook is named only when its id is in `publicHookIds`. */
export function classifyFailure(
  head: string,
  tail = head,
  publicHookIds: ReadonlySet<string> = new Set(),
): { cause: string; label: string } {
  const refused = REFUSAL.test(head);
  const end = tail.replace(CWD_NOTE, "");
  const rule = (refused ? REFUSAL_RULES : RULES).find((r) => r.head.test(head) && (!r.tail || r.tail.test(end)));
  if (rule) return { cause: rule.cause, label: rule.label };
  if (!refused) return { cause: "unclassified", label: "" };
  const id = /\[hook ([a-z0-9-]+)\]/.exec(head)?.[1];
  if (id && publicHookIds.has(id)) return { cause: `hook:${id}`, label: `hook ${id} refused the call` };
  return { cause: "other-hook", label: "another hook or guard refused the call" };
}

interface ErrorRow {
  session: string;
  current: number;
  head: string;
  tail: string;
}

interface CallRow {
  current: number;
  calls: number;
}

function query<T>(db: string, sql: string): T[] {
  const out = execFileSync("sqlite3", ["-readonly", "-cmd", ".timeout 20000", "-json", db, sql], {
    encoding: "utf-8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  return out.trim() ? (JSON.parse(out) as T[]) : [];
}

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

export interface FailureOptions {
  home: string;
  env: NodeJS.ProcessEnv;
  days: number;
  nowMs: number;
  excludeProjects?: string[];
  /** The hook ids that may be printed. */
  publicHookIds?: ReadonlySet<string>;
}

function emptyCauses(): FailureCauses {
  return {
    available: false,
    readFailed: false,
    now: { calls: 0, failed: 0 },
    before: { calls: 0, failed: 0 },
    causes: [],
    pendingChecks: 0,
    unclassified: 0,
  };
}

function tally(rows: ErrorRow[], result: FailureCauses, publicHookIds?: ReadonlySet<string>): void {
  const causes = new Map<string, FailureCause>();
  const sessions = new Map<string, Set<string>>();
  for (const row of rows) {
    const window = row.current ? result.now : result.before;
    const { cause, label } = classifyFailure(row.head, row.tail, publicHookIds);
    if (cause === "pending-checks") {
      result.pendingChecks += row.current;
      continue;
    }
    window.failed += 1;
    if (cause === "unclassified") result.unclassified += row.current;
    else {
      const entry = causes.get(cause) ?? { cause, label, now: 0, before: 0, sessions: 0 };
      if (row.current) {
        entry.now += 1;
        sessions.set(cause, (sessions.get(cause) ?? new Set<string>()).add(row.session));
      } else entry.before += 1;
      causes.set(cause, entry);
    }
  }
  result.causes = [...causes.values()]
    .map((c) => ({ ...c, sessions: sessions.get(c.cause)?.size ?? 0 }))
    .sort((a, b) => b.now - a.now || b.before - a.before || a.cause.localeCompare(b.cause));
}

export function collectFailureCauses(options: FailureOptions): FailureCauses {
  const db = join(options.env.AGENTSVIEW_DATA_DIR || join(options.home, ".agentsview"), "sessions.db");
  if (!existsSync(db)) return emptyCauses();
  const at = (daysAgo: number) => quote(new Date(options.nowMs - daysAgo * DAY_MS).toISOString());
  const [start, middle, end] = [at(2 * options.days), at(options.days), at(0)];
  const excluded = options.excludeProjects?.length
    ? ` AND s.project NOT IN (${options.excludeProjects.map(quote).join(",")})`
    : "";
  const where = `s.deleted_at IS NULL AND (s.ended_at IS NULL OR s.ended_at >= ${start})${excluded}
    AND m.timestamp >= ${start} AND m.timestamp < ${end}`;
  try {
    // CROSS JOIN keeps `sessions` outermost: only the two windows are read, not all history.
    const calls = query<CallRow>(
      db,
      `SELECT m.timestamp >= ${middle} AS current, count(*) AS calls
       FROM sessions s CROSS JOIN tool_calls t ON t.session_id = s.id CROSS JOIN messages m ON m.id = t.message_id
       WHERE ${where} GROUP BY 1`,
    );
    const errors = query<ErrorRow>(
      db,
      `SELECT s.id AS session, m.timestamp >= ${middle} AS current,
         CASE WHEN e.content LIKE 'Exit code 8' || char(10) || '%' THEN e.content
           ELSE substr(e.content, 1, 1000) END AS head,
         substr(e.content, -400) AS tail
       FROM sessions s CROSS JOIN tool_result_events e ON e.session_id = s.id
       CROSS JOIN messages m ON m.session_id = s.id AND m.ordinal = e.tool_call_message_ordinal
       WHERE ${where} AND e.status = 'errored'
       GROUP BY e.session_id, e.tool_call_message_ordinal, e.call_index`,
    );
    const result = { ...emptyCauses(), available: true };
    for (const row of calls) (row.current ? result.now : result.before).calls = row.calls;
    tally(errors, result, options.publicHookIds);
    return result;
  } catch (error) {
    // Not error.message: it repeats the SQL, which holds the excluded project names.
    const { code, status } = error as { code?: string; status?: number };
    logSkipped("metrics/failures/collectFailureCauses", `sqlite3 failed (${code ?? status ?? "bad output"})`);
    return { ...emptyCauses(), readFailed: true };
  }
}

function rate(window: FailureWindow): string {
  const perThousand = window.calls ? Math.round((window.failed * 1000) / window.calls) : 0;
  return `${window.failed} of ${window.calls} (${perThousand} per 1,000)`;
}

/** The lines `agentbrew metrics` prints: the rate, then the top five causes. */
export function failureLines(f: FailureCauses, days: number): string[] {
  if (f.readFailed) {
    return ["Failed tool calls: the read failed (sqlite3 missing, the archive busy, or a new archive format)."];
  }
  if (!f.available) return ["Failed tool calls: no data (no AgentsView archive)."];
  return [
    `Failed tool calls: ${rate(f.now)}; the ${days} days before: ${rate(f.before)}`,
    `Top causes (last ${days} days vs the ${days} before):`,
    ...f.causes.slice(0, 5).map((c) => `  ${c.now} vs ${c.before}: ${c.label} (${c.sessions} sessions)`),
    `  No known cause: ${f.unclassified}. Not counted as failed: ${f.pendingChecks} pending gh checks`,
  ];
}

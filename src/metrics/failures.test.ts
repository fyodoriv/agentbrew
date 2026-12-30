import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyFailure, collectFailureCauses, failureLines } from "./failures.js";
import { collectUsageMetrics, renderUsageText } from "./usage.js";

const NOW = Date.parse("2026-10-16T12:00:00.000Z");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "agentbrew-failures-"));
  roots.push(root);
  return root;
}

/** A made-up AgentsView archive with only the columns the report reads. */
function fakeHome(singleError?: string): string {
  const home = tempDir();
  mkdirSync(join(home, ".agentsview"));
  const sql = [
    "create table sessions(id text, project text, ended_at text, deleted_at text);",
    "create table messages(id integer primary key, session_id text, ordinal int, timestamp text);",
    "create table tool_calls(session_id text, message_id int);",
    "create table tool_result_events(session_id text, tool_call_message_ordinal int, call_index int, status text, content text);",
    "insert into sessions values('s1','demo',null,null),('s2','hidden''app',null,null);",
  ];
  let id = 0;
  const call = (session: string, day: string, error?: string) => {
    id += 1;
    sql.push(`insert into messages values(${id},'${session}',${id},'2026-10-${day}T10:00:00.000Z');`);
    sql.push(`insert into tool_calls values('${session}',${id});`);
    if (error === undefined) return;
    const content = error.replaceAll("'", "''");
    sql.push(`insert into tool_result_events values('${session}',${id},0,'errored','${content}');`);
  };
  const save = () => {
    execFileSync("sqlite3", [join(home, ".agentsview", "sessions.db")], { input: sql.join("\n") });
    return home;
  };
  if (singleError !== undefined) {
    call("s1", "15", singleError);
    return save();
  }
  call("s1", "15", "Exit code 1\n0");
  call("s1", "15", "Exit code 1\nchecked 3 files\n0\n");
  call("s1", "15", "cat: notes.txt: No such file or directory");
  // The pending row sits past the first 1,000 characters.
  call("s1", "15", `Exit code 8\n${"lint\tpass\n".repeat(150)}build\tpending`);
  call("s1", "15", "something nobody has a name for");
  call("s1", "15");
  call("s1", "05", "Exit code 1\n0");
  call("s2", "15", "PreToolUse:Bash hook error: [x]: [hook no-git-add-all] no");
  sql.push("insert into sessions values('gone','demo',null,'2026-10-15T00:00:00.000Z');");
  call("gone", "15", "Exit code 1\n0");
  return save();
}

const PUBLIC = new Set(["no-git-add-all"]);
const collect = (excludeProjects?: string[]) =>
  collectFailureCauses({ home: fakeHome(), env: {}, days: 7, nowMs: NOW, excludeProjects, publicHookIds: PUBLIC });

describe("failure causes", () => {
  it.each([
    ["first line", "fatal: pending migration"],
    ["long log", `${"building\n".repeat(150)}fatal: pending migration`],
    ["description", "build\tfail\t0s\tpending"],
    ["partial status", "build\tpending migration"],
  ])("counts a build error mentioning pending in the %s", (_, output) => {
    const home = fakeHome(`Exit code 8\n${output}`);
    const result = collectFailureCauses({ home, env: {}, days: 7, nowMs: NOW, publicHookIds: PUBLIC });
    expect(result.now).toEqual({ calls: 1, failed: 1 });
    expect(result.unclassified).toBe(1);
    expect(result.pendingChecks).toBe(0);
    expect(failureLines(result, 7)[0]).toContain("Failed tool calls: 1 of 1 (1000 per 1,000)");
  });

  it("recognizes pending in the status column before more check fields", () => {
    expect(classifyFailure("Exit code 8\nbuild\tpending\t0s\t").cause).toBe("pending-checks");
  });

  it("ranks the causes of the last window against the window before", () => {
    const result = collect();
    // The deleted session is not counted, and the pending check is not a failure.
    expect(result.now).toEqual({ calls: 7, failed: 5 });
    expect(result.before).toEqual({ calls: 1, failed: 1 });
    expect(result.causes.map((c) => [c.cause, c.now, c.before, c.sessions])).toEqual([
      ["zero-count", 2, 1, 1],
      ["hook:no-git-add-all", 1, 0, 1],
      ["missing-path", 1, 0, 1],
    ]);
    expect(result.pendingChecks).toBe(1);
    expect(result.unclassified).toBe(1);
  });

  it("leaves an excluded project out", () => {
    const result = collect(["hidden'app"]);
    expect(result.causes.map((c) => c.cause)).not.toContain("hook:no-git-add-all");
    expect(result.now.calls).toBe(6);
  });

  it("prints cause names and counts, never the error text", () => {
    const text = failureLines(collect(), 7).join("\n");
    expect(text).toContain("2 vs 1: a count of 0 exits 1 (grep -c) (1 sessions)");
    expect(text).not.toContain("notes.txt");
  });

  it("says there is no data without the archive", () => {
    const result = collectFailureCauses({ home: tempDir(), env: {}, days: 7, nowMs: NOW });
    expect(failureLines(result, 7)[0]).toContain("no AgentsView archive");
  });

  it("says the read failed for another archive format, found through AGENTSVIEW_DATA_DIR", () => {
    const data = tempDir();
    execFileSync("sqlite3", [join(data, "sessions.db")], { input: "create table other(x);" });
    const env = { AGENTSVIEW_DATA_DIR: data };
    const result = collectFailureCauses({ home: tempDir(), env, days: 7, nowMs: NOW });
    expect(result.readFailed).toBe(true);
    expect(failureLines(result, 7)[0]).toContain("the read failed");
  });

  it("reaches the metrics report with the excluded projects", async () => {
    const options = { home: fakeHome(), env: {}, nowMs: NOW, excludeProjects: ["hidden'app"] };
    const report = await collectUsageMetrics(options);
    expect(report.failures?.now.calls).toBe(6);
    expect(renderUsageText(report)).toContain("Top causes (last 7 days vs the 7 before):");
    expect((await collectUsageMetrics({ ...options, skipFailures: true })).failures).toBeUndefined();
  });

  it("prints at most five causes", () => {
    const many = collect();
    many.causes = ["c0", "c1", "c2", "c3", "c4", "c5"].map((c) => ({
      cause: c,
      label: c,
      now: 1,
      before: 0,
      sessions: 1,
    }));
    const text = failureLines(many, 7).join("\n");
    expect(text).toContain("c4");
    expect(text).not.toContain("c5");
  });

  const refusal = "PreToolUse:Bash hook error: [x]: ";

  it.each([
    [`${refusal}agentbrew-hook: the check 'x' did not answer in 50 s`, "hook-timeout"],
    [`${refusal}[hook block-local-tests] BLOCKED: tests run on hosted CI`, "local-test-guard"],
    [`${refusal}BLOCKED: a full test suite or build must queue on the lock`, "heavy-run-guard"],
    [`${refusal}BLOCKED: 'git branch -D' is allowed only`, "git-guard"],
    [`${refusal}[hook no-git-add-all] no`, "hook:no-git-add-all"],
    [`${refusal}[hook acme-payroll-sync] no`, "other-hook"],
    ["<tool_use_error>File has not been read yet.", "stale-edit"],
    ["Exit code 1\nHTTP 403: API rate limit exceeded for user ID 1.", "github-rate-limit"],
    ["Exit code 1\n0\nShell cwd was reset to /x", "zero-count"],
    ["Exit code 124\nstopped", "timeout"],
    ["Exit code 1\nx: Operation not permitted", "sandbox"],
    ["Exit code 1\nzsh: no matches found: *.x", "shell-syntax"],
    ["Exit code 127\nzsh: command not found: x", "missing-command"],
    ["Exit code 1\nTraceback (most recent call last):", "python-error"],
    // Ordinary output that only looks like a refusal or a pending check.
    ["Exit code 1\nsome output [hook acme-payroll-sync] more", "unclassified"],
    ["Cancelled: parallel tool call Bash(echo [hook secret-repo-name]) errored", "unclassified"],
    ["Exit code 1\nChrome CDP on port 9223 did not answer in 30 s", "unclassified"],
    ["Exit code 1\nnote: tests run on CI", "unclassified"],
    ["Exit code 8\ncurl: (8) Weird server reply", "unclassified"],
    ["Exit code 1\n3", "unclassified"],
  ])("classifies %j as %s", (error, cause) => {
    const result = classifyFailure(error, error, PUBLIC);
    expect(result.cause).toBe(cause);
    expect(result.label).not.toMatch(/acme|secret/);
  });
});

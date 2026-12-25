import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyFailure, collectFailureCauses, failureLines } from "./failures.js";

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
function fakeHome(): string {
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
  call("s1", "15", "Exit code 1\n0");
  call("s1", "15", "Exit code 1\nchecked 3 files\n0\n");
  call("s1", "15", "cat: notes.txt: No such file or directory");
  call("s1", "15", "Exit code 8\nbuild\tpending");
  call("s1", "15", "something nobody has a name for");
  call("s1", "15");
  call("s1", "05", "Exit code 1\n0");
  call("s2", "15", "PreToolUse:Bash hook error: [hook no-git-add-all] no");
  execFileSync("sqlite3", [join(home, ".agentsview", "sessions.db")], { input: sql.join("\n") });
  return home;
}

const collect = (excludeProjects?: string[]) =>
  collectFailureCauses({ home: fakeHome(), env: {}, days: 7, nowMs: NOW, excludeProjects });

describe("failure causes", () => {
  it("ranks the causes of the last window against the window before", () => {
    const result = collect();
    expect(result.now).toEqual({ calls: 7, failed: 6 });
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
    expect(failureLines(result, 7)[0]).toContain("no data");
  });

  it.each([
    ["PreToolUse:Bash hook error: the check 'x' did not answer in 50 s", "hook-timeout"],
    ["PreToolUse:Bash hook error: [x]: [hook block-local-tests] BLOCKED", "local-test-guard"],
    ["PreToolUse:Bash hook error: [x]: BLOCKED: 'git branch -D' is allowed only", "git-guard"],
    ["<tool_use_error>File has not been read yet.", "stale-edit"],
    ["Exit code 1\n3", "unclassified"],
  ])("classifies %j as %s", (error, cause) => {
    expect(classifyFailure(error).cause).toBe(cause);
  });
});

describe("the private-word check in shared-rules.md", () => {
  const rules = readFileSync(join(import.meta.dirname, "..", "..", "docs", "shared-rules.md"), "utf-8");
  const command = /\n {2}(bash -c 'source ~\/\.config\/oss-readiness[^\n]*)\n/.exec(rules)?.[1];

  it.each([
    ["clean text", "0", 0],
    ["a zzprivate word", "1", 1],
  ])("on %j prints %s and exits %i", (diff, count, status) => {
    const home = tempDir();
    const config = join(home, ".config", "oss-readiness");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "oss-readiness.env"), "OSS_READINESS_INTERNAL_PATTERN=zzprivate\n");
    const script = `git() { printf '%s\\n' "$DIFF"; }; export -f git; ${command}`;
    const env = { PATH: process.env.PATH, HOME: home, DIFF: diff };
    const run = spawnSync("bash", ["-c", script], { env, encoding: "utf-8" });
    expect([run.stdout.trim(), run.status]).toEqual([count, status]);
  });
});

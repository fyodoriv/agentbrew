import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "usage-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const date = (ago: number) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
const emptyDayWith = (total: number, totals = {}) => JSON.stringify({ daily: [], sessionCounts: { total }, totals });
const searches = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n").length;
type Commit = [when: number | string, message: string, sha?: string];
interface Github {
  squash?: boolean;
  /** One answer for each asked pull request, all on one merge commit: its first parent. */
  joint?: Record<number, string | null>;
  /** Merged pull requests of each repository: days before today. */
  merged?: number[];
  commits?: Commit[];
  /** A number without a state is an issue; null is a number GitHub cannot return. */
  states?: Record<number, string | null>;
}

// Answers the three GitHub reads: a merge search, the commit list and the pull request states.
function fakeGh(mode: string, { merged = [1, 8, 14], commits = [], states = {}, squash = false, joint }: Github = {}) {
  const rows = commits
    .map(([when, message, sha = "d".repeat(40)]) =>
      JSON.stringify([typeof when === "string" ? when : date(when), message, sha, "e".repeat(40)]),
    )
    .join("\n");
  writeFileSync(
    join(dir, "gh"),
    `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2).join(" ");
const mode = ${JSON.stringify(mode)};
if (!args.includes("--hostname github.com")) process.exit(1);
fs.appendFileSync(process.env.HOME + "/calls", "x");
if (args.includes("rate_limit")) {
  const log = process.env.HOME + "/minute-" + process.env.MINUTE;
  const used = fs.existsSync(log) ? fs.statSync(log).size : 0;
  const remaining = ["deadline", "cancel"].includes(mode) ? 0 : 30 - used;
  const reset = (Number(process.env.MINUTE ?? 0) + 1) * 60;
  console.log(JSON.stringify({ resources: { search: { remaining, reset } } }));
} else if (args.includes("search/issues")) {
  fs.appendFileSync(process.env.HOME + "/log", "search\\n");
  const [, from, through] = args.match(/merged:([\\d-]+)\\.\\.([\\d-]+)/);
  if (mode === "secondary") {
    console.error("gh: secondary rate limit (HTTP 403)");
    console.error("extra diagnostic");
    process.exit(1);
  }
  const days = ${JSON.stringify(merged.map(date))}.filter((d) => d >= from && d <= through);
  let total_count = mode === "big" ? 1000 : mode === "empty" ? 0 : days.length;
  let items = days.map((_, i) => ({ number: i + 1 })).slice(mode === "short" ? 1 : 0);
  if (mode === "quota") {
    const log = process.env.HOME + "/minute-" + process.env.MINUTE;
    fs.appendFileSync(log, "x");
    if (fs.statSync(log).size > 30) process.exit(1);
    const page = Number(args.match(/-f page=(\\d+)/)?.[1] ?? 1);
    total_count = 751;
    items = Array.from({ length: page === 8 ? 51 : 100 }, (_, i) => ({ number: (page - 1) * 100 + i + 1 }));
  }
  if (mode.startsWith("split")) {
    const left = through !== "${date(1)}";
    const right = from !== "${date(7)}";
    if ((mode === "split-left" && left) || (mode === "split-right" && right)) process.exit(1);
    total_count = left || right ? 0 : 1001;
    if (mode === "split-ok" && (left || right)) {
      total_count = left ? 501 : 500;
      const page = Number(args.match(/-f page=(\\d+)/)?.[1] ?? 1);
      const start = (page - 1) * 100;
      items = Array.from({ length: Math.min(100, total_count - start) }, (_, i) =>
        ({ number: (left ? 0 : 501) + start + i + 1 }));
    }
  }
  if (mode === "changed") total_count = args.includes("-f page=2") ? 102 : 101;
  console.log(JSON.stringify({ incomplete_results: mode === "partial", total_count, items }));
} else if (args.includes("mergeCommit")) {
  const nodes = [{ oid: "b".repeat(40) }, { oid: "c".repeat(40) }];
  if (${squash}) nodes.pop();
  const p1 = { mergeCommit: { oid: "a".repeat(40), parents: { nodes } } };
  const joint = ${JSON.stringify(joint ?? null)};
  const merge = (parent) => parent && { oid: "a".repeat(40), parents: { nodes: [{ oid: parent.repeat(40) }] } };
  const group = joint && Object.fromEntries(Object.entries(joint).map(([n, p]) => ["p" + n, { mergeCommit: merge(p) }]));
  const all = Object.fromEntries([...args.matchAll(/p(\\d+):/g)].map(([, n]) => ["p" + n, p1]));
  console.log(JSON.stringify({ data: { repository: ["quota", "split-ok"].includes(mode) ? all : group ?? { p1 } } }));
} else if (args.includes("graphql")) {
  const states = ${JSON.stringify(states)};
  const found = [...args.matchAll(/p(\\d+):/g)].map(([, n]) => ["p" + n, states[n] === null ? null : { state: states[n] }]);
  console.log(JSON.stringify({ data: { repository: Object.fromEntries(found) } }));
  if (found.some(([, entry]) => entry === null)) process.exitCode = 1;
} else if (mode === "cancel") {
  const failDuringWait = () => {
    if (fs.existsSync(process.env.HOME + "/waiting")) process.exit(1);
  };
  fs.watch(process.env.HOME, failDuringWait);
  failDuringWait();
} else if (mode === "commits") process.exit(1);
else {
  const from = args.match(/since=([\\d-]+)/)[1];
  const through = args.match(/until=([\\d-]+)/)[1];
  for (const row of ${JSON.stringify(rows)}.split("\\n").filter(Boolean)) {
    const [day] = JSON.parse(row);
    if (day >= from && day <= through) console.log(row);
  }
}
`,
    { mode: 0o755 },
  );
}

function report(
  mode = "",
  json = true,
  repos = "fyodoriv/agentbrew fyodoriv/dotfiles",
  host?: string,
  emptyDay = emptyDayWith(3),
) {
  const gap = mode.startsWith("sync-gap") ? 14 : mode === "gap" ? 1 : null;
  const daily = Array.from({ length: 15 }, (_, i) => i)
    .filter((n) => n !== gap)
    .filter((n) => mode !== "earlier-gap" || n !== 4)
    .map((n) => {
      const inputTokens = mode === "rounding" && n === 1 ? 889 : n || 999;
      const counts = { inputTokens, cacheCreationTokens: 2, cacheReadTokens: 6, outputTokens: 4 };
      return {
        ...counts,
        date: date(n),
        project: "hidden",
        session: "hidden",
        agentBreakdowns: [{ ...counts, agent: n === 1 ? "codex" : "hidden" }],
        modelBreakdowns: [{ ...counts, modelName: n === 1 ? "gpt-5" : `hidden-${n}` }],
      };
    });
  const usage = { daily, [mode]: 1 };
  const clock = [];
  if (mode.startsWith("sync-")) {
    // Keep the finished sync in the past even when CI runs just after UTC midnight.
    const noon = Date.parse(date(0)) + 43200000;
    clock.push("--import", `data:text/javascript,Date.now=()=>${noon}`);
    const times: Record<string, string> = {
      "sync-early": "02:59:00Z",
      "sync-boundary": "03:00:00Z",
      "sync-future": "13:00:00Z",
      "sync-invalid": "06:01:00",
    };
    const status = {
      last_sync: mode === "sync-gap-old" ? `${date(13)}T02:59:00Z` : `${date(0)}T${times[mode] ?? "04:01:00+01:00"}`,
      archive_stale: mode === "sync-missing" ? undefined : mode === "sync-stale",
    };
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/sh
echo request >> "$HOME/requests"
if [ "$MODE" = sync-on-report ]; then
  reports=$(wc -c < "$HOME/reports")
  printf '{"last_sync":"${date(0)}T12:%02d:00Z","archive_stale":false}200' "$((reports * 2))"
  exit 0
fi
case "$*" in
 *"http://127.0.0.1:8080/api/v1/sync/status") printf '%s200' '${JSON.stringify(status)}' ;;
 *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
  }
  writeFileSync(
    join(dir, "agentsview"),
    `#!/bin/sh
if [ "$*" = "daemon status" ]; then
 case "$MODE" in sync-*) ;; *) exit 1 ;; esac
 echo 'agentsview running at http://${mode === "sync-remote" ? "viewer.example.com" : "127.0.0.1"}:8080'
 exit 0
fi
[ "$MODE" = sync-on-report ] && printf x >> "$HOME/reports"
case "$MODE" in
 sync-gap-old) [ "$4" = "--since" ] && [ "$5" = "${date(14)}" ] && echo 'Archive results may be stale.' >&2 ;;
 stale|sync-*) echo 'Archive results may be stale.' >&2 ;;
 missing) exit 1 ;;
esac
[ "$MODE" = sync-extra ] && echo 'Some results are incomplete.' >&2
case "$*" in
 "report stats --since 7d --json --timezone UTC --until ${date(0)}T00:00:00Z") echo '{"tool_mix":{"total_calls":3}}' ;;
 "report stats --since 7d --json --timezone UTC --until ${date(7)}T00:00:00Z") echo '{"tool_mix":{"total_calls":2}}' ;;
 "report usage daily --since 14d --json --timezone UTC --until ${date(0)}T00:00:00Z "*) echo '${JSON.stringify(usage)}' ;;
 "report usage daily --since ${date(gap ?? 1)} --json --timezone UTC --until ${date(gap ?? 1)} "*) echo '${emptyDay}' ;;
 *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  fakeGh(mode);
  return execFileSync(process.execPath, [...clock, "revamp/token-usage.mjs", ...(json ? ["--json"] : [])], {
    encoding: "utf8",
    env: { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, MODE: mode, REVAMP_TOKEN_REPOS: repos, GH_HOST: host },
  });
}

// Runs the report again with other GitHub answers, on the archive of the last report().
function usageWith(github: Github, ...args: string[]) {
  return usageIn("", github, ...args);
}

function usageIn(mode: string, github: Github, ...args: string[]) {
  fakeGh(mode, github);
  return JSON.parse(
    execFileSync(process.execPath, ["revamp/token-usage.mjs", "--json", ...args], {
      encoding: "utf8",
      env: { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, MODE: "", REVAMP_TOKEN_REPOS: "fyodoriv/agentbrew" },
    }),
  );
}

const repo = "fyodoriv/agentbrew";
const receipt = (github: Github, from = date(7), through = date(1)) =>
  usageWith(github, "--delivered", `${from}..${through}`);

test("exports the weekly merge with its first parent", () => {
  const [week] = usageWith({});
  expect(receipt({})).toEqual({
    counter: "s29",
    from: week.from,
    through: week.through,
    repos: [repo],
    merged: week.merged,
    complete: true,
    changes: [{ repo, pr: 1, commit: "a".repeat(40), parent: "b".repeat(40) }],
  });
});

test("exports a squash on both inclusive boundaries of a historical day", () => {
  const output = receipt({ merged: [29, 30, 31], squash: true }, date(30), date(30));
  expect(output).toMatchObject({
    from: date(30),
    through: date(30),
    merged: 1,
    complete: true,
    changes: [{ repo, pr: 1, commit: "a".repeat(40), parent: "b".repeat(40) }],
  });
});

test("marks the pull requests of one joint merge commit", () => {
  const output = receipt({ merged: [1, 2], joint: { 1: "b", 2: "b" } });
  const shared = { repo, commit: "a".repeat(40), parent: "b".repeat(40), shared_commit: true };
  expect(output).toEqual({
    counter: "s29",
    from: date(7),
    through: date(1),
    repos: [repo],
    merged: 2,
    complete: true,
    changes: [
      { ...shared, pr: 1 },
      { ...shared, pr: 2 },
    ],
  });
  expect(new Set(output.changes.map((c: { commit: string }) => c.commit)).size).toBe(1);
});

test.each([
  ["a missing merge commit", "", { 1: "b", 2: null }],
  ["a second parent for one commit", "", { 1: "b", 2: "c" }],
  ["a short search page", "short", { 1: "b", 2: "b" }],
  ["a partial search answer", "partial", { 1: "b", 2: "b" }],
])("rejects a joint merge with %s", (_, mode, joint) => {
  const output = usageIn(mode, { merged: [1, 2], joint }, "--delivered", `${date(7)}..${date(1)}`);
  expect(output).toMatchObject({ complete: false, reason: mode ? "page failed" : "unreadable", changes: [] });
});

function timedExport(mode: string) {
  fakeGh(mode);
  const clock = join(dir, "clock.mjs");
  writeFileSync(
    clock,
    `import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
import { writeFileSync } from "node:fs";
let now = 0;
Date.now = () => now;
timers.setTimeout = async (ms, value, options) => {
  if (${mode === "cancel"}) {
    writeFileSync(process.env.HOME + "/waiting", "");
    return new Promise((_, reject) => options?.signal.addEventListener("abort", () => {
      console.error("wait cancelled");
      reject(options.signal.reason);
    }));
  }
  now += ms;
  process.env.MINUTE = String(Math.floor(now / 60000));
};
syncBuiltinESMExports();`,
  );
  return spawnSync(
    process.execPath,
    ["--import", clock, "revamp/token-usage.mjs", "--delivered", "2026-12-01..2026-12-07", "--json"],
    { encoding: "utf8", timeout: 20000, env: { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, MINUTE: "0" } },
  );
}

test("shares a search minute across repositories and waits before search 31", () => {
  const result = timedExport("quota");
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({ complete: true, merged: 3004 });
  expect(output.changes).toHaveLength(3004);
  expect(result.stderr.trim()).toMatch(/^.*60 seconds.*$/);
  expect(readFileSync(join(dir, "minute-0"), "utf8")).toHaveLength(30);
  expect(readFileSync(join(dir, "minute-1"), "utf8")).toHaveLength(2);
});

test("cancels a pending quota wait when a commit read fails", () => {
  const result = timedExport("cancel");
  expect(result.stderr).toContain("wait cancelled");
  expect(JSON.parse(result.stdout)).toMatchObject({ complete: false, reason: "commit page failed" });
});

test("identifies a secondary limit with quota left and only the first diagnostic line", () => {
  const range = "2026-12-01..2026-12-07";
  const output = usageIn("secondary", {}, "--delivered", range);
  expect(output).toMatchObject({
    complete: false,
    reason: `page failed for ${repo} ${range}: gh: secondary rate limit (HTTP 403)`,
    changes: [],
  });
});

test("keeps the missing train pull request number in the receipt", () => {
  const output = receipt({ commits: [[2, "Takes #7"]], states: { 7: null } });
  expect(output.reason).toContain("#7");
});

test("exports both halves of a search above the result cap", () => {
  const output = usageIn("split-ok", {}, "--delivered", `${date(7)}..${date(1)}`);
  expect(output).toMatchObject({ complete: true, merged: 1001 });
  expect(output.changes.map(({ pr }: { pr: number }) => pr)).toEqual(Array.from({ length: 1001 }, (_, i) => i + 1));
});

test("refuses a search wait that would reach the five-minute export deadline", () => {
  const result = timedExport("deadline");
  expect(JSON.parse(result.stdout)).toMatchObject({
    complete: false,
    reason: "search limit exceeds export deadline",
    changes: [],
  });
  expect(result.stderr.trim().split("\n")).toHaveLength(4);
  expect(existsSync(join(dir, "log"))).toBe(false);
});

test.each([
  ["split-left", "page failed"],
  ["split-right", "page failed"],
  ["split-count", "count changed"],
  ["changed", "count changed"],
])("reports a failed split or changed page (%s)", (mode, reason) => {
  const output = usageIn(mode, { merged: Array(100).fill(1) }, "--delivered", `${date(7)}..${date(1)}`);
  expect(output).toMatchObject({ complete: false, reason, changes: [] });
});

test("exports only closed train PRs and marks the ones that share a train commit", () => {
  const github: Github = {
    merged: [],
    commits: [[2, "Takes #7 and #8"]],
    states: { 7: "CLOSED", 8: "OPEN" },
  };
  const [week] = usageWith(github);
  expect(receipt(github)).toMatchObject({
    merged: week.merged,
    complete: true,
    changes: [{ repo, pr: 7, commit: "d".repeat(40), parent: "e".repeat(40) }],
  });
  expect(receipt({ ...github, states: { 7: "CLOSED", 8: "CLOSED" } })).toMatchObject({
    merged: 2,
    complete: true,
    changes: [
      { pr: 7, commit: "d".repeat(40), shared_commit: true },
      { pr: 8, commit: "d".repeat(40), shared_commit: true },
    ],
  });
  expect(
    receipt({
      ...github,
      commits: [
        [2, "Takes #7"],
        [9, "Takes #7"],
      ],
    }),
  ).toMatchObject({
    merged: 0,
    complete: true,
    changes: [],
  });
});

test.each(["2026-12-09", "2026-12-28"])("keeps repeat train deliveries out of the week on %s", (later) => {
  fakeGh("", {
    merged: [],
    commits: [
      ["2026-12-06", "Takes #7", "b".repeat(40)],
      ["2026-11-29", "Takes #7", "a".repeat(40)],
    ],
    states: { 7: "CLOSED" },
  });
  for (const today of ["2026-12-08", later]) {
    const clock = join(dir, "clock.mjs");
    writeFileSync(
      clock,
      `import { mock } from "node:test";
mock.timers.enable({ apis: ["Date"], now: Date.parse("${today}") });`,
    );
    const output = execFileSync(
      process.execPath,
      ["--import", clock, "revamp/token-usage.mjs", "--delivered", "2026-12-01..2026-12-07", "--json"],
      {
        encoding: "utf8",
        env: { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, REVAMP_TOKEN_REPOS: repo },
      },
    );
    expect(JSON.parse(output), today).toMatchObject({ merged: 0, complete: true, changes: [] });
  }
});

test("marks missing integration evidence unreadable even with an exact search count", () => {
  expect(receipt({ merged: [1, 2] })).toMatchObject({
    merged: 2,
    complete: false,
    reason: "unreadable",
    changes: [],
  });
});

test("asks for UTC weeks, excludes today and caches complete searches", () => {
  const result = report();
  expect(JSON.parse(result)[0].meanInputPerTurn).toBeNull();
  expect(result).not.toContain("hidden");
  expect(report("", false)).not.toContain("hidden");
  expect(JSON.parse(result)).toMatchObject([
    {
      from: date(7),
      through: date(1),
      total: 112,
      agents: { codex: 13, other: 99 },
      models: { "gpt-5": 13, other: 99 },
      calls: 3,
      meanContext: 28,
      merged: 2,
      tokensPerPR: 56,
    },
    {
      from: date(14),
      through: date(8),
      total: 161,
      models: { other: 161 },
      calls: 2,
      meanContext: 66.5,
      merged: 4,
      tokensPerPR: 40.25,
    },
  ]);
  // One search for each repository and week; the second and third runs read the cache.
  expect(searches()).toBe(4);
  expect(readFileSync(join(dir, "calls"), "utf8")).toHaveLength(6);
});

test("counts context once per assistant turn and week without exposing labels", () => {
  execFileSync(
    "python3",
    [
      "-I",
      "-c",
      `
import sqlite3, pathlib
folder = pathlib.Path.home()/".agentsview"
folder.mkdir()
db = sqlite3.connect(folder/"sessions.db")
db.executescript("""
create table sessions(id,agent,deleted_at);
create table messages(id,session_id,role,timestamp,context_tokens,claude_message_id);
insert into sessions values (1,'claude',null),(2,'codex',null),(3,'hidden',null),(4,'codex','deleted');
insert into messages values
 (1,1,'assistant','${date(1)}',100,'a'),(2,1,'assistant','${date(1)}',100,'a'),
 (3,1,'assistant','${date(7)}',200,'b'),(4,2,'assistant','${date(1)}',60,null),
 (5,2,'assistant','${date(8)}',40,null),(6,3,'assistant','${date(1)}',90,null),
 (7,1,'user','${date(1)}',900,null),(8,4,'assistant','${date(1)}',900,null),
 (9,2,'assistant','${date(0)}',900,null),(10,2,'assistant','${date(1)}',0,null);
""")
`,
    ],
    { env: { HOME: dir, PATH: "/usr/bin:/bin" } },
  );
  const [recent, prior] = JSON.parse(report());
  expect(recent.meanInputPerTurn).toEqual({ claude: 150, codex: 60, other: 90 });
  expect(prior.meanInputPerTurn).toEqual({ codex: 40 });
  expect(report("", false)).toContain("meanInputPerTurn");
  expect(JSON.parse(report("earlier-gap"))[0].meanInputPerTurn).toBeNull();
});

test("S29 recognizes removed worktrees and only the coordinator roots", () => {
  const labels = execFileSync(
    "python3",
    [
      "-I",
      "-c",
      `
import json, pathlib, runpy
project = runpy.run_path("revamp/turn-input.py")["project"]
paths = ["apps", "apps/tooling", "apps/tooling/wt/ab-river", "apps/tooling/wt.noindex/df-moon/src",
         "apps/tooling/wt/cb-sun", "apps/tooling/wt.noindex/tasks.md-lake",
         "orca/workspaces/agentbrew/free-name/docs", "apps/tooling/wt.noindex/unmatched",
         "apps/tooling/wt/unmatched", "vanished", "apps/tooling/elsewhere", "orca/workspaces/elsewhere/free-name"]
print(json.dumps([project(str(pathlib.Path.home()/p), ["agentbrew","dotfiles","careerbrew","tasks.md"]) for p in paths]))
`,
    ],
    { encoding: "utf8", env: { HOME: dir, PATH: "/usr/bin:/bin" } },
  );
  expect(JSON.parse(labels)).toEqual([...Array(7).fill("plan"), "unknown", "unknown", "unknown", "other", "other"]);
});

test("S29 explains a failed project read without changing the verdict", () => {
  execFileSync("python3", [
    "-I",
    "-c",
    `import pathlib, sqlite3, sys
folder = pathlib.Path(sys.argv[1])/".agentsview"
folder.mkdir()
sqlite3.connect(folder/"sessions.db").executescript("""
create table sessions(id,agent,deleted_at);
create table messages(id,session_id,role,timestamp,context_tokens,claude_message_id);
insert into sessions values (1,'codex',null);
insert into messages values (1,1,'assistant','${date(1)}',75,null);
create table usage_events(unreadable);
""")`,
    dir,
  ]);
  expect(JSON.parse(report())[0]).toMatchObject({
    meanInputPerTurn: { codex: 75 },
    tokensPerPR: 56,
    planTokensPerPR: null,
    planReason: "Project counts unavailable.",
    warnings: [],
  });
});

test("S29 separates plan worktrees, other projects and unknown folders without printing names", () => {
  execFileSync(
    "python3",
    [
      "-I",
      "-c",
      `
import sqlite3, pathlib
folder = pathlib.Path.home()/".agentsview"
folder.mkdir()
db = sqlite3.connect(folder/"sessions.db")
db.executescript("""
create table sessions(id,agent,deleted_at,start_cwd,cwd);
create table messages(id,session_id,role,timestamp,context_tokens,claude_message_id,claude_request_id,model,token_usage);
create table usage_events(session_id,occurred_at,input_tokens,cache_creation_input_tokens,cache_read_input_tokens,output_tokens);
insert into sessions values
 (1,'codex',null,'/fixture/apps/tooling/agentbrew/src','/fixture/changed'),
 (2,'codex',null,'','/fixture/orca/workspaces/dotfiles/sprint-dotfiles-gone/sub'),
 (3,'codex',null,'/fixture/apps/agentbrew-extra',null),
 (4,'codex',null,'/fixture/vanished',null),
 (5,'codex','deleted','/fixture/apps/agentbrew',null);
insert into messages values
 (1,1,'assistant','${date(7)}',40,'a','b','hidden',
 '{"input_tokens":20,"cache_creation_input_tokens":10,"cache_read_input_tokens":10,"output_tokens":10}');
insert into messages select 2,session_id,role,timestamp,context_tokens,claude_message_id,claude_request_id,model,token_usage from messages;
insert into usage_events values
 (2,'${date(1)}',6,4,12,8),
 (3,'${date(1)}',2,0,12,8),(4,'${date(1)}',0,0,8,2),
 (5,'${date(1)}',99,0,0,0),(1,'${date(0)}',99,0,0,0),
 (4,'${date(8)}',77,14,42,28);
""")
`,
    ],
    { env: { HOME: dir, PATH: "/usr/bin:/bin" } },
  );
  const json = report();
  const [week, prior] = JSON.parse(json);
  expect(week).toMatchObject({
    tokensPerPR: 56,
    planTokensPerPR: 40,
    otherShare: 22 / 112,
    notKnownTokens: 10,
    warnings: [],
  });
  expect(prior).toMatchObject({ tokensPerPR: 40.25, planTokensPerPR: null, notKnownTokens: 161, warnings: [] });
  const plain = report("", false);
  expect(plain).toContain("planTokensPerPR unknown");
  expect(plain).toContain("more than 10%");
  expect(json + plain).not.toMatch(/fixture|agentbrew|dotfiles|changed|gone|vanished|hidden|sub\b/);
  execFileSync("python3", [
    "-I",
    "-c",
    `import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("insert into usage_events values (1,'${date(1)}',889,0,0,0)")`,
    join(dir, ".agentsview", "sessions.db"),
  ]);
  expect(JSON.parse(report("rounding"))[0]).toMatchObject({
    tokensPerPR: 500,
    planTokensPerPR: 484.5,
    otherShare: 0.022,
    notKnownTokens: 10,
  });
  expect(JSON.parse(report())[0]).toMatchObject({ tokensPerPR: 56, planTokensPerPR: null, warnings: [] });
});

test("GH_HOST cannot redirect the public search or change its cache key", () => {
  const repo = "fyodoriv/agentbrew";
  expect(JSON.parse(report("", true, repo, "github.example.com"))[0].merged).toBe(1);
  expect(JSON.parse(report("", true, repo))[0].merged).toBe(1);
  expect(searches()).toBe(2);
});

test.each(["partial", "commits"])("never caches %s reads", (mode) => {
  expect(JSON.parse(report(mode))[0]).toMatchObject({ merged: null, tokensPerPR: null });
  expect(JSON.parse(report())[0].merged).toBe(2);
});

test("a week without merges has no tokens per merged pull request", () => {
  expect(JSON.parse(report("empty"))[0]).toMatchObject({ merged: 0, tokensPerPR: null });
});

test("counts a range with 1,000 rows or more, past the search row limit", () => {
  expect(JSON.parse(report("big"))[0]).toMatchObject({ merged: 2000, warnings: [] });
});

test("reads the tracked repository list when the variable is not set", () => {
  expect(JSON.parse(report("", true, ""))[0]).toMatchObject({ merged: 4, warnings: [] });
  expect(searches()).toBe(8);
});

test("counts a closed pull request that a merged train takes, once", () => {
  report(); // writes the fake archive
  rmSync(join(dir, ".cache"), { recursive: true, force: true });
  const output = usageWith({
    commits: [
      [1, "chore: train\n\nTakes #7 at abc123 as one commit (#1)."],
      [2, "Takes #8 and #9."],
      [9, "Takes #7 at abc123 as one commit (#1)."],
    ],
    states: { 7: "CLOSED", 8: "MERGED", 9: "CLOSED" },
  });
  // #8 is already in the merge search. #7 belongs to the week that first took it.
  expect(output.map((w: { merged: number }) => w.merged)).toEqual([2, 3]);
});

test.each([
  ["is an issue", undefined],
  ["GitHub cannot return", null],
] as const)("a taken number that %s makes the count unknown and is not cached", (_, state) => {
  report(); // writes the fake archive
  rmSync(join(dir, ".cache"), { recursive: true, force: true });
  const commits: Commit[] = [[1, "Takes #7 and #9."]];
  const states: Record<number, string | null> = { 7: "CLOSED" };
  if (state === null) states[9] = null;
  const [week] = usageWith({ commits, states });
  expect(week).toMatchObject({ merged: null, tokensPerPR: null });
  expect(week.warnings.join(" ")).toContain("#9");
  expect(usageWith({ commits, states: { 7: "CLOSED", 9: "CLOSED" } })[0]).toMatchObject({ merged: 3 });
});

test.each(["planOnlySessions", "partlyCapturedSessions"])("a day with %s in its totals is not empty", (flag) => {
  const day = emptyDayWith(0, { [flag]: 1 });
  const [week] = JSON.parse(report("gap", true, "fyodoriv/agentbrew", undefined, day));
  expect(week).toMatchObject({ total: null, tokensPerPR: null });
});

test.each([
  [0, { total: 99 }],
  [3, { total: null, tokensPerPR: null }],
])("a day without an archive row, with %i sessions, gives %o", (sessions, expected) => {
  const output = JSON.parse(report("gap", true, "fyodoriv/agentbrew", undefined, emptyDayWith(sessions)));
  expect(output[0]).toMatchObject(expected);
});

test("a warned zero-session day completes the earlier week when every report warns", () => {
  const [week, prior] = JSON.parse(report("sync-gap", true, undefined, undefined, emptyDayWith(0)));
  expect(week).toMatchObject({ total: 112, tokensPerPR: 56, warnings: [] });
  expect(prior).toMatchObject({ total: 135, tokensPerPR: 33.75, warnings: [] });
  expect(readFileSync(join(dir, "requests"), "utf8")).toBe("request\n");
});

test("a sync one minute short of the missing day's margin cannot prove zero sessions", () => {
  const [week, prior] = JSON.parse(report("sync-gap-old", true, undefined, undefined, emptyDayWith(0)));
  expect(week.total).toBe(112);
  expect(prior).toMatchObject({ total: null, tokensPerPR: null });
  expect(readFileSync(join(dir, "requests"), "utf8")).toBe("request\n");
});

test("one finished sync covers both weekly reports despite archive warnings", () => {
  const [week, prior] = JSON.parse(report("sync-late"));
  expect(week).toMatchObject({ total: 112, tokensPerPR: 56, warnings: [] });
  expect(prior).toMatchObject({ total: 161, tokensPerPR: 40.25, warnings: [] });
  expect(readFileSync(join(dir, "requests"), "utf8")).toBe("request\n");
});

test.each(["sync-early", "sync-boundary"])("%s covers only the earlier stats window", (mode) => {
  const [week, prior] = JSON.parse(report(mode));
  expect(week).toMatchObject({ total: null, tokensPerPR: null, calls: null });
  expect(prior.calls).toBe(2);
});

test("a second warning prevents acceptance of a covered archive", () => {
  expect(JSON.parse(report("sync-extra"))[0].total).toBeNull();
});

test("each warned report advances the viewer sync by two minutes", () => {
  writeFileSync(join(dir, "reports"), "");
  const [week, prior] = JSON.parse(report("sync-on-report"));
  expect(week).toMatchObject({ total: 112, tokensPerPR: 56, warnings: [] });
  expect(prior).toMatchObject({ total: 161, tokensPerPR: 40.25, warnings: [] });
  expect(readFileSync(join(dir, "reports"), "utf8")).toBe("xxx");
  expect(readFileSync(join(dir, "requests"), "utf8")).toBe("request\n");
});

test.each(["sync-stale", "sync-future", "sync-invalid", "sync-missing"])("%s cannot prove coverage", (mode) => {
  expect(JSON.parse(report(mode))[0]).toMatchObject({ total: null, tokensPerPR: null });
});

test("never requests sync status from a remote address", () => {
  expect(JSON.parse(report("sync-remote"))[0].total).toBeNull();
  expect(existsSync(join(dir, "requests"))).toBe(false);
});

test.each(["missing", "stale", "planOnlySessions", "partlyCapturedSessions"])("%s coverage cannot pass", (mode) => {
  const [week, prior] = JSON.parse(report(mode));
  expect(prior.total).toBe(mode.endsWith("gap") ? 161 : null);
  expect(week).toMatchObject({ total: null, meanContext: null, tokensPerPR: null });
  expect(week.warnings.length).toBeGreaterThan(0);
});

test("one unapproved repository blocks all GitHub calls", () => {
  const result = report("", true, "fyodoriv/agentbrew hidden/unlisted");
  expect(result).not.toContain("hidden");
  for (const week of JSON.parse(result)) expect(week).toMatchObject({ merged: null, tokensPerPR: null });
  expect(existsSync(join(dir, "log"))).toBe(false);
});

test("trial uses the same worker folders in both inclusive UTC ranges", () => {
  execFileSync(
    "python3",
    [
      "-I",
      "-c",
      `
import sqlite3, pathlib
folder = pathlib.Path.home()/".agentsview"
folder.mkdir()
db = sqlite3.connect(folder/"sessions.db")
db.executescript("""
create table sessions(id,agent,deleted_at,start_cwd,cwd);
create table messages(id,session_id,role,timestamp,context_tokens,claude_message_id);
insert into sessions values
 (1,'claude',null,'/sample/worker one/src','/elsewhere'),
 (2,'codex',null,null,'/sample/worker2'),
 (3,'claude',null,'/sample/worker20','/sample/worker2'),
 (4,'codex',null,'/elsewhere','/elsewhere');
insert into messages values
 (1,1,'assistant','${date(12)}T00:00:00Z',200,'a'),
 (2,1,'assistant','${date(12)}T00:00:00Z',200,'a'),
 (3,2,'assistant','${date(10)}T23:59:59Z',400,null),
 (4,1,'assistant','${date(8)}',100,'b'),
 (5,1,'assistant','${date(7)}',120,'c'),
 (6,2,'assistant','${date(6)}',80,null),
 (7,3,'assistant','${date(11)}',9000,null),
 (8,4,'assistant','${date(8)}',8000,null),
 (9,1,'assistant','${date(9)}',10000,'d');
""")
`,
    ],
    { env: { HOME: dir, PATH: "/usr/bin:/bin" } },
  );
  fakeGh("", { merged: [12, 9, 8, 6] });
  const args = [
    "revamp/token-usage.mjs",
    "--json",
    "--baseline",
    `${date(12)}..${date(10)}`,
    "--trial",
    `${date(8)}..${date(6)}`,
  ];
  const env = { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, REVAMP_TOKEN_REPOS: "fyodoriv/agentbrew" };
  const trial = (...folders: string[]) =>
    execFileSync(process.execPath, [...args, ...folders.flatMap((p) => ["--worker", p])], { env, encoding: "utf8" });
  const result = trial("/sample/worker one", "/sample/worker2");
  expect(result).not.toContain("/sample");
  const [before, after] = JSON.parse(result);
  expect(before).toMatchObject({
    turns: 2,
    turnsByAgent: { claude: 1, codex: 1 },
    tokensPerTurn: 300,
    merged: 1,
    mergesPer1000Turns: 500,
  });
  expect(after).toMatchObject({
    turns: 3,
    turnsByAgent: { claude: 2, codex: 1 },
    meanInputPerTurn: { claude: 110, codex: 80 },
    tokensPerTurn: 100,
    merged: 2,
  });
  expect(after.mergesPer1000Turns).toBeCloseTo(2000 / 3);
  expect(JSON.parse(trial("/sample/absent"))[0].mergesPer1000Turns).toBeNull();
});

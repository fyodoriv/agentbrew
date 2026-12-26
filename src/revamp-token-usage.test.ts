import { execFileSync } from "node:child_process";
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
function report(mode = "", json = true, repos = "fyodoriv/agentbrew fyodoriv/dotfiles", host?: string) {
  const daily = Array.from({ length: 15 }, (_, i) => i)
    .filter((n) => mode !== "gap" || n !== 1)
    .filter((n) => mode !== "earlier-gap" || n !== 4)
    .map((n) => {
      const counts = { inputTokens: n || 999, cacheCreationTokens: 2, cacheReadTokens: 6, outputTokens: 4 };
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
  writeFileSync(
    join(dir, "agentsview"),
    `#!/bin/sh
case "$MODE" in
 stale) echo 'Archive results may be stale.' >&2 ;;
 missing) exit 1 ;;
esac
case "$*" in
 "report stats --since 7d --json --timezone UTC --until ${date(0)}T00:00:00Z") echo '{"tool_mix":{"total_calls":3}}' ;;
 "report stats --since 7d --json --timezone UTC --until ${date(7)}T00:00:00Z") echo '{"tool_mix":{"total_calls":2}}' ;;
 "report usage daily --since 14d --json --timezone UTC --until ${date(0)}T00:00:00Z "*) echo '${JSON.stringify(usage)}' ;;
 *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const pages =
    mode === "empty"
      ? [{ incomplete_results: true, total_count: 0, items: [] }]
      : [1, 8, 14].map((ago) => ({
          incomplete_results: mode === "partial" && ago === 8,
          total_count: mode === "cap" ? 1000 : mode === "short" ? 4 : 3,
          items: [{ id: mode === "duplicate" ? 1 : ago, pull_request: { merged_at: `${date(ago)}T10:00:00Z` } }],
        }));
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo query >> "$HOME/log"
case "$*" in
 "api search/issues --hostname github.com "*--paginate*--slurp*"merged:${date(14)}..${date(1)}"*) ;;
 *) exit 1 ;;
esac
echo '${JSON.stringify(pages)}'
`,
    { mode: 0o755 },
  );
  return execFileSync(process.execPath, ["revamp/token-usage.mjs", ...(json ? ["--json"] : [])], {
    encoding: "utf8",
    env: { HOME: dir, PATH: `${dir}:/usr/bin:/bin`, MODE: mode, REVAMP_TOKEN_REPOS: repos, GH_HOST: host },
  });
}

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
  expect(readFileSync(join(dir, "log"), "utf8")).toBe("query\nquery\n");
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

test("GH_HOST cannot redirect the public search or change its cache key", () => {
  const repo = "fyodoriv/agentbrew";
  expect(JSON.parse(report("", true, repo, "github.example.com"))[0].merged).toBe(1);
  expect(JSON.parse(report("", true, repo))[0].merged).toBe(1);
  expect(readFileSync(join(dir, "log"), "utf8")).toBe("query\n");
});

test.each(["empty", "partial", "cap", "short", "duplicate"])("never caches %s searches", (mode) => {
  expect(JSON.parse(report(mode))[0]).toMatchObject({ merged: null, tokensPerPR: null });
  expect(JSON.parse(report())[0].merged).toBe(2);
});

test.each([
  "missing",
  "stale",
  "gap",
  "earlier-gap",
  "planOnlySessions",
  "partlyCapturedSessions",
])("%s coverage cannot pass", (mode) => {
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
  const items = [12, 9, 8, 6].map((ago) => ({ id: ago, pull_request: { merged_at: `${date(ago)}T10:00:00Z` } }));
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
case "$*" in
  *"--hostname github.com "*"merged:${date(12)}..${date(6)}"*) echo '${JSON.stringify([{ incomplete_results: false, total_count: 4, items }])}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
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

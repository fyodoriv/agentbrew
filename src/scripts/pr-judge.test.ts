import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, expect, it } from "vitest";

const runner = join(import.meta.dirname, "../../revamp/pr-judge.mjs");
const head = "a".repeat(40);
const base = "b".repeat(40);
let dir: string;

function stub(name: string, body: string) {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nset -e\ncd "$(dirname "$0")"\n${body}`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  dir = mkdtempSync(join(homedir(), "judge-fixture-"));
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(dir, "scores"), "8\n9\n10\n8\n");
  writeFileSync(
    join(dir, "pr"),
    JSON.stringify({ number: 42, state: "open", head: { sha: head }, base: { sha: base, ref: "main" } }),
  );
  writeFileSync(
    join(dir, "view"),
    JSON.stringify({
      state: "OPEN",
      headRefOid: head,
      baseRefOid: base,
      labels: [],
      closingIssuesReferences: [{ number: 7, url: "https://github.com/fixture/repo/issues/7" }],
    }),
  );
  stub(
    "git",
    `case "$1" in
fetch) exit 0 ;;
rev-parse) echo false ;;
cat-file) echo missing ;;
merge-base) echo ${base} ;;
diff) echo 'example diff for PR 42' ;;
*) exit 1 ;;
esac`,
  );
  stub(
    "gh",
    `echo "$*" >>calls
case "$*" in
'api user --jq .login') echo judge-bot ;;
'api repos/fixture/repo/pulls/42') cat pr ;;
'api repos/fixture/repo/pulls/42 --jq '*)
  if [ -e moved ]; then echo closed; else echo 'open ${head} ${base}'; fi ;;
'pr view '*) cat view ;;
'issue view '*) echo '{"title":"Requested behavior","labels":[{"name":"tasks.md"}]}' ;;
'api --silent repos/fixture/repo/statuses/'*)
  for arg in "$@"; do case "$arg" in description=*) printf '%s' "\${arg#description=}" >description ;; esac; done ;;
'api --paginate --slurp repos/fixture/repo/commits/'*)
  node -e 'console.log(JSON.stringify([[{context:"Sonnet PR judges", creator:{login:"judge-bot"},state:"success",description:require("fs").readFileSync("description","utf8")}]]))' ;;
'pr checks '*) cat checks ;;
'pr comment '*) cat >comment; echo 'https://github.com/fixture/repo/pull/42#issuecomment-1' ;;
*) exit 1 ;;
esac`,
  );
  stub(
    "claude",
    `test -z "$GH_TOKEN"
case "$*" in *--safe-mode*--tools*--strict-mcp-config*--no-session-persistence*) ;; *) exit 1 ;; esac
cat >input
grep -q 'Requested behavior' input
grep -q 'example diff for PR 42' input
grep -q '${head}' input
echo session >>sessions
n=$(wc -l <sessions | tr -d ' ')
score=$(sed -n "$n"p scores)
if [ "$n" = 3 ] && [ -e push ]; then touch moved; fi
node -e 'console.log(JSON.stringify({modelUsage:{"claude-sonnet-fixture":{}},result:JSON.stringify({score:Number(process.argv[1]),reason:"reviewed"})}))' "$score"`,
  );
});

function run(mode = "run", bot = "judge-bot") {
  return spawnSync(process.execPath, [runner, mode, "fixture/repo", "42"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      PATH: [dir, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
      BASH_ENV: "",
      ENV: "",
      GH_TOKEN: "fixture",
      REVAMP_JUDGE_BOT: bot,
    },
  });
}

const read = (name: string) => readFileSync(join(dir, name), "utf8");

it("publishes both independent rounds on the same full head before setting success", () => {
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const blocks = read("comment").split("PR-JUDGE-VERDICT\n").slice(1);
  expect(blocks).toHaveLength(4);
  expect(blocks.every((block) => block.includes(`Head: ${head}\n`))).toBe(true);
  const rounds = blocks.map((block) => Number(block.match(/Round: (\d+)/)?.[1]));
  expect(rounds).toEqual([rounds[0], rounds[0], rounds[0] + 1, rounds[0] + 1]);
  expect(blocks.map((block) => block.split("\n")[0])).toEqual([
    "Judge: correctness",
    "Judge: reliability",
    "Judge: correctness",
    "Judge: reliability",
  ]);
  expect(read("calls")).toMatch(/state=pending[\s\S]*pr comment[\s\S]*state=success/);
});

it("records a failed second round and withholds success", () => {
  writeFileSync(join(dir, "scores"), "9\n8\n7\n10\n");
  expect(run().status).toBe(1);
  expect(read("comment")).toContain("Score: 7/10");
  expect(read("calls")).toContain("state=failure");
  expect(read("calls")).not.toContain("state=success");
});

it("rejects a changed PR during the second round before publishing", () => {
  writeFileSync(join(dir, "push"), "");
  expect(run().status).toBe(1);
  expect(read("calls")).toContain("state=error");
  expect(read("calls")).not.toContain("pr comment");
});

it("refuses the owner identity for gate writes and keeps bootstrap read-only", () => {
  expect(run("run", "fixture").status).toBe(1);
  expect(read("calls")).toBe("");
  const result = run("bootstrap");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("PR-JUDGE-VERDICT");
  expect(read("calls")).not.toMatch(/statuses\/|pr comment/);
});

it("allows the coordinator to act only when the same request has passed and CI is green", () => {
  expect(run().status).toBe(0);
  writeFileSync(join(dir, "checks"), JSON.stringify([{ name: "CI", bucket: "pending" }]));
  expect(run("ready").status).toBe(1);
  writeFileSync(
    join(dir, "checks"),
    JSON.stringify([
      { name: "Sonnet PR judges", bucket: "pass" },
      { name: "CI", bucket: "pass" },
    ]),
  );
  const green = run("ready");
  expect(green.status, green.stderr).toBe(0);
  expect(green.stdout.trim()).toBe(head);
  writeFileSync(join(dir, "description"), read("description").replace("PR #42:", "PR #43:"));
  expect(run("ready").status).toBe(1);
});

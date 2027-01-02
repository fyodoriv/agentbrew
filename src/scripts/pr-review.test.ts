import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";

const script = join(import.meta.dirname, "../../revamp/pr-review.mjs");
const repo = "fyodoriv/agentbrew";
const head = "a".repeat(40);
const base = "b".repeat(40);
const since = "2026-12-22T00:00:00Z";
const AUDIT_DEADLINE_TEST_TIMEOUT_MS = 10_000;
let dir: string;

const review = (id: string, over: { head?: string; author?: string; verdict?: string; base?: string } = {}) => ({
  author: { login: over.author ?? "fyodoriv" },
  body: `PR-REVIEW v1\nHead: ${over.head ?? head}\n${over.base ? `Base: ${over.base}\n` : ""}Reviewer: model, fresh context\nReview id: ${id}\nVerdict: ${over.verdict ?? "approve"}\nRisk: normal\n\nNo findings.`,
});

function answer(over: Record<string, unknown> = {}, file = "pr") {
  writeFileSync(
    join(dir, file),
    JSON.stringify({
      number: 42,
      title: "fix: thing",
      author: { login: "fyodoriv", is_bot: false },
      headRefOid: head,
      headRefName: "fix/thing",
      closingIssuesReferences: [{ number: 7, url: `https://github.com/${repo}/issues/7` }],
      comments: [review("one")],
      files: [{ path: "src/status.ts" }],
      changedFiles: 1,
      statusCheckRollup: [{ conclusion: "SUCCESS" }],
      ...over,
    }),
  );
  const files = (over.files ?? [{ path: "src/status.ts" }]) as { path: string }[];
  writeFileSync(join(dir, `${file}-files`), files.map(({ path }) => JSON.stringify([path, null])).join("\n"));
}

function run(args: string[], input?: string, entry = script, ids: Record<string, string> = {}) {
  return spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    input,
    timeout: 10_000,
    env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir, OSS_READINESS_INTERNAL_PATTERN: "made-up-private-name", ...ids },
  });
}

const ready = () => run(["ready", repo, "42"]);
const risky = { files: [{ path: "hooks/checks/x.sh" }] };

beforeEach(() => {
  dir = mkdtempSync(join(homedir(), "review-fixture-"));
  // `pr view` answers from "pr". When "moved" exists, the second read answers from it.
  // `api` prints "apifiles": the old and new paths of the REST file list.
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
cd "$(dirname "$0")"
case "$1 $2" in
'pr view')
  echo "$*" >>fields
  if [ -e slow-audit ]; then sleep 1.25; fi
  if [ -e "fail-pr-$3" ]; then echo 'API rate limit exceeded' >&2; exit 1; fi
  case "$*" in
    *'--json number,headRefOid,state,mergedAt')
      if [ -e "pr-$3-meta" ]; then cat "pr-$3-meta"; exit; fi ;;
  esac
  if [ -e moved ] && [ -e seen ]; then cat moved; elif [ -e "pr-$3" ]; then cat "pr-$3"; else cat pr; fi
  printf '%s\\n' "$3" >>views; : >seen ;;
'api graphql')
  printf '%s\\n' "$@" >search
  if [ -e slow-audit ]; then sleep 1.25; fi
  cat pages ;;
'pr list') : >closures; cat closed 2>/dev/null || echo '[]' ;;
'api repos/${repo}/issues/7') cat issue 2>/dev/null || { echo 'gh: Not Found (HTTP 404)' >&2; exit 1; } ;;
'api repos/${repo}') echo '{"default_branch":"main"}' ;;
'api repos/${repo}/compare/${"e".repeat(40)}...${base}?per_page=1') cat train-boundary ;;
'api repos/${repo}/compare/${base}...main?per_page=1') cat default-compare ;;
'api repos/${repo}/compare/${base}...${head}?per_page=1') cat compare ;;
'api repos/${repo}/compare/${"e".repeat(40)}...main?per_page=1') cat default-compare ;;
'api repos/${repo}/compare/${"e".repeat(40)}...${"c".repeat(40)}?per_page=1') cat compare ;;
'api --paginate')
  case "$3" in
    --slurp) cat trains 2>/dev/null || echo '[[]]' ;;
    repos/${repo}/commits/${"c".repeat(40)}?per_page=100) cat repair-files ;;
    repos/${repo}/commits/${"f".repeat(40)}?per_page=100) cat earlier-files ;;
    repos/${repo}/compare/${base}...${head}?per_page=100) cat inner-commits ;;
    repos/${repo}/compare/${base}...${"c".repeat(40)}?per_page=100) cat train-commits ;;
    repos/${repo}/compare/${base}...${"d".repeat(40)}?per_page=100) cat other-commits ;;
    */files*)
      [ ! -e apifail ] || { echo 'API rate limit exceeded' >&2; exit 1; }
      echo "$*" >>calls
      n="\${3#*/pulls/}"; n="\${n%%/*}"
      if [ -e apifiles ]; then cat apifiles; elif [ -e "pr-$n-files" ]; then cat "pr-$n-files"; else cat pr-files; fi ;;
  esac ;;
'pr comment') cat >comment; echo 'https://github.com/${repo}/pull/42#issuecomment-1' ;;
*) exit 1 ;;
esac
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  answer();
});

function pages(heads: string[], reportedCount = heads.length) {
  writeFileSync(
    join(dir, "pages"),
    JSON.stringify({
      data: {
        search: {
          issueCount: reportedCount,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: heads.map((oid, index) => ({ number: index + 42, headRefOid: oid, mergedAt: since })),
        },
      },
    }),
  );
}

const merged = () => run(["check-merged", repo, since]);

it("reads small metadata pages, caches files, and reads mutable evidence again", () => {
  pages([head, head]);
  answer();
  answer({ number: 43 }, "pr-43");
  expect(JSON.parse(merged().stdout)).toMatchObject([
    { number: 42, review: null },
    { number: 43, review: null },
  ]);
  const search = readFileSync(join(dir, "search"), "utf8");
  expect(search).toContain("first: 100");
  expect(search).toContain(`merged:${since}..`);
  expect(search).not.toContain("statusCheckRollup");
  const views = () => readFileSync(join(dir, "views"), "utf8").trim().split("\n").sort();
  expect(views()).toEqual(["42", "43"]);
  const fileReads = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").length;
  expect(fileReads()).toBe(2);
  answer({ comments: [], statusCheckRollup: [{ conclusion: "FAILURE" }], closingIssuesReferences: [] });
  expect(JSON.parse(merged().stdout)[0]).toMatchObject({
    bot: false,
    review: "no review of the merged head",
    checks: "a check did not pass",
    task: expect.any(String),
  });
  expect(views()).toEqual(["42", "42", "43", "43"]);
  expect(fileReads()).toBe(2);
  answer({ author: { login: "fixture-bot", is_bot: true } });
  expect(JSON.parse(merged().stdout)[0]).toMatchObject({ bot: true });
  pages([base, head]);
  answer({ headRefOid: base, comments: [review("one", { head: base })] });
  expect(merged().status).toBe(0);
  expect(fileReads()).toBe(3);
});

it("judges the same head again when the risky-path rule changes", () => {
  const entry = join(dir, "pr-review.mjs");
  const alias = join(dir, "review-link.mjs");
  symlinkSync(entry, alias);
  writeFileSync(entry, readFileSync(join(import.meta.dirname, "../../hooks/lib/pr-review.mjs")));
  const rules = join(dir, "risky-paths.tsv");
  const header = "repo\tpath_regex\twhy\n";
  writeFileSync(rules, header);
  pages([head]);
  const runMerged = () => {
    const result = run(["check-merged", repo, since], undefined, alias);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toBe("");
    return JSON.parse(result.stdout);
  };
  expect(runMerged()).toMatchObject([{ review: null }]);
  writeFileSync(rules, `${header}*\t^src/status\\.ts$\tfixture\n`);
  expect(runMerged()).toMatchObject([{ review: expect.stringContaining("needs two reviews") }]);
});

it("fails closed when the merged search is incomplete", () => {
  pages([head], 2);
  expect(merged()).toMatchObject({ status: 1, stdout: "" });
  expect(existsSync(join(dir, "views"))).toBe(false);
});

it.each(["Part of #7", "Refs #7"])("accepts %s only for an issue in the same repo", (body) => {
  answer({ body, closingIssuesReferences: [] });
  expect(ready().status).toBe(1);
  writeFileSync(join(dir, "issue"), JSON.stringify({ number: 7, pull_request: {} }));
  expect(ready().status).toBe(1);
  writeFileSync(join(dir, "issue"), JSON.stringify({ number: 7, state: "closed" }));
  expect(ready().status).toBe(0);
});

it("prints the merge head for a normal PR with one review", () => {
  expect(ready()).toMatchObject({ status: 0, stdout: `${head}\n` });
});

it.each([
  ["a review of an old head", { comments: [review("one", { head: "b".repeat(40) })] }, "no review of the merged head"],
  ["a review by a stranger", { comments: [review("one", { author: "stranger" })] }, "no review of the merged head"],
  ["a review that asks for changes", { comments: [review("one", { verdict: "changes" })] }, "does not approve"],
  ["no issue", { closingIssuesReferences: [] }, "closes no issue"],
  [
    "an issue in another repo",
    { closingIssuesReferences: [{ url: "https://github.com/x/y/issues/7" }] },
    "closes no issue",
  ],
  ["a red check", { statusCheckRollup: [{ conclusion: "FAILURE" }] }, "a check did not pass"],
  ["a pending check", { statusCheckRollup: [{ conclusion: "", status: "IN_PROGRESS" }] }, "a check did not pass"],
  ["only skipped checks", { statusCheckRollup: [{ conclusion: "SKIPPED" }] }, "no check succeeded"],
  ["a risky PR with one review", risky, "needs two reviews"],
  ["two comments with the same id", { ...risky, comments: [review("one"), review("one")] }, "needs two reviews"],
  ["a changed-file list cut short", { changedFiles: 101 }, "changed-file list is unreadable"],
])("is not ready with %s", (_name, over, missing) => {
  answer(over);
  const result = ready();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(missing);
});

it("accepts a risky PR with two review ids, one from the bot account", () => {
  answer({ ...risky, comments: [review("one"), review("two", { author: "github-actions" })] });
  expect(ready().status).toBe(0);
});

it("lets a review id that asked for changes approve the same head later", () => {
  answer({ comments: [review("one", { verdict: "changes" }), review("one")] });
  expect(ready().status).toBe(0);
});

it("asks no written task of a merge train, and counts no bot PR", () => {
  const train = {
    title: "fix(core)!: recover the queue",
    headRefName: "train/2026-12-22-a",
    isCrossRepository: false,
  };
  answer({ ...train, closingIssuesReferences: [] });
  expect(ready().status).toBe(0);
  answer({ author: { is_bot: true }, closingIssuesReferences: [], comments: [] });
  expect(ready().status).toBe(0);
  const list = JSON.stringify([JSON.parse(readFileSync(join(dir, "pr"), "utf8"))]);
  expect(JSON.parse(run(["check", repo], list).stdout)).toMatchObject([{ number: 42, bot: true }]);
});

it.each([
  "hooks/dispatch.sh",
  "Hooks/dispatch.sh",
  "src/core/secret-detector.ts",
  "src/memory/backup.ts",
  "src/clean.ts",
  "src/source-skill-prune.ts",
  "scripts/prune-merged-worktrees.sh",
  "revamp/pr-review.mjs",
])("needs two reviews for %s", (path) => {
  answer({ files: [{ path }] });
  expect(ready().stderr).toContain("needs two reviews");
});

it("needs two reviews for a file renamed out of a risky path", () => {
  writeFileSync(join(dir, "apifiles"), JSON.stringify(["src/dispatch.sh", "hooks/dispatch.sh"]));
  answer({ files: [{ path: "src/dispatch.sh" }] });
  expect(ready().stderr).toContain("needs two reviews");
  expect(readFileSync(join(dir, "calls"), "utf8")).toContain(`repos/${repo}/pulls/42/files`);
});

it("reads no REST file list when two reviews already approve", () => {
  answer({ comments: [review("one"), review("two")] });
  expect(ready().status).toBe(0);
  expect(existsSync(join(dir, "calls"))).toBe(false);
});

it("keeps the rows of a repo spelled in another case", () => {
  answer({ files: [{ path: "src/memory/backup.ts" }] });
  expect(run(["ready", "FyodorIV/AgentBrew", "42"]).stderr).toContain("needs two reviews");
});

it("asks a written task of a train title on a branch outside train/", () => {
  answer({ title: "chore: merge train 2026-12-22-a", closingIssuesReferences: [] });
  expect(ready().stderr).toContain("closes no issue");
});

it.each([
  ["a fork", { isCrossRepository: true }],
  ["another author", { isCrossRepository: false, author: { login: "stranger", is_bot: false } }],
])("asks a written task of a train title and branch from %s", (_name, over) => {
  answer({ title: "chore: merge train x", headRefName: "train/x", closingIssuesReferences: [], ...over });
  expect(ready().stderr).toContain("closes no issue");
});

it("refuses when the REST file list cannot be read", () => {
  writeFileSync(join(dir, "apifail"), "");
  const result = ready();
  expect(result).toMatchObject({ status: 1, stdout: "" });
  expect(result.stderr).toContain("API rate limit exceeded");
});

it("adds no path for an empty previous_filename", () => {
  writeFileSync(join(dir, "apifiles"), JSON.stringify(["src/status.ts", null]));
  expect(ready().status).toBe(0);
});

it("needs two reviews of a bot PR that changes a risky path", () => {
  answer({ author: { is_bot: true }, closingIssuesReferences: [], comments: [], ...risky });
  expect(ready().stderr).toContain("needs two reviews");
});

it("needs two reviews for a workflow", () => {
  answer({ files: [{ path: ".github/workflows/ci.yml" }] });
  expect(ready().stderr).toContain("needs two reviews");
});

// One run of a check, as `gh` lists it in statusCheckRollup.
const ran = (conclusion: string, minute: number | null, workflowName = "CI", name = "tests") => ({
  workflowName,
  name,
  conclusion,
  startedAt: minute === null ? "0001-01-01T00:00:00Z" : `2026-12-22T19:0${minute}:00Z`,
});

const greenGate = ran("SUCCESS", 2, "CI", "local-gate");
const cancelledDraft = ran("CANCELLED", 1, "CI", "draft quick");

it("#3143 accepts a cancelled draft check before a green gate in the same workflow", () => {
  answer({ statusCheckRollup: [greenGate, cancelledDraft] });
  expect(ready().status).toBe(0);
});

it.each([
  [
    "no green gate in its workflow",
    [cancelledDraft, ran("SUCCESS", 2, "CI", "lint"), ran("SUCCESS", 2, "Release", "local-gate")],
  ],
  ["a cancellation after the gate started", [greenGate, ran("CANCELLED", 3, "CI", "draft quick")]],
  ["a failure before the gate started", [ran("FAILURE", 1, "CI", "draft quick"), greenGate]],
])("#3143 still blocks with %s", (_name, statusCheckRollup) => {
  answer({ statusCheckRollup });
  expect(ready().stderr).toContain("a check did not pass");
});

it.each([
  ["an old cancelled run", [ran("CANCELLED", 1), ran("SUCCESS", 2)]],
  ["an old failed run listed last", [ran("SUCCESS", 2), ran("FAILURE", 1)]],
  ["a success after a failed run", [ran("FAILURE", 1), ran("SUCCESS", 2)]],
  ["a skip after a cancelled run", [ran("CANCELLED", 1), ran("SKIPPED", 2), ran("SUCCESS", 1, "CI", "lint")]],
  ["a skip after a success", [ran("SUCCESS", 1), ran("SKIPPED", 2)]],
])("is ready with %s", (_name, statusCheckRollup) => {
  answer({ statusCheckRollup });
  expect(ready().stderr).toBe("");
  expect(ready().status).toBe(0);
});

it.each([
  ["cancelled", [ran("SUCCESS", 1), ran("CANCELLED", 2)]],
  ["skipped after a failed one", [ran("FAILURE", 1), ran("SKIPPED", 2), ran("SUCCESS", 1, "CI", "lint")]],
  ["neutral after a failed one", [ran("FAILURE", 1), ran("NEUTRAL", 2), ran("SUCCESS", 1, "CI", "lint")]],
  ["failed", [ran("SUCCESS", 1), ran("FAILURE", 2)]],
  ["still running", [ran("SUCCESS", 1), { ...ran("", 2), status: "IN_PROGRESS" }]],
  ["queued with no start time", [ran("SUCCESS", 1), { ...ran("", null), status: "QUEUED" }]],
  ["failed with no start time", [ran("FAILURE", null), ran("SUCCESS", 2)]],
  ["started at the same time as a failed one", [ran("FAILURE", 2), ran("SUCCESS", 2)]],
  ["of another workflow with the same name", [ran("FAILURE", 1, "Release"), ran("SUCCESS", 2)]],
  ["of another check in the workflow", [ran("FAILURE", 1, "CI", "lint"), ran("SUCCESS", 2)]],
  ["of a check with no workflow name", [ran("FAILURE", 1, ""), ran("SUCCESS", 2, "")]],
])("is not ready when the run that counts is %s", (_name, statusCheckRollup) => {
  answer({ statusCheckRollup });
  expect(ready().stderr).toContain("a check did not pass");
});

it("asks a success when a skip sets a cancelled run aside", () => {
  answer({ statusCheckRollup: [ran("CANCELLED", 1), ran("SKIPPED", 2)] });
  expect(ready().stderr).toContain("no check succeeded");
});

it("reads the newest run in `check` as in `ready`", () => {
  answer({ statusCheckRollup: [ran("CANCELLED", 1), ran("SUCCESS", 2)] });
  answer({ statusCheckRollup: [ran("SUCCESS", 1), ran("CANCELLED", 2)] }, "second");
  const list = JSON.stringify(["pr", "second"].map((file) => JSON.parse(readFileSync(join(dir, file), "utf8"))));
  expect(JSON.parse(run(["check", repo], list).stdout)).toMatchObject([
    { checks: null },
    { checks: "a check did not pass" },
  ]);
});

function trainFixture(member = {}, train = {}) {
  const tip = "c".repeat(40);
  pages([head, tip]);
  answer({ mergedAt: since, statusCheckRollup: [ran("CANCELLED", 1, "CI", "other")], ...member });
  answer(
    {
      number: 43,
      mergedAt: since,
      mergedBy: { login: "fyodoriv" },
      headRefOid: tip,
      baseRefOid: base,
      headRefName: "train/example",
      isCrossRepository: false,
      comments: [review("train", { head: tip })],
      statusCheckRollup: [ran("SUCCESS", 2)],
      ...train,
    },
    "pr-43",
  );
  trainComparison([`${head}\t${base}\t1\tfix: member`, `${tip}\t${head}\t1\tfix: train`]);
}

function trainComparison(rows: string[], file = "train-commits", mergeBase = base, total = rows.length) {
  writeFileSync(join(dir, file), [`range\t${mergeBase}\t${total}`, ...rows].join("\n"));
}

function gaugeRows(files = ["pr", "pr-43"]) {
  const list = files.map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")));
  return JSON.parse(run(["check", repo], JSON.stringify(list)).stdout);
}

it("counts a green train for a cancelled member in S05 and its gauges, never in ready", () => {
  trainFixture();
  expect(JSON.parse(merged().stdout)[0]).toMatchObject({ checks: null, task: null, review: null });
  expect(readFileSync(join(dir, "fields"), "utf8")).toContain("mergedBy");
  expect(gaugeRows()[0].checks).toBeNull();
  expect(ready().stderr).toContain("a check did not pass");
});

it.each([
  ["red", { statusCheckRollup: [ran("FAILURE", 2)] }],
  ["only skipped", { statusCheckRollup: [ran("SKIPPED", 2)] }],
  ["another account", { author: { login: "stranger" } }],
  ["a fork", { isCrossRepository: true }],
  ["a plain branch", { headRefName: "fix/other" }],
])("does not credit a cancelled member for a train with %s", (_label, train) => {
  trainFixture({}, train);
  expect(JSON.parse(merged().stdout)[0].checks).toBeTruthy();
});

it("ignores text claiming membership when the train did not introduce the merged head", () => {
  trainFixture({ body: "Merged by train/example in #43" });
  trainComparison([`${tip}\t${base}\t1\tfix: train`]);
  expect(JSON.parse(merged().stdout)[0].checks).toBeTruthy();
});

it("requires a merged train in the gauge input", () => {
  trainFixture({}, { mergedAt: null });
  expect(gaugeRows()[0].checks).toBeTruthy();
  trainFixture({}, { repo: "fyodoriv/other" });
  expect(gaugeRows()[0].checks).toBeTruthy();
});

it("keeps an uncovered failure until a newer member run or the same train check succeeds", () => {
  const failure = ran("FAILURE", 2, "CI", "lint");
  trainFixture({ statusCheckRollup: [ran("SUCCESS", 1, "CI", "lint"), failure] });
  expect(JSON.parse(merged().stdout)[0].checks).toBeTruthy();
  trainFixture(
    { statusCheckRollup: [failure] },
    { statusCheckRollup: [ran("SUCCESS", 2), ran("SKIPPED", 3, "CI", "lint")] },
  );
  expect(JSON.parse(merged().stdout)[0].checks).toBeTruthy();
  trainFixture({ statusCheckRollup: [failure] }, { statusCheckRollup: [ran("SUCCESS", 3, "CI", "lint")] });
  expect(JSON.parse(merged().stdout)[0].checks).toBeNull();
  trainFixture({ statusCheckRollup: [failure, ran("SUCCESS", 3, "CI", "lint"), ran("CANCELLED", 1)] });
  expect(JSON.parse(merged().stdout)[0].checks).toBeNull();
});

it.each([null, { login: "stranger" }])("requires the owner to merge the train in both reports (%j)", (mergedBy) => {
  trainFixture({}, { mergedBy });
  expect(JSON.parse(merged().stdout)[0].checks).toBeTruthy();
  expect(gaugeRows()[0].checks).toBeTruthy();
});

it.each([
  ["a failed rerun after the merge", ran("FAILURE", 4), ran("SUCCESS", 2)],
  ["a tie", ran("FAILURE", 2), ran("SUCCESS", 2)],
  ["an unknown member start", ran("FAILURE", null), ran("SUCCESS", 2)],
  ["an unknown train start", ran("FAILURE", 1), ran("SUCCESS", null)],
  ["another workflow", ran("FAILURE", 1), ran("SUCCESS", 2, "Release")],
  ["missing workflow names", ran("FAILURE", 1, ""), ran("SUCCESS", 2, "")],
] as const)("keeps the member failure with %s", (_label, failure, success) => {
  trainFixture(
    { mergedAt: "2026-12-22T19:03:00Z", statusCheckRollup: [ran("SUCCESS", 0), failure] },
    { mergedAt: "2026-12-22T19:03:00Z", statusCheckRollup: [success] },
  );
  expect(gaugeRows()[0].checks).toBe("a check did not pass");
});

it("uses the newest green run per workflow and check in either train order", () => {
  const lint = (minute: number) => ran("SUCCESS", minute, "CI", "lint");
  trainFixture(
    { statusCheckRollup: [ran("FAILURE", 2), ran("FAILURE", 2, "CI", "lint")] },
    { statusCheckRollup: [ran("SUCCESS", 3), lint(1)] },
  );
  const other = "d".repeat(40);
  const train = JSON.parse(readFileSync(join(dir, "pr-43"), "utf8"));
  trainComparison([`${head}\t${base}\t1\tfix: member`, `${other}\t${head}\t1\tfix: train`], "other-commits");
  for (const order of [
    ["pr", "pr-43", "pr-44"],
    ["pr", "pr-44", "pr-43"],
  ]) {
    const second = { ...train, number: 44, headRefOid: other, headRefName: "train/other" };
    answer({ ...second, statusCheckRollup: [ran("SUCCESS", 1), lint(3)] }, "pr-44");
    expect(gaugeRows(order)[0].checks).toBeNull();
    answer({ ...second, statusCheckRollup: [ran("SUCCESS", 1), lint(2)] }, "pr-44");
    expect(gaugeRows(order)[0].checks).toBe("a check did not pass");
  }
});

const tip = "c".repeat(40);
const take = "Take pull request #44 as one commit into train example";
function oneCommit(over = {}, subject = take, train = {}) {
  trainFixture({}, train);
  answer({ number: 44, state: "CLOSED", mergedAt: null, ...over }, "pr-44");
  writeFileSync(join(dir, "closed"), JSON.stringify([{ number: 44, headRefOid: head }]));
  trainComparison([`${tip}\t${base}\t1\t${subject}`]);
}

it("keeps a member's own passing checks when its train fails", () => {
  trainFixture({ statusCheckRollup: [ran("SUCCESS", 1)] }, { statusCheckRollup: [ran("FAILURE", 2)] });
  for (const rows of [JSON.parse(merged().stdout), gaugeRows()]) {
    expect(rows[0].checks).toBeNull();
    expect(rows[1].checks).toBe("a check did not pass");
  }
});

it("counts a closed one-commit member exactly once with its own green checks and last-head approval", () => {
  oneCommit();
  const expected = { number: 44, checks: null, review: null, task: null };
  expect(JSON.parse(merged().stdout)).toMatchObject([{ number: 42 }, { number: 43 }, expected]);
  expect(gaugeRows()).toMatchObject([{ number: 42 }, { number: 43 }, expected]);
});

it.each([
  take,
  `Example: ${take}`,
])("reports a missing train approval after 1,000 unrelated closures (%s)", (subject) => {
  oneCommit({}, subject, { comments: [] });
  writeFileSync(
    join(dir, "closed"),
    JSON.stringify(Array.from({ length: 1_000 }, (_, index) => ({ number: index + 100, headRefOid: head }))),
  );
  const result = merged();
  expect(result.status, result.stderr).toBe(0);
  const rows = JSON.parse(result.stdout);
  expect(rows.map(({ number }: { number: number }) => number)).toEqual(subject === take ? [42, 43, 44] : [42, 43]);
  expect(rows[1]).toMatchObject({ checks: null, task: null, review: expect.any(String) });
  if (subject === take) expect(rows[2]).toEqual({ number: 44, bot: false, checks: null, task: null, review: null });
  expect(existsSync(join(dir, "closures"))).toBe(false);
  expect(new Set(readFileSync(join(dir, "views"), "utf8").trim().split("\n"))).toEqual(
    new Set(subject === take ? ["42", "43", "44"] : ["42", "43"]),
  );
});

it.each([
  ["no approval", { comments: [] }],
  ["stale approval", { comments: [review("old", { head: base })] }],
  ["a failed check", { statusCheckRollup: [ran("FAILURE", 1)] }],
  ["cancelled checks", { statusCheckRollup: [ran("CANCELLED", 1)] }],
  ["no checks", { statusCheckRollup: [] }],
])("reports a closed one-commit member with %s as not counted", (_label, over) => {
  oneCommit(over);
  for (const rows of [JSON.parse(merged().stdout), gaugeRows()]) {
    expect(rows[2]).toMatchObject({ number: 44, notCounted: true, checks: null, review: null, task: null });
  }
});

it("counts a risky one-commit member only after two distinct approvals", () => {
  for (const comments of [[review("one")], [review("one"), review("one")]]) {
    oneCommit({ ...risky, comments });
    expect(JSON.parse(merged().stdout)[2].notCounted).toBe(true);
    expect(gaugeRows()[2].notCounted).toBe(true);
  }
  oneCommit({ ...risky, comments: [review("one"), review("two")] });
  for (const rows of [JSON.parse(merged().stdout), gaugeRows()]) {
    expect(rows[2].notCounted).toBeUndefined();
    expect(rows[2].review).toBeNull();
  }
});

it("does not count an unmarked closure or a marker embedded in prose", () => {
  oneCommit({}, `Example: ${take}`);
  expect(JSON.parse(merged().stdout)).toHaveLength(2);
  expect(gaugeRows()).toHaveLength(2);
  expect(readFileSync(join(dir, "views"), "utf8").trim().split("\n")).not.toContain("44");
  expect(existsSync(join(dir, "closures"))).toBe(false);
});

it.each([
  { state: "OPEN", mergedAt: null },
  { state: "MERGED", mergedAt: since },
  { state: "CLOSED", mergedAt: null, author: { login: "automation", is_bot: true } },
])("keeps an ineligible train candidate visible as not counted (%j)", (over) => {
  oneCommit(over);
  const result = merged();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)[2]).toEqual({
    number: 44,
    notCounted: true,
    checks: null,
    review: null,
    task: null,
  });
  if (over.state !== "CLOSED") {
    expect(readFileSync(join(dir, "fields"), "utf8")).not.toMatch(/pr view 44 .*statusCheckRollup/);
  }
});

it.each([
  { number: 45 },
  { headRefOid: "invalid" },
  { state: "UNKNOWN" },
  { mergedAt: "yesterday" },
])("fails the audit for unreadable train candidate metadata (%j)", (over) => {
  oneCommit();
  answer({ number: 44, state: "CLOSED", mergedAt: null, ...over }, "pr-44-meta");
  const result = merged();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("#44: unreadable train candidate metadata");
  expect(result.stdout).toBe("");
  expect(readFileSync(join(dir, "fields"), "utf8")).not.toMatch(/pr view 44 .*statusCheckRollup/);
});

it.each([
  { headRefOid: base },
  { state: "OPEN" },
  { number: 45 },
])("fails the audit when the train candidate changes between reads (%j)", (over) => {
  oneCommit(over);
  answer({ number: 44, state: "CLOSED", mergedAt: null }, "pr-44-meta");
  const result = merged();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("#44: train candidate changed during the read");
  expect(result.stdout).toBe("");
});

it("fails the audit when a train candidate lookup fails", () => {
  oneCommit();
  writeFileSync(join(dir, "fail-pr-44"), "");
  const result = merged();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("API rate limit exceeded");
  expect(result.stdout).toBe("");
});

it("fails the audit on a cyclic first-parent train history", () => {
  oneCommit();
  const loop = "e".repeat(40);
  trainComparison([`${tip}\t${loop}\t1\t${take}`, `${loop}\t${tip}\t1\tfix: cycle`]);
  const result = merged();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("#43: train history contains a first-parent cycle");
  expect(result.stdout).toBe("");
});

it.each(["tip", "parent", "page"])("fails the audit when a train comparison is missing a %s", (missing) => {
  oneCommit();
  const absent = "e".repeat(40);
  const row = `${missing === "tip" ? absent : tip}\t${missing === "parent" ? absent : base}\t1\t${take}`;
  trainComparison([row], "train-commits", base, missing === "page" ? 2 : 1);
  writeFileSync(join(dir, "train-boundary"), JSON.stringify({ status: "diverged", merge_base_commit: { sha: base } }));
  const result = merged();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("#43: incomplete train comparison");
  expect(result.stdout).toBe("");
  expect(readFileSync(join(dir, "fields"), "utf8")).not.toContain("pr view 44");
});

it("accepts a first-parent fork older than the train merge base when it is on the base", () => {
  oneCommit();
  const fork = "e".repeat(40);
  const topic = "f".repeat(40);
  trainComparison([
    `${topic}\t${fork}\t1\t${take}`,
    `${tip}\t${topic}\t2\tmerge: bring in the base\t${since}\t${base}`,
  ]);
  writeFileSync(join(dir, "train-boundary"), JSON.stringify({ status: "ahead", merge_base_commit: { sha: fork } }));
  const result = merged();
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).map(({ number }: { number: number }) => number)).toEqual([42, 43, 44]);
});

it(
  "shares a deadline across search and evidence reads without imposing it on ready",
  () => {
    pages([head]);
    writeFileSync(join(dir, "slow-audit"), "");
    const preload = join(dir, "deadline.mjs");
    writeFileSync(
      preload,
      `const timeout = AbortSignal.timeout;
AbortSignal.timeout = (ms) => {
  if (ms !== 300_000) return timeout(ms);
  if (process.env.TEST_INTERACTIVE) throw new Error("interactive command used the audit deadline");
  return timeout(2_000);
};`,
    );
    const env = { NODE_OPTIONS: `--import=${preload}` };
    const result = run(["check-merged", repo, since], undefined, script, env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("check-merged exceeded its five-minute limit");
    expect(result.stdout).toBe("");
    expect(readFileSync(join(dir, "fields"), "utf8")).toContain("pr view 42");
    expect(existsSync(join(dir, "views"))).toBe(false);
    expect(run(["ready", repo, "42"], undefined, script, { ...env, TEST_INTERACTIVE: "1" }).status).toBe(0);
  },
  AUDIT_DEADLINE_TEST_TIMEOUT_MS,
);

it(
  "ends a blocked cache read within the audit deadline without publishing a report",
  () => {
    pages([head]);
    const preload = join(dir, "cache-deadline.mjs");
    writeFileSync(
      preload,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const timeout = AbortSignal.timeout;
AbortSignal.timeout = (ms) => timeout(ms === 300_000 ? 2_000 : ms);
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  if (typeof path === "string" && path.endsWith("/42.json")) {
    fs.writeFileSync(${JSON.stringify(join(dir, "cache-started"))}, "");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8_000);
  }
  return read(path, ...args);
};
syncBuiltinESMExports();`,
    );
    const start = performance.now();
    const result = run(["check-merged", repo, since], undefined, script, { NODE_OPTIONS: `--import=${preload}` });
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(existsSync(join(dir, "cache-started"))).toBe(true);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("check-merged exceeded its five-minute limit");
    expect(result.stdout).toBe("");
  },
  AUDIT_DEADLINE_TEST_TIMEOUT_MS,
);

function repairedMember(over = {}, train = {}, path = "hooks/checks/x.sh", minute = 2) {
  const merge = "d".repeat(40);
  const approval = { ...review("one"), createdAt: "2026-12-22T19:01:00Z" };
  const final = { ...review("train", { head: tip }), createdAt: "2026-12-22T19:03:00Z" };
  trainFixture(
    { ...risky, comments: [approval], ...over },
    { ...risky, comments: [final, { ...final, body: review("other", { head: tip }).body }], ...train },
  );
  trainComparison([
    `${head}\t${base}\t1\tfix: member`,
    `${merge}\t${base}\t2\tMerge pull request #42\t2026-12-22T19:01:30Z\t${head}`,
    `${tip}\t${merge}\t1\tfix: correct the input\t2026-12-22T19:0${minute}:00Z`,
  ]);
  writeFileSync(join(dir, "repair-files"), JSON.stringify([path, null]));
}

function earlierRepair() {
  const fix = "f".repeat(40);
  const later = "e".repeat(40);
  const merge = "d".repeat(40);
  trainComparison([
    `${head}\t${base}\t1\tfix: member`,
    `${merge}\t${base}\t2\tMerge pull request #42\t2026-12-22T19:01:30Z\t${head}`,
    `${fix}\t${merge}\t1\tfix: repair\t2026-12-22T19:02:00Z`,
    `${later}\t${fix}\t1\tdocs: note\t2026-12-22T19:02:10Z`,
    `${tip}\t${later}\t1\tdocs: update\t2026-12-22T19:02:20Z`,
  ]);
  writeFileSync(join(dir, "earlier-files"), JSON.stringify(["hooks/checks/x.sh", null]));
}

it("does not credit a repair already inside a trusted train review base", () => {
  const after = "e".repeat(40);
  const scoped = { ...review("one", { head: tip, base: after }), createdAt: "2026-12-22T19:03:00Z" };
  writeFileSync(join(dir, "default-compare"), JSON.stringify({ status: "ahead", merge_base_commit: { sha: after } }));
  writeFileSync(
    join(dir, "compare"),
    JSON.stringify({ status: "ahead", merge_base_commit: { sha: after }, files: [{ filename: "docs.md" }] }),
  );
  for (const comments of [[scoped], [scoped, { ...scoped, body: review("two", { head: tip }).body }]]) {
    repairedMember({}, { comments }, "docs.md");
    earlierRepair();
    const [member, train] = gaugeRows();
    expect(train.review).toBeNull();
    expect(member.review).toContain("needs two reviews");
  }
});

it("reads a member file list once across risk and multiple repair candidates in the gauges", () => {
  repairedMember({}, {}, "docs.md");
  earlierRepair();
  expect(gaugeRows()[0].review).toBeNull();
  expect(
    readFileSync(join(dir, "calls"), "utf8")
      .split("\n")
      .filter((s) => s.includes("/pulls/42/files")),
  ).toHaveLength(1);
});

it("credits a later repair in an approved train while keeping the member task and ready strict", () => {
  repairedMember({ closingIssuesReferences: [] });
  const expected = { review: null, task: expect.stringContaining("closes no issue") };
  expect(JSON.parse(merged().stdout)[0]).toMatchObject(expected);
  expect(gaugeRows()[0]).toMatchObject(expected);
  expect(ready().stderr).toContain("needs two reviews");
});

it("does not borrow an approval for an unrelated or earlier change, or without both approvals", () => {
  repairedMember({}, {}, "src/other.ts");
  expect(gaugeRows()[0].review).toBeTruthy();
  repairedMember({}, {}, undefined, 0);
  expect(gaugeRows()[0].review).toBeTruthy();
  repairedMember({ comments: [] });
  expect(gaugeRows()[0].review).toBeTruthy();
  repairedMember({}, { comments: [] });
  expect(gaugeRows()[0].review).toBeTruthy();
});

it("credits a nested train only for newer matching checks on a green outer train", () => {
  const inner = {
    headRefName: "train/inner",
    isCrossRepository: false,
    mergedBy: { login: "fyodoriv" },
    baseRefOid: base,
    ...risky,
  };
  trainFixture({ ...inner, statusCheckRollup: [ran("FAILURE", 1)] });
  trainComparison([`${head}\t${base}\t1\tfix: inner train`], "inner-commits");
  const expected = { checks: null, review: expect.stringContaining("needs two reviews") };
  expect(JSON.parse(merged().stdout)[0]).toMatchObject(expected);
  expect(gaugeRows()[0]).toMatchObject(expected);
  expect(ready().stderr).toContain("a check did not pass");
  trainFixture({ ...inner, statusCheckRollup: [ran("FAILURE", 3)] });
  expect(gaugeRows()[0].checks).toBe("a check did not pass");
  trainFixture({ ...inner, statusCheckRollup: [ran("SUCCESS", 1)] }, { statusCheckRollup: [ran("FAILURE", 2)] });
  expect(gaugeRows()[0].checks).toBeNull();
});

it("still requires the member's own task and risky reviews", () => {
  trainFixture({ ...risky, closingIssuesReferences: [] });
  expect(JSON.parse(merged().stdout)[0]).toMatchObject({
    checks: null,
    task: expect.stringContaining("closes no issue"),
    review: expect.stringContaining("needs two reviews"),
  });
});

function record(findings = "No findings.", reviewer = ["--reviewer", "claude-opus-5-6"], extra: string[] = []) {
  writeFileSync(join(dir, "findings"), findings);
  const args = ["record", repo, "42", "--head", head, "--verdict", "approve"];
  return run([...args, ...reviewer, "--findings", join(dir, "findings"), ...extra]);
}

it("records a comment that `ready` then accepts", () => {
  answer({ ...risky, comments: [] });
  expect(record().status).toBe(0);
  const body = readFileSync(join(dir, "comment"), "utf8");
  expect(body).toContain(`PR-REVIEW v1\nHead: ${head}\nReviewer: claude-opus-5-6, fresh context\nReview id: `);
  expect(body).toContain("Verdict: approve\nRisk: risky\n\nNo findings.");
  expect(body).toContain("Written by an agent, not Fyodor");
  answer({ ...risky, comments: [{ author: { login: "fyodoriv" }, body }, review("second")] });
  expect(ready().status).toBe(0);
});

it.each([
  "untrusted",
  "default branch",
  "owned train",
  "fork train",
  "another author's train",
])("records Base and scopes risk only when the base is trusted (%s)", (origin) => {
  answer(risky);
  writeFileSync(
    join(dir, "compare"),
    JSON.stringify({
      status: "ahead",
      merge_base_commit: { sha: base },
      files: [{ filename: "src/status.ts" }],
    }),
  );
  if (origin === "default branch") {
    writeFileSync(join(dir, "default-compare"), JSON.stringify({ status: "ahead", merge_base_commit: { sha: base } }));
  }
  if (origin.includes("train")) {
    writeFileSync(
      join(dir, "trains"),
      JSON.stringify([
        [
          {
            user: { login: origin === "another author's train" ? "stranger" : "fyodoriv" },
            head: { ref: "train/x", repo: { full_name: origin === "fork train" ? "stranger/agentbrew" : repo } },
          },
        ],
      ]),
    );
  }
  const trusted = origin === "default branch" || origin === "owned train";
  expect(record("No findings.", undefined, ["--base", base]).status).toBe(0);
  const body = readFileSync(join(dir, "comment"), "utf8");
  expect(body).toContain(`Head: ${head}\nBase: ${base}\n`);
  expect(body).toContain(trusted ? "Risk: normal" : "Risk: risky");
  answer({ ...risky, comments: [{ author: { login: "fyodoriv" }, body }] });
  expect(ready().status).toBe(trusted ? 0 : 1);
  if (!trusted) expect(ready().stderr).toContain("needs two reviews");
});

it("rejects --base when it is not a full SHA or equals the reviewed head", () => {
  for (const value of ["main", head]) {
    expect(record("No findings.", undefined, ["--base", value]).status).toBe(1);
  }
  expect(existsSync(join(dir, "comment"))).toBe(false);
});

it.each([
  { status: "diverged", merge_base_commit: { sha: head }, files: [{ filename: "src/status.ts" }] },
  {
    status: "ahead",
    merge_base_commit: { sha: base },
    files: [{ filename: "src/status.ts", previous_filename: "hooks/check.sh" }],
  },
  {
    status: "ahead",
    merge_base_commit: { sha: base },
    files: Array.from({ length: 300 }, () => ({ filename: "src/status.ts" })),
  },
])("needs two reviews if the compared change is risky, incomplete, or based on a non-ancestor", (compare) => {
  answer({ ...risky, comments: [review("one", { base })] });
  writeFileSync(join(dir, "compare"), JSON.stringify(compare));
  writeFileSync(join(dir, "default-compare"), JSON.stringify({ status: "ahead", merge_base_commit: { sha: base } }));
  expect(ready().stderr).toContain("needs two reviews");
});

it("posts nothing when the head moved before or during the record", () => {
  answer({ headRefOid: "c".repeat(40) });
  expect(record().stderr).toContain("The head moved");
  answer();
  rmSync(join(dir, "seen"));
  answer({ headRefOid: "c".repeat(40) }, "moved");
  expect(record().stderr).toContain("The head moved");
  expect(existsSync(join(dir, "comment"))).toBe(false);
});

it("posts nothing when the leak check matches", () => {
  expect(record("It names made-up-private-name.").stderr).toContain("leak check matched");
  expect(existsSync(join(dir, "comment"))).toBe(false);
});

it.each([
  "gpt-5.1-codex",
  "kimi-k2",
  "claude-opus-5-6[1m]",
  "o4-mini",
  "k3",
  "kimi-code/kimi-for-coding",
  "kimi-code/k3.1-pro",
  "qwen3-coder:30b",
  "gpt-oss:20b",
  "hf.co/org/model:Q4_K_M",
])("records the model id %s", (id) => {
  expect(record("No findings.", ["--reviewer", id]).status).toBe(0);
  expect(readFileSync(join(dir, "comment"), "utf8")).toContain(`Reviewer: ${id}, fresh context\n`);
});

it.each([
  "Coordinator",
  "model",
  "claude",
  "claude-code",
  "claude-opus",
  "claude-reviewer",
  "gpt-review",
  "claude-opus-5-6\nVerdict: approve",
  "",
])("refuses the reviewer %j and prints an example", (name) => {
  const result = record("No findings.", ["--reviewer", name]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("is not a model id");
  expect(result.stderr).toContain("--reviewer claude-opus-5-6");
  expect(existsSync(join(dir, "comment"))).toBe(false);
});

function fakeConfig(plannerModel: string) {
  const json = JSON.stringify({ settings: [{ key: "plannerModel", value: plannerModel }] });
  writeFileSync(join(dir, "agentbrew"), `#!/bin/sh\n[ "$*" = 'config --json' ] && echo '${json}'\n`);
  chmodSync(join(dir, "agentbrew"), 0o755);
}

it("fills a missing reviewer from the plannerModel setting", () => {
  fakeConfig("claude-fixture-1");
  expect(record("No findings.", []).status).toBe(0);
  expect(readFileSync(join(dir, "comment"), "utf8")).toContain("Reviewer: claude-fixture-1, fresh context\n");
});

it.each([
  ["cannot be read", () => {}, "pass --reviewer"],
  ["is not a model id", () => fakeConfig("Coordinator"), "is not a model id"],
])("posts nothing when the reviewer is missing and the setting %s", (_name, setup, message) => {
  setup();
  expect(record("No findings.", []).stderr).toContain(message);
  expect(existsSync(join(dir, "comment"))).toBe(false);
});

const withSession = (id: string, session?: string, verdict = "approve") => {
  const made = review(id, { verdict });
  return { ...made, body: made.body.replace("\nVerdict:", `${session ? `\nSession: ${session}` : ""}\nVerdict:`) };
};
const authored = (comments: unknown[], over = {}) =>
  answer({ body: "## Summary\n\nAuthor session: aaaaaaaaaaaa\n", comments, ...over });

it("refuses an approval from the author's own session, or one that names no session", () => {
  for (const session of ["aaaaaaaaaaaa", undefined]) {
    authored([withSession("one", session)]);
    const result = ready();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ignored 1 approval from the author's own session or with no session");
  }
  authored([withSession("one", "bbbbbbbbbbbb")]);
  expect(ready()).toMatchObject({ status: 0, stdout: `${head}\n` });
});

it("counts an approval with no session when the PR body has no author line", () => {
  for (const body of ["", "## Summary\n\nThe `Author session:` line names a chat."]) {
    answer({ body, comments: [withSession("one")] });
    expect(ready()).toMatchObject({ status: 0, stdout: `${head}\n` });
  }
});

it.each([
  "- Author session: aaaaaaaaaaaa",
  "  Author session: aaaaaaaaaaaa",
  "**Author session:** aaaaaaaaaaaa",
  "author session: aaaaaaaaaaaa",
  "Author session: AAAAAAAAAAAA",
  "Author session: aaaaaaaaaaaa (worker)",
  "Author session:",
  "Author session: aaaaaaaaaaaa\nAuthor session: cccccccccccc",
])("counts no approval when the author line is unreadable: %j", (body) => {
  answer({ body, comments: [withSession("one", "bbbbbbbbbbbb")] });
  const result = ready();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('needs one line "Author session: ID"');
});

it("does not report an ignored approval that had no fresh context", () => {
  const stale = withSession("one", "aaaaaaaaaaaa");
  authored([{ ...stale, body: stale.body.replace(", fresh context", "") }]);
  const result = ready();
  expect(result.stderr).toContain("no review of the merged head");
  expect(result.stderr).not.toContain("ignored");
});

it("counts no own approval toward the two reviews of a risky PR", () => {
  authored([withSession("one", "aaaaaaaaaaaa"), withSession("two", "bbbbbbbbbbbb")], risky);
  expect(ready().stderr).toContain("needs two reviews");
});

it("keeps a changes verdict when the author approves under the same review id", () => {
  authored([
    withSession("one", "bbbbbbbbbbbb", "changes"),
    withSession("one", "aaaaaaaaaaaa"),
    withSession("two", "cccccccccccc"),
  ]);
  expect(ready().stderr).toContain("does not approve");
});

it("refuses a review of the commit before the last push, also from another session", () => {
  authored([withSession("one", "bbbbbbbbbbbb")], { headRefOid: "c".repeat(40) });
  expect(ready().stderr).toContain("no review of the merged head");
});

it("prints one session id per agent session, and records it", () => {
  const as = (args: string[], ids: Record<string, string>) => run(args, undefined, script, ids);
  const author = as(["session"], { CLAUDE_CODE_SESSION_ID: "s1" });
  expect(author.stdout).toMatch(/^[0-9a-f]{12}\n$/);
  expect(as(["session"], { CLAUDE_CODE_SESSION_ID: "s2" }).stdout).not.toBe(author.stdout);
  // A Codex reviewer that a Claude worker started inherits the worker's id.
  expect(as(["session"], { CLAUDE_CODE_SESSION_ID: "s1", CODEX_THREAD_ID: "t1" }).stdout).not.toBe(author.stdout);
  expect(as(["session"], {}).status).toBe(1);
  writeFileSync(join(dir, "findings"), "No findings.");
  const args = ["record", repo, "42", "--head", head, "--verdict", "approve", "--reviewer", "claude-opus-5-6"];
  expect(as([...args, "--findings", join(dir, "findings")], { CLAUDE_CODE_SESSION_ID: "s1" }).status).toBe(0);
  const body = readFileSync(join(dir, "comment"), "utf8");
  expect(body).toContain(`\nSession: ${author.stdout.trim()}\nVerdict: approve\n`);
  answer({ body: `Author session: ${author.stdout}`, comments: [{ author: { login: "fyodoriv" }, body }] });
  expect(ready().stderr).toContain("ignored 1 approval");
});

it("#3123 refuses a malformed author session before saving an approval", () => {
  answer({ body: "Author session: abc123" });
  expect(record().stderr).toContain("Author session");
  expect(existsSync(join(dir, "comment"))).toBe(false);
});

it("#3123 ignores a truncated reviewer session on a saved approval", () => {
  authored([withSession("one", "abc123")]);
  expect(ready().stderr).toContain("ignored 1 approval");
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(import.meta.dirname, "../task-labels.mjs");
const repo = "fyodoriv/agentbrew";
const githubRepo = `github.com/${repo}`;
const issueUrl = `https://${githubRepo}/issues/7`;
const head = "a".repeat(40);
const prArgs = ["owner-ask", repo, "42", "--head", head];
const explicit = "--explicit-session-request";
const triageArgs = ["triaged", repo, "42", "--head", head, "--checked-issue", "7"];
const prEdit = ["pr", "edit", "42", "-R", githubRepo, "--add-label", "owner-ask"];
const issueEdit = ["issue", "edit", "7", "-R", githubRepo, "--add-label", "triaged"];

function run(t, args, { pr = {}, issue = {}, unavailable = false, editFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "task-labels-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(log, "");
  writeFileSync(
    join(dir, "gh"),
    `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args[0] === "pr" && args[1] === "view") {
  console.log(process.env.FIXTURE_PR);
} else if (args[0] === "api" && args[1] === "--hostname" && args[2] === "github.com"
           && args[3] === "repos/${repo}/issues/7" && !process.env.FIXTURE_UNAVAILABLE) {
  console.log(process.env.FIXTURE_ISSUE);
} else if (args[1] !== "edit" || process.env.FIXTURE_EDIT_FAILS) {
  process.exitCode = 1;
}
`,
    { mode: 0o700 },
  );
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 5000,
    env: {
      HOME: dir,
      PATH: dir,
      FIXTURE_PR: JSON.stringify({
        url: `https://${githubRepo}/pull/42`,
        state: "OPEN",
        createdAt: "2027-01-02T12:00:00Z",
        headRefOid: head,
        author: { login: "fyodoriv" },
        assignees: [{ login: "fyodoriv" }],
        body: "Part of #7",
        closingIssuesReferences: [],
        labels: [],
        ...pr,
      }),
      FIXTURE_ISSUE: JSON.stringify({ number: 7, html_url: issueUrl, state: "open", ...issue }),
      FIXTURE_UNAVAILABLE: unavailable ? "1" : "",
      FIXTURE_EDIT_FAILS: editFails ? "1" : "",
    },
  });
  assert.ifError(result.error);
  const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
  return { ...result, calls, edits: calls.filter((call) => call[1] === "edit") };
}

test("explicit current-session request labels only the PR and only with --apply", (t) => {
  const preview = run(t, [...prArgs, explicit]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Would add owner-ask/);
  assert.deepEqual(preview.edits, []);
  const applied = run(t, [...prArgs, explicit, "--apply"]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(applied.edits, [prEdit]);
});

test("self-found work gets no owner-ask even with owner metadata or a triaged label", (t) => {
  const result = run(t, [...prArgs, "--apply"], {
    pr: { labels: [{ name: "triaged" }], body: "Part of #7\nGoal: improve tooling" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--explicit-session-request/);
  assert.deepEqual(result.calls, []);
});

test("checked triage edits the linked issue and does not label its PR", (t) => {
  for (const pr of [
    {},
    { body: "## Summary\n\nChecked task.\n\n## Details\n\n- `triaged` goes on the issue.\n\nPart of #7\n\n```sh\nExample\n```" },
    { body: "Refs #7\n\n<pre>An example</pre>" },
    { body: "```md\nRefs #8\n```\n\nPart of #7", closingIssuesReferences: [{ url: issueUrl }] },
  ]) {
    const result = run(t, [...triageArgs, "--apply"], { pr });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.edits, [issueEdit]);
    assert.deepEqual(result.calls.map((call) => call[0]), ["pr", "api", "issue"]);
  }
});

test("triage refuses a link alone, a cross-repo reference, and unchecked evidence", (t) => {
  const unchecked = run(t, [...triageArgs.slice(0, -2), "--apply"]);
  assert.notEqual(unchecked.status, 0);
  assert.match(unchecked.stderr, /--checked-issue/);
  assert.deepEqual(unchecked.calls, []);
  for (const fixture of [
    { pr: { body: "Part of #70", closingIssuesReferences: [{ url: "https://github.com/example/other/issues/7" }] } },
    { issue: { state: "closed" } },
    { issue: { pull_request: {} } },
    { issue: { html_url: "https://github.com/example/other/issues/7" } },
    { unavailable: true },
  ]) {
    const result = run(t, [...triageArgs, "--apply"], fixture);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.edits, []);
  }
});

test("historical, closed, and stale-head PRs receive no label", (t) => {
  for (const pr of [
    { createdAt: "2026-12-31T23:59:59Z" },
    { createdAt: "unreadable" },
    { state: "MERGED" },
    { state: "CLOSED" },
    { headRefOid: "b".repeat(40) },
  ]) {
    for (const args of [[...prArgs, explicit, "--apply"], [...triageArgs, "--apply"]]) {
      const result = run(t, args, { pr });
      assert.notEqual(result.status, 0);
      assert.deepEqual(result.edits, []);
    }
  }
});

test("off-scope repos are refused before any GitHub call", (t) => {
  for (const name of ["example/agentbrew", "fyodoriv/homebrew-tap", "fyodoriv/tasks.md", "github.example.com/fyodoriv/agentbrew"]) {
    const result = run(t, ["owner-ask", name, "42", "--head", head, explicit, "--apply"]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /outside the four tooling repos/);
    assert.deepEqual(result.calls, []);
  }
});

test("all four active tooling repos route edits to their canonical GitHub repository", (t) => {
  for (const name of [repo, "fyodoriv/dotfiles", "fyodoriv/careerbrew", "tasksmd/tasks.md"]) {
    const target = `github.com/${name}`;
    const result = run(t, ["owner-ask", name, "42", "--head", head, explicit, "--apply"], {
      pr: { url: `https://${target}/pull/42` },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.edits, [["pr", "edit", "42", "-R", target, "--add-label", "owner-ask"]]);
  }
});

test("triage ignores references in examples, quotes and comments", (t) => {
  for (const body of [
    "```md\nRefs #7\n```",
    "  ~~~~markdown\n~~~\nPart of #7\n~~~~",
    "- ```md\n  Refs #7\n  ```",
    "    Part of #7",
    "\tRefs #7",
    "> Part of #7",
    "> Example\nPart of #7",
    "Text <!-- hidden\nPart of #7\n-->",
    "```md\nRefs #8\n```\n\nPart of #7",
    "- Part of #7",
    "Example text\nPart of #7",
    "Part of #7\n---",
  ]) {
    const result = run(t, [...triageArgs, "--apply"], { pr: { body } });
    assert.notEqual(result.status, 0, body);
    assert.deepEqual(result.edits, []);
  }
});

test("a failed label write exits nonzero and never prints success", (t) => {
  const result = run(t, [...prArgs, explicit, "--apply"], { editFails: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.edits, [prEdit]);
  assert.equal(result.stdout, "");
});

for (const [example, body] of [
  ["HTML code", "<pre><code>\n\nRefs #7\n\n</code></pre>"],
  ["a comment after a quote", "> Example\n<!-- hidden\n\nRefs #7\n\n-->"],
]) {
  test(`triage does not treat ${example} as a task link`, (t) => {
    const result = run(t, [...triageArgs, "--apply"], { pr: { body } });
    assert.deepEqual(result.edits, []);
    assert.notEqual(result.status, 0);
  });
}

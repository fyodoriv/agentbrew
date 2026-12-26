import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, type TestContext } from "vitest";

// The real checker invokes Git and the fixture gh repeatedly in one child.
const CHILD_WATCHDOG_MS = 15_000;
const checker = fileURLToPath(new URL("../../scripts/verify-pr-closure-is-lossless.mjs", import.meta.url));

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "agentbrew-pr-preservation-fixture-"));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(cwd);
  mkdirSync(bin);
  const env = {
    PATH: [bin, process.env.PATH].join(delimiter),
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "empty-config"),
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_EMAIL: "fixture@example.com",
    FIXTURE_ROOT: root,
  };
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
if (process.argv[2] !== "pr" || process.argv[3] !== "view" ||
    process.argv[5] !== "--repo" || process.argv[6] !== "example.com/user/repo") process.exit(64);
const record = JSON.parse(fs.readFileSync("pull-fixture.json", "utf8"));
const moved = join(process.env.FIXTURE_ROOT, "move-survivor");
const seen = join(process.env.FIXTURE_ROOT, "survivor-seen");
if (fs.existsSync(moved) && process.argv[4] === "2") {
  if (fs.existsSync(seen)) record["2"].headRefOid = record["1"].headRefOid;
  fs.writeFileSync(seen, "");
}
process.stdout.write(JSON.stringify(record[process.argv[4]]));
`,
    { mode: 0o700 },
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const write = (file: string, content: string | Buffer) => writeFileSync(join(cwd, file), content);
  function commit(file: string, content: string | Buffer, title: string) {
    write(file, content);
    git("add", "--", file);
    git("commit", "--quiet", "-m", title);
    return git("rev-parse", "HEAD");
  }
  git("init", "--quiet", "--template=");
  git("remote", "add", "origin", "https://example.com/user/repo.git");
  write("binary.dat", Buffer.from("\0base"));
  git("add", "--", "binary.dat");
  const base = commit("shared.txt", "base\n", "base");
  const proposed = commit("shared.txt", "proposal\n", "proposal");
  git("switch", "--quiet", "--detach", base);
  const duplicate = commit("shared.txt", "proposal\n", "independently committed");
  git("switch", "--quiet", "--detach", base);
  const binary = commit("binary.dat", Buffer.from("\0binary change"), "binary");
  git("switch", "--quiet", "--detach", base);
  const conflict = commit("shared.txt", "conflict\n", "conflict");
  git("switch", "--quiet", "--detach", base);
  write("caller.txt", "caller-owned staged text\n");
  git("add", "--", "caller.txt");

  function pull(number: number, head: string, landed?: string, repository = "user/repo", prBase = base) {
    return {
      number,
      url: `https://example.com/${repository}/pull/${number}`,
      baseRefName: "main",
      baseRefOid: prBase,
      headRefOid: head,
      state: landed ? "MERGED" : number === 1 ? "CLOSED" : "OPEN",
      mergeCommit: landed ? { oid: landed } : null,
    };
  }
  function run(
    left: string,
    right: string,
    options: { landed?: string; move?: boolean; repository?: string; proposalBase?: string } = {},
  ) {
    write(
      "pull-fixture.json",
      JSON.stringify({
        1: pull(1, left, undefined, options.repository, options.proposalBase),
        2: pull(2, right, options.landed, options.repository),
      }),
    );
    if (options.move) writeFileSync(join(root, "move-survivor"), "");
    const tracked = () => [
      git("status", "--porcelain", "--untracked-files=no"),
      git("write-tree"),
      git("rev-parse", "HEAD"),
    ];
    const before = tracked();
    const result = spawnSync(process.execPath, [checker, "--closed", "1", "--survivor", "2"], {
      cwd,
      env,
      encoding: "utf8",
      timeout: CHILD_WATCHDOG_MS,
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.signal, result.stderr).toBeNull();
    expect(tracked()).toEqual(before);
    return result;
  }
  function crissCross() {
    const proposalTree = git("rev-parse", `${proposed}^{tree}`);
    const conflictTree = git("rev-parse", `${conflict}^{tree}`);
    return [
      git("commit-tree", proposalTree, "-p", proposed, "-p", conflict, "-m", "first merge"),
      git("commit-tree", conflictTree, "-p", conflict, "-p", proposed, "-m", "second merge"),
    ];
  }
  // A commit from a tree description, built in a private index so the caller's checkout stays as it is.
  // Names go to Git as latin1 bytes, so a case can hold a name that is not UTF-8.
  function snapshot(files: Tree, parent: string) {
    const index = { ...env, GIT_INDEX_FILE: join(root, "snapshot-index") };
    const plumb = (args: string[], input?: string | Buffer) =>
      execFileSync("git", args, { cwd, env: index, input, encoding: "utf8" }).trim();
    plumb(["read-tree", parent]);
    for (const [path, entry] of Object.entries(files)) {
      const { mode, content } = typeof entry === "string" ? { mode: "100644", content: entry } : entry;
      const oid = mode === "160000" ? content : plumb(["hash-object", "-w", "--stdin"], content);
      plumb(["update-index", "-z", "--index-info"], Buffer.from(`${mode} ${oid}\t${path}\0`, "latin1"));
    }
    return plumb(["commit-tree", plumb(["write-tree"]), "-p", parent, "-m", "snapshot"]);
  }
  function breakNaming() {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *--unified=0*) exit 1 ;; esac\nexec ${real} "$@"\n`, {
      mode: 0o700,
    });
  }
  return { base, proposed, duplicate, binary, conflict, crissCross, run, snapshot, breakNaming };
}

type Tree = Record<string, string | { mode: string; content: string }>;
type Refusal = {
  name: string;
  base: Tree;
  proposal: Tree;
  survivor: Tree;
  contains: string[];
  lacks?: string[];
  failNaming?: boolean;
};
const unnamed = "no hunk could be named; compare the listed files";
const big = "\0".repeat(17 * 1024 * 1024);
const link = (content: string) => ({ mode: "120000", content });
const module_ = (digit: string) => ({ mode: "160000", content: digit.repeat(40) });

const lines = (mark: string) => Array.from({ length: 30 }, (_, at) => (at % 2 ? "same" : `${mark}${at}`)).join("\n");
// Every other line holds the mark of its hunk, so each mark is a hunk of its own.
const hunks = (count: number, mark: (at: number) => string) =>
  Array.from({ length: count }, (_, at) => `${mark(at)}${at}\nsame`).join("\n");
const many = Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`file${String(at).padStart(2, "0")}`, "p\n"]));

// Each case was a refusal whose text claimed too much or printed too much.
const refusals: Refusal[] = [
  {
    name: "a mode-only change",
    base: { f: "a\n" },
    proposal: { f: { mode: "100755", content: "a\n" } },
    survivor: { f: "b\n" },
    contains: [unnamed, "- f"],
  },
  {
    name: "a submodule",
    base: { sub: module_("1") },
    proposal: { sub: module_("2") },
    survivor: { sub: module_("3") },
    contains: [unnamed, "- sub"],
  },
  {
    name: "a binary file",
    base: { f: "\0a" },
    proposal: { f: "\0b" },
    survivor: { f: "\0c" },
    contains: [unnamed, "- f"],
  },
  {
    name: "a file too large to read",
    base: { f: "\0a" },
    proposal: { f: big },
    survivor: { f: `${big}x` },
    contains: [unnamed, "- f"],
  },
  {
    name: "a removed last line without a newline",
    base: { f: "a\nb" },
    proposal: { f: "a\n" },
    survivor: { f: "z\na\nb" },
    contains: ["- f:2 (removed lines, numbered in the base)"],
  },
  {
    name: "a block added twice and kept once",
    base: { f: "x\n" },
    proposal: { f: "k\nx\nk\n" },
    survivor: { f: "k\nx\n" },
    contains: ["- f:1", "- f:3"],
  },
  {
    name: "control characters in names and content",
    base: {},
    proposal: { "a\u001b[31m\r\n::error::x": "private-line\u0007\n" },
    survivor: { other: "y\n" },
    contains: ["- a\\x1b[31m\\x0d\\x0a::error::x"],
    lacks: ["private-line"],
  },
  {
    name: "an added last line without a newline",
    base: { f: "a\n" },
    proposal: { f: "a\nb" },
    survivor: { f: "z\na\nb\n" },
    contains: [unnamed, "- f"],
    lacks: ["- f:"],
  },
  {
    name: "a file that became a symlink",
    base: { f: "old\n" },
    proposal: { f: link("elsewhere") },
    survivor: { f: "elsewhere" },
    contains: [unnamed, "- f"],
  },
  {
    name: "a failure while naming",
    base: { f: "a\n" },
    proposal: { f: "b\n" },
    survivor: { f: "c\n" },
    contains: ["could not be applied cleanly", unnamed, "- f"],
    failNaming: true,
  },
  {
    name: "a name that is not UTF-8",
    base: {},
    proposal: { "n\xff": "p\n" },
    survivor: { other: "y\n" },
    contains: ['"n\\377"', "- n\\xff"],
  },
  {
    name: "the plain list of absent paths",
    base: { f: "a\n" },
    proposal: { f: "a\n", g: "p\n" },
    survivor: { f: "b\n" },
    contains: ["absent from the surviving tree\ng\n"],
  },
  {
    name: "many hunks in one file",
    base: { f: lines("a") },
    proposal: { f: lines("b") },
    survivor: { f: lines("c") },
    contains: ["- f:1\n", "- f (more hunks not checked)"],
    lacks: ["- f:13"],
  },
  {
    name: "many files",
    base: {},
    proposal: many,
    survivor: { file00: "q\n" },
    contains: ["- file00:1\n", "- file59 (not compared)"],
  },
  {
    name: "an absent hunk only after the hunk limit",
    base: { f: hunks(210, () => "a") },
    proposal: { f: hunks(210, () => "b") },
    survivor: { f: hunks(210, (at) => (at < 200 ? "b" : "c")) },
    contains: [unnamed, "- f (more hunks not checked)"],
    lacks: ["- f:"],
  },
  {
    name: "five absent hunks and one kept",
    base: { f: hunks(6, () => "a") },
    proposal: { f: hunks(6, () => "b") },
    survivor: { f: hunks(6, (at) => (at < 5 ? "c" : "b")) },
    contains: ["- f:9\n", "- f (more hunks not checked)"],
    lacks: ["not printed", "- f:11"],
  },
  {
    name: "a name that is not UTF-8 after the file limit",
    base: {},
    proposal: { ...many, "n\xff": "p\n" },
    survivor: { file00: "q\n" },
    contains: ["- n\\xff (not compared)"],
    lacks: ["\ufffd"],
  },
];

it.for(refusals)("refuses without overclaiming: $name", (item, context) => {
  const { base, run, snapshot, breakNaming } = fixture(context);
  const start = snapshot(item.base, base);
  const proposal = snapshot(item.proposal, start);
  const survivor = snapshot(item.survivor, start);
  if (item.failNaming) breakNaming();
  const result = run(proposal, survivor, { proposalBase: start });
  expect(result.status, result.stderr).toBe(1);
  for (const text of item.contains) expect(result.stderr).toContain(text);
  for (const text of item.lacks ?? []) expect(result.stderr).not.toContain(text);
  expect(result.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  expect(result.stderr).not.toMatch(/^\s*::/m);
});

it("accepts equal Git trees and reads the actual tree of a merged replacement", (t) => {
  const { base, proposed, duplicate, run } = fixture(t);
  expect(run(proposed, proposed).status).toBe(0);
  expect(run(proposed, duplicate).status).toBe(0);
  const landed = run(proposed, base, { landed: duplicate });
  expect(landed.status, landed.stderr).toBe(0);
  expect(landed.stdout).toContain("example.com/user/repo PR #1");
  expect(landed.stdout).toContain(duplicate);
});

it("names unique text and binary work and rejects conflicting trees", (t) => {
  const { base, proposed, binary, conflict, run } = fixture(t);
  const unique = run(proposed, base);
  expect(unique.status).toBe(1);
  expect(unique.stderr).toContain("- shared.txt:1");
  const binaryResult = run(binary, base);
  expect(binaryResult.status).toBe(1);
  expect(binaryResult.stderr).toContain("binary.dat");
  const conflicting = run(proposed, conflict);
  expect(conflicting.status).toBe(1);
  expect(conflicting.stderr).toContain("could not be applied cleanly");
  expect(conflicting.stderr).toContain("- shared.txt:1");
});

it("rejects a replacement whose revision moves during proof", (t) => {
  const { proposed, duplicate, run } = fixture(t);
  const result = run(proposed, duplicate, { move: true });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("revisions changed during verification");
});

it("rejects a same-number pair from another repository", (t) => {
  const { proposed, duplicate, run } = fixture(t);
  const result = run(proposed, duplicate, { repository: "other/repo" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("exact pull request identity");
});

it("rejects a proposal with two best merge bases", (t) => {
  const { duplicate, crissCross, run } = fixture(t);
  const [first, second] = crissCross();
  const result = run(first, duplicate, { proposalBase: second });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("does not have one exact merge base");
});

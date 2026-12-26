#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sha = /^[0-9a-f]{40}$/;
const prNumber = /^[1-9][0-9]*$/;
const maxBuffer = 16 * 1024 * 1024;
// Limits of the list after a refusal: each compared file costs several Git processes, and each
// position is a printed line. Files and positions over a limit are still listed by file name.
const maxComparedFiles = 50;
const maxPositionsPerFile = 5;
const maxHunksPerFile = 200;
const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--color=never"];

function read(tool, args, error, options = {}) {
  try {
    return execFileSync(tool, args, {
      ...options,
      maxBuffer,
      timeout: 25_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(error);
  }
}

function checkout() {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const options = { encoding: "utf8", env };
  const root = read("git", ["rev-parse", "--show-toplevel"], "run from a Git checkout", options).trim();
  const origin = read("git", ["remote", "get-url", "origin"], "the checkout needs an origin", options).trim();
  const scp = origin.match(/^git@([\w.-]+):(.+)$/);
  const url = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : origin);
  const slug = url.pathname.match(/^\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1];
  const isHttps = url.protocol === "https:" && !url.username;
  const isSsh = url.protocol === "ssh:" && url.username === "git";
  if (!(isHttps || isSsh) || url.password || url.port || url.search || url.hash || !slug) {
    throw new Error("origin must name a GitHub repository by HTTPS or Git SSH");
  }
  return { env, root, repo: `${url.hostname}/${slug}` };
}

function pull(number, repo) {
  const payload = JSON.parse(
    read(
      "gh",
      [
        "pr",
        "view",
        number,
        "--repo",
        repo,
        "--json",
        "number,url,baseRefName,baseRefOid,headRefOid,state,mergeCommit",
      ],
      "GitHub did not provide the pull request revisions",
      { encoding: "utf8" },
    ),
  );
  const url = new URL(payload.url);
  const path = url.pathname.match(/^\/([\w.-]+\/[\w.-]+)\/pull\/([1-9][0-9]*)$/);
  if (
    String(payload.number) !== number ||
    path?.[2] !== number ||
    `${url.hostname}/${path?.[1]}`.toLowerCase() !== repo.toLowerCase() ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !sha.test(payload.baseRefOid) ||
    !sha.test(payload.headRefOid) ||
    !["OPEN", "CLOSED", "MERGED"].includes(payload.state) ||
    typeof payload.baseRefName !== "string" ||
    !payload.baseRefName
  ) {
    throw new Error("GitHub did not return an exact pull request identity");
  }
  return {
    branch: payload.baseRefName,
    base: payload.baseRefOid,
    head: payload.headRefOid,
    state: payload.state,
    landed: payload.mergeCommit?.oid ?? "",
  };
}

// File names can hold control characters and line breaks. Printed raw, one could move the cursor
// or start a line that a CI runner reads as a command.
function printable(text) {
  return text.replace(/[\p{Cc}\u2028\u2029]/gu, (char) => {
    const code = char.charCodeAt(0);
    return code < 256 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16)}`;
  });
}

function fileLines(text) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function copies(lines, block) {
  return lines.filter((_, at) => block.every((line, offset) => lines[at + offset] === line)).length;
}

// The position of a zero-context hunk that the surviving file does not keep, or an empty string.
// Only the position is returned: file content must not reach text that may be pasted in public.
function missingHunk(path, hunk, proposed, kept) {
  const [header, ...lines] = hunk.split("\n");
  const side = (mark) => lines.filter((line) => line.startsWith(mark)).map((line) => line.slice(1));
  const added = side("+");
  const removed = side("-");
  const [, oldStart, newStart] = header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
  if (added.length) {
    return copies(kept, added) < copies(proposed, added) ? `${path}:${newStart}` : "";
  }
  return copies(kept, removed) > copies(proposed, removed)
    ? `${path}:${oldStart} (removed lines, numbered in the base)`
    : "";
}

// The positions to print for a file, and whether the file name alone must be listed too.
function positions(name, hunks, proposed, kept) {
  const found = [];
  let checked = 0;
  for (const hunk of hunks) {
    if (checked === maxHunksPerFile || found.length === maxPositionsPerFile) break;
    checked += 1;
    const position = missingHunk(name, hunk, proposed, kept);
    if (position) found.push(position);
  }
  return { found, cut: checked < hunks.length };
}

// Lines to print for one changed path. A path that differs is always listed, by hunk or by name.
function comparePath(text, { base, head, target }, path) {
  const name = printable(path);
  const byName = { lines: [name], named: false };
  try {
    const entry = (revision) => text(["--literal-pathspecs", "ls-tree", "-z", revision, "--", path]).split("\t")[0];
    const proposed = entry(head);
    const kept = entry(target);
    if (proposed === kept) return { lines: [], named: false };
    // Hunks are named only between two regular files, not for links, submodules or deletions.
    if (!proposed.startsWith("100") || !kept.startsWith("100")) return byName;
    const content = (revision) => fileLines(text(["cat-file", "blob", `${revision}:${path}`]));
    const diff = text(["--literal-pathspecs", "diff", "--unified=0", ...diffFlags, base, head, "--", path]);
    const hunks = diff.split(/^(?=@@ )/m).slice(1);
    const { found, cut } = positions(name, hunks, content(head), content(target));
    // A cut list says so also when the checked hunks gave no position.
    const unchecked = cut ? [`${name} (more hunks not checked)`] : [];
    if (!found.length) return { lines: [name, ...unchecked], named: false };
    const sameMode = proposed.slice(0, 6) === kept.slice(0, 6);
    return { lines: [...(sameMode ? [] : [name]), ...found, ...unchecked], named: true };
  } catch {
    // What cannot be read is listed as not compared.
    return byName;
  }
}

// Git gives names as bytes. A name that is not UTF-8 cannot be passed back to Git as an argument:
// it has no path here, and prints with its bytes escaped.
function decodeName(bytes) {
  const path = Buffer.from(bytes, "latin1").toString("utf8");
  if (Buffer.from(path, "utf8").toString("latin1") === bytes) return { path, name: printable(path) };
  const name = bytes.replace(/[^ -~]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
  return { path: null, name };
}

function compareName(text, revisions, bytes) {
  const { path, name } = decodeName(bytes);
  if (path !== null) return comparePath(text, revisions, path);
  return { lines: [`${name} (not compared)`], named: false };
}

// What a person must compare after a refusal. This never changes the verdict.
function comparisonList(git, revisions) {
  const text = (args) => git(args, "could not compare the proposal hunks", { encoding: "latin1" });
  try {
    const names = text(["diff", "--name-only", "-z", ...diffFlags, revisions.base, revisions.head, "--"])
      .split("\0")
      .filter(Boolean);
    const compared = names.slice(0, maxComparedFiles).map((bytes) => compareName(text, revisions, bytes));
    const rest = names.slice(maxComparedFiles).map((bytes) => `${decodeName(bytes).name} (not compared)`);
    const found = [...compared.flatMap((file) => file.lines), ...rest];
    const named = compared.some((file) => file.named);
    const title = named ? "Compare these by hand:" : "no hunk could be named; compare the listed files";
    return `\n${title}\n${found.map((line) => `- ${line}`).join("\n")}`;
  } catch {
    return "";
  }
}

function prove(closed, survivor, { env, root, repo }) {
  if (closed.branch !== survivor.branch) {
    throw new Error("the pull requests must use the same base branch");
  }
  const target = survivor.state === "MERGED" ? survivor.landed : survivor.head;
  if (survivor.state === "CLOSED" || !sha.test(target)) {
    throw new Error("the surviving pull request needs an open head or a verified merge commit");
  }
  const scratch = mkdtempSync(join(tmpdir(), "agentbrew-pr-preservation-"));
  try {
    read(
      "git",
      ["--no-replace-objects", "clone", "--shared", "--no-checkout", "--quiet", "--template=", "--", root, scratch],
      "could not prepare the disposable Git repository",
      { env },
    );
    const args = (rest) => ["--no-replace-objects", "-C", scratch, ...rest];
    const git = (rest, error, options = {}) => read("git", args(rest), error, { env, ...options });
    const revisions = [...new Set([closed.base, closed.head, target])];
    const missing = revisions.filter(
      (revision) =>
        spawnSync("git", args(["cat-file", "-e", `${revision}^{commit}`]), {
          env,
          stdio: "ignore",
          timeout: 5_000,
        }).status !== 0,
    );
    if (missing.length) {
      git(["fetch", "--no-tags", "--quiet", `https://${repo}.git`, ...missing], "could not fetch the exact revisions");
    }
    const base = git(["merge-base", "--all", closed.base, closed.head], "could not find the proposal's base")
      .toString()
      .trim();
    if (!sha.test(base)) throw new Error("the proposal does not have one exact merge base");
    const patch = git(
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--ignore-submodules=none",
        "--binary",
        "--full-index",
        "--color=never",
        base,
        closed.head,
        "--",
      ],
      "could not read the complete proposal patch",
    );
    if (!patch.length) return { target, base, paths: "" };
    git(["read-tree", target], "could not load the surviving tree into the scratch index");
    const applied = spawnSync("git", args(["apply", "--cached", "--3way"]), {
      env,
      input: patch,
      maxBuffer,
      timeout: 25_000,
    });
    if (applied.status !== 0) {
      const list = comparisonList(git, { base, head: closed.head, target });
      throw new Error(`the proposal could not be applied cleanly to the surviving tree${list}`);
    }
    const before = git(["rev-parse", `${target}^{tree}`], "could not identify the surviving tree");
    const after = git(["write-tree"], "could not identify the staged result");
    const paths = before.equals(after)
      ? ""
      : git(
          [
            "diff",
            "--cached",
            "--name-only",
            "--no-ext-diff",
            "--no-renames",
            "--ignore-submodules=none",
            target,
            "--",
          ],
          "could not name the surviving tree differences",
          { encoding: "utf8" },
        ).trimEnd();
    if (!before.equals(after) && !paths) throw new Error("Git reported a changed tree without paths");
    return { target, base, paths, list: paths ? comparisonList(git, { base, head: closed.head, target }) : "" };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const [closeFlag, closedNumber, survivorFlag, survivorNumber, ...extra] = process.argv.slice(2);
try {
  if (
    closeFlag !== "--closed" ||
    survivorFlag !== "--survivor" ||
    !prNumber.test(closedNumber) ||
    !prNumber.test(survivorNumber) ||
    closedNumber === survivorNumber ||
    extra.length
  ) {
    throw new Error("usage: node scripts/verify-pr-closure-is-lossless.mjs --closed <number> --survivor <number>");
  }
  const context = checkout();
  const closed = pull(closedNumber, context.repo);
  const survivor = pull(survivorNumber, context.repo);
  const { target, base, paths, list } = prove(closed, survivor, context);
  const verified = [pull(closedNumber, context.repo), pull(survivorNumber, context.repo)];
  if (JSON.stringify(verified) !== JSON.stringify([closed, survivor])) {
    throw new Error("the pull request revisions changed during verification");
  }
  if (paths) {
    const absent = paths.split("\n").map(printable).join("\n");
    throw new Error(`the proposal has changes absent from the surviving tree\n${absent}${list}`);
  }
  console.log(
    `${context.repo} PR #${closedNumber} (${closed.head}, base ${base}) is present in PR #${survivorNumber} at ${target}.`,
  );
} catch (error) {
  console.error(`Pull request preservation could not be verified. ${error.message}`);
  process.exitCode = 1;
}

#!/usr/bin/env node
// Claim a task for one agent session. The claim is the git ref
// refs/claims/<task> on the remote. A push that is not a fast-forward is
// refused, so only one of many concurrent pushes wins. Every change (claim,
// renew, takeover, release) is a new child commit; nothing is force-pushed.
//
// Usage: task-claim.mjs claim|renew|release|status [<task>] [options]
//   --session <id>    who claims (default: the agent's session env var)
//   --ttl-minutes <n> how long the claim lasts without a renew (default 240)
//   --remote <name>   remote name or URL (default origin)
//   --force           release a claim that another session holds
// Exit: 0 done, 2 error, 3 another session holds the task. Exit 1 is left to
// Node, so a missing or broken script never reads as "held".

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const DEFAULT_TTL_MINUTES = 240;
const ATTEMPTS = 5;
const HELD = 3;
const PREFIX = "refs/claims/";
const COMMANDS = ["claim", "renew", "release", "status"];
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  // A fixed identity: claim commits must not carry anyone's email.
  GIT_AUTHOR_NAME: "task-claim",
  GIT_AUTHOR_EMAIL: "task-claim@example.invalid",
  GIT_COMMITTER_NAME: "task-claim",
  GIT_COMMITTER_EMAIL: "task-claim@example.invalid",
};

function fail(message) {
  console.error(`task-claim: ${message}`);
  process.exit(2);
}

function git(args, input = "") {
  return execFileSync("git", args, { encoding: "utf-8", env: ENV, input, stdio: "pipe", timeout: 60_000 }).trim();
}

function readOptions(argv) {
  const env = process.env;
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      session: { type: "string" },
      remote: { type: "string", default: "origin" },
      "ttl-minutes": { type: "string", default: String(DEFAULT_TTL_MINUTES) },
      force: { type: "boolean", default: false },
    },
  });
  const [command, rawTask] = positionals;
  if (!COMMANDS.includes(command) || positionals.length > 2) {
    fail("usage: task-claim.mjs claim|renew|release|status [<task>] [options]");
  }
  const task = rawTask?.replace(/^#/, "");
  if (task !== undefined && !TASK_ID.test(task)) fail(`bad task id: ${rawTask}`);
  if (task === undefined && command !== "status") fail(`${command} needs a task id`);
  // Number("") is 0, which would expire the claim at once.
  const ttl = values["ttl-minutes"].trim() ? Number(values["ttl-minutes"]) : Number.NaN;
  if (!(ttl >= 0)) fail("--ttl-minutes must be 0 or more");
  const session = values.session || env.TASK_CLAIM_SESSION || env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID;
  return { command, task, session, ttl, remote: values.remote, force: values.force };
}

/** Claim refs on the remote, as [sha, ref] pairs. */
function listRefs(remote, pattern) {
  const out = git(["ls-remote", remote, pattern]);
  return out ? out.split("\n").map((line) => line.split("\t")) : [];
}

/** Download the commits of these claim refs in one command. */
function fetchRefs(remote, refs) {
  git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, ...refs]);
}

/** The claim that a fetched commit records. */
function claimAt(tip) {
  const lastLine = git(["cat-file", "commit", tip]).split("\n").pop();
  try {
    const record = JSON.parse(lastLine);
    if (record.state === "released") return { tip, state: "free" };
    const expired = Date.parse(record.expires) <= Date.now();
    return { tip, state: expired ? "expired" : "held", session: record.session, expires: record.expires };
  } catch {
    return { tip, state: "unreadable" };
  }
}

/** The claim at the tip of the task's ref; `tip` is null when no ref exists. */
function read(remote, task) {
  const ref = `${PREFIX}${task}`;
  const tip = listRefs(remote, ref).find(([, name]) => name === ref)?.[0] ?? null;
  if (!tip) return { tip, state: "free" };
  fetchRefs(remote, [ref]);
  return claimAt(tip);
}

/**
 * Parent of a first claim: the head of the default branch. A claim commit must
 * sit on the repo's own history, or a pre-push hook refuses an unknown root.
 */
function defaultHead(remote) {
  const head = listRefs(remote, "HEAD").find(([, name]) => name === "HEAD")?.[0];
  if (head) git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, "HEAD"]);
  return head;
}

/** Push one child commit on `tip`. Not ok when git reports a failed push. */
function write(remote, task, tip, record) {
  const parent = tip ?? defaultHead(remote);
  // The parent's tree: a claim commit changes no file. An empty repo has none.
  const tree = parent ? git(["rev-parse", `${parent}^{tree}`]) : git(["mktree"]);
  const message = `task-claim\n\n${JSON.stringify({ ...record, nonce: randomUUID() })}\n`;
  const sha = git(["commit-tree", tree, ...(parent ? ["-p", parent] : [])], message);
  try {
    git(["push", "--quiet", remote, `${sha}:${PREFIX}${task}`]);
    return { sha, ok: true };
  } catch (error) {
    return { sha, ok: false, error: String(error.stderr || error.message).trim() };
  }
}

function describe(task, claim) {
  if (claim.state === "free") return `${task}: free`;
  if (claim.state === "unreadable") return `${task}: unreadable claim (release --force clears it)`;
  return `${task}: ${claim.state} by ${claim.session} until ${claim.expires}`;
}

/** `claim` takes a task that is free or expired; `renew` extends the caller's own claim. */
function planLease({ command, session, ttl }, claim) {
  const mine = claim.session === session;
  const lease = { session, state: "claimed", expires: new Date(Date.now() + ttl * 60_000).toISOString() };
  if (command === "renew") {
    if (claim.state === "free" || !mine) return { code: HELD, note: " (not yours: stop work on it)" };
    return { record: lease, done: "renewed" };
  }
  if (claim.state !== "held") return { record: lease, done: "claimed" };
  // A live claim refuses its own session too: parallel subagents can share one id.
  const note = mine ? " (your session id: renew only if you made this claim, a sibling may hold it)" : "";
  return { code: HELD, note };
}

/** Decide from a fresh read what to write, or why nothing should be written. */
function plan(options, claim) {
  const { command, session, force } = options;
  const release = { record: { session, state: "released" }, done: "released" };
  if (claim.state === "unreadable") return command === "release" && force ? release : { code: 2, note: "" };
  if (command !== "release") return planLease(options, claim);
  if (claim.state === "free") return { code: 0, note: "" };
  if (claim.session !== session && !force) return { code: HELD, note: " (not yours: a person can add --force)" };
  return release;
}

function printStatus(remote, task) {
  if (task) {
    console.log(describe(task, read(remote, task)));
    return;
  }
  // One fetch for all refs: released refs stay, so a call per ref only gets slower.
  const refs = listRefs(remote, `${PREFIX}*`);
  if (refs.length)
    fetchRefs(
      remote,
      refs.map(([, ref]) => ref),
    );
  for (const [tip, ref] of refs) {
    const claim = claimAt(tip);
    if (claim.state !== "free") console.log(describe(ref.slice(PREFIX.length), claim));
  }
}

/** Write until one push lands, or until a fresh read says that nothing should be written. */
function change(options) {
  const { task, remote, session } = options;
  // Commits this run pushed. A push can land and still report a failure (a timeout).
  const sent = new Map();
  let error = "";
  for (let attempt = 0; ; attempt += 1) {
    const claim = read(remote, task);
    if (sent.has(claim.tip)) {
      console.log(sent.get(claim.tip));
      return 0;
    }
    const next = plan(options, claim);
    if (!next.record) {
      console.log(`${describe(task, claim)}${next.note}`);
      return next.code;
    }
    if (attempt === ATTEMPTS) break;
    const pushed = write(remote, task, claim.tip, next.record);
    const until = next.record.expires ? ` until ${next.record.expires}` : "";
    const done = `${task}: ${next.done} by ${session}${until}`;
    if (pushed.ok) {
      console.log(done);
      return 0;
    }
    sent.set(pushed.sha, done);
    error = pushed.error;
    // Another push may still hold the ref lock; wait, then read who won.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
  }
  console.error(`task-claim: the push failed ${ATTEMPTS} times: ${error}`);
  return 2;
}

function main() {
  const options = readOptions(process.argv.slice(2));
  if (options.command === "status") {
    printStatus(options.remote, options.task);
    return 0;
  }
  if (!options.session) fail("no session id: pass --session <id>");
  return change(options);
}

try {
  process.exitCode = main();
} catch (error) {
  fail(String(error.stderr || error.message).trim());
}

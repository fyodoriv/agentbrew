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
// Exit: 0 done, 1 another session holds the task, 2 error.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const DEFAULT_TTL_MINUTES = 240;
const ATTEMPTS = 5;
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
  const ttl = Number(values["ttl-minutes"]);
  if (!(ttl >= 0)) fail("--ttl-minutes must be 0 or more");
  const session = values.session || env.TASK_CLAIM_SESSION || env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID;
  return { command, task, session, ttl, remote: values.remote, force: values.force };
}

/** Claim refs on the remote, as [sha, ref] pairs. */
function listRefs(remote, pattern) {
  const out = git(["ls-remote", remote, pattern]);
  return out ? out.split("\n").map((line) => line.split("\t")) : [];
}

/** The claim at the tip of the task's ref; `tip` is null when no ref exists. */
function read(remote, task) {
  const ref = `${PREFIX}${task}`;
  const tip = listRefs(remote, ref).find(([, name]) => name === ref)?.[0] ?? null;
  if (!tip) return { tip, state: "free" };
  git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, ref]);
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

/**
 * Parent of a first claim: the head of the default branch. A claim commit must
 * sit on the repo's own history, or a pre-push hook refuses an unknown root.
 */
function defaultHead(remote) {
  const head = listRefs(remote, "HEAD").find(([, name]) => name === "HEAD")?.[0];
  if (head) git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, "HEAD"]);
  return head;
}

/** Push one child commit on `tip`. Not ok when the remote refused it. */
function write(remote, task, tip, record) {
  const parent = tip ?? defaultHead(remote);
  // The parent's tree: a claim commit changes no file. An empty repo has none.
  const tree = parent ? git(["rev-parse", `${parent}^{tree}`]) : git(["mktree"]);
  const message = `task-claim\n\n${JSON.stringify({ ...record, nonce: randomUUID() })}\n`;
  const sha = git(["commit-tree", tree, ...(parent ? ["-p", parent] : [])], message);
  try {
    git(["push", "--quiet", remote, `${sha}:${PREFIX}${task}`]);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error.stderr || error.message).trim() };
  }
}

function describe(task, claim) {
  if (claim.state === "free") return `${task}: free`;
  if (claim.state === "unreadable") return `${task}: unreadable claim (release --force clears it)`;
  return `${task}: ${claim.state} by ${claim.session} until ${claim.expires}`;
}

/** Decide from a fresh read what to write, or why nothing should be written. */
function plan({ command, session, ttl, force }, claim) {
  const mine = claim.session === session;
  const lease = { session, state: "claimed", expires: new Date(Date.now() + ttl * 60_000).toISOString() };
  if (command === "claim") {
    // A live claim refuses its own session too: parallel subagents can share one id.
    if (claim.state === "held") return { code: 1, note: mine ? " (this session: use renew)" : "" };
    if (claim.state === "unreadable") return { code: 2, note: "" };
    return { record: lease, done: "claimed" };
  }
  if (command === "renew") {
    if (claim.state === "free" || !mine) return { code: 1, note: " (not yours: stop work on it)" };
    return { record: lease, done: "renewed" };
  }
  if (claim.state === "free") return { code: 0, note: "" };
  if (!mine && !force) return { code: 1, note: " (not yours: a person can add --force)" };
  return { record: { session, state: "released" }, done: "released" };
}

function main() {
  const options = readOptions(process.argv.slice(2));
  const { command, task, remote, session } = options;
  if (command === "status") {
    const tasks = task ? [task] : listRefs(remote, `${PREFIX}*`).map(([, ref]) => ref.slice(PREFIX.length));
    for (const id of tasks) console.log(describe(id, read(remote, id)));
    return 0;
  }
  if (!session) fail("no session id: pass --session <id>");

  let error = "";
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const claim = read(remote, task);
    const next = plan(options, claim);
    if (!next.record) {
      console.log(`${describe(task, claim)}${next.note}`);
      return next.code;
    }
    const pushed = write(remote, task, claim.tip, next.record);
    if (pushed.ok) {
      const until = next.record.expires ? ` until ${next.record.expires}` : "";
      console.log(`${task}: ${next.done} by ${session}${until}`);
      return 0;
    }
    error = pushed.error;
    // Another push may still hold the ref lock; wait, then read who won.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
  }
  console.error(`task-claim: the push failed ${ATTEMPTS} times: ${error}`);
  return 2;
}

try {
  process.exitCode = main();
} catch (error) {
  fail(String(error.stderr || error.message).trim());
}

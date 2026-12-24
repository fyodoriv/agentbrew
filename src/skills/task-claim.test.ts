/** task-claim: only one of many concurrent agent sessions can hold a task (#2669). */
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "skill-plugins/workflow/task-claim/scripts/task-claim.mjs");
const AGENTS = 12;
const ROUNDS = 2;
const CLAIM_TIMEOUT_MS = 30_000;
const RACE_TIMEOUT_MS = ROUNDS * CLAIM_TIMEOUT_MS;
const HELD = 3;
const run = promisify(execFile);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  TASK_CLAIM_SESSION: "",
  CLAUDE_CODE_SESSION_ID: "",
  CODEX_THREAD_ID: "",
};

let root: string;
let clones: string[];

async function claim(clone: number, ...args: string[]) {
  return claimWith(env, clone, ...args);
}

async function claimWith(
  childEnv: NodeJS.ProcessEnv,
  clone: number,
  ...args: string[]
): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, ...args], { cwd: clones[clone], env: childEnv });
    return { code: 0, out: stdout.trim() };
  } catch (error) {
    const failure = error as { code: number; stdout: string; stderr: string };
    return { code: failure.code, out: `${failure.stdout}${failure.stderr}`.trim() };
  }
}

/** Every agent claims the same task at the same time. */
function race(task: string, session: (i: number) => string) {
  return Promise.all(clones.map((_, i) => claim(i, "claim", task, "--session", session(i))));
}

function expectOneWinner(results: { code: number; out: string }[]) {
  const codes = results.map((r) => r.code).sort();
  expect(codes, results.map((r) => r.out).join("\n")).toEqual([0, ...Array(AGENTS - 1).fill(HELD)]);
}

/** Give the remote a default branch with one file, as a real repo has. */
function seedMain(remote: string) {
  const seed = join(root, "seed");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@example.invalid", ...args], { cwd: seed, env });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", seed], { env });
  writeFileSync(join(seed, "README.md"), "seed\n");
  git("add", "README.md");
  git("commit", "--quiet", "-m", "seed");
  git("push", "--quiet", remote, "main");
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "task-claim-"));
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote], { env });
  seedMain(remote);
  clones = Array.from({ length: AGENTS }, (_, i) => {
    const clone = join(root, `agent-${i}`);
    execFileSync("git", ["init", "--quiet", clone], { env });
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: clone, env });
    return clone;
  });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Run a git command in the remote, as a person who looks at the claim refs would. */
function inRemote(...args: string[]) {
  return execFileSync("git", args, { cwd: join(root, "remote.git"), env, encoding: "utf-8" }).trim();
}

/** An env whose `git push` reaches the server and then reports a failure, as a timeout does. */
function lostReplyEnv(): NodeJS.ProcessEnv {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { env, encoding: "utf-8" }).trim();
  const bin = join(root, "lost-reply");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), `#!/bin/sh\n"${realGit}" "$@"\nrc=$?\n[ "$1" = push ] && exit 1\nexit $rc\n`);
  chmodSync(join(bin, "git"), 0o755);
  return { ...env, PATH: `${bin}${delimiter}${env.PATH}`, BASH_ENV: undefined, ENV: undefined };
}

describe("task-claim", () => {
  it(
    "lets exactly one of 12 concurrent claims win",
    async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        expectOneWinner(await race(`race-${round}`, (i) => `session-${i}`));
      }
    },
    RACE_TIMEOUT_MS,
  );

  it(
    "lets exactly one win when parallel subagents share a session id, and never tells a loser to renew",
    async () => {
      const results = await race("shared", () => "one-session");
      expectOneWinner(results);
      for (const { out } of results.filter((r) => r.code === HELD)) {
        expect(out).toContain("renew only if you made this claim");
      }
    },
    CLAIM_TIMEOUT_MS,
  );

  it(
    "lets exactly one take over an expired claim, and tells the old holder",
    async () => {
      expect((await claim(0, "claim", "stale", "--session", "dead", "--ttl-minutes", "0")).code).toBe(0);
      expect((await claim(0, "status", "stale")).out).toContain("stale: expired by dead");
      expectOneWinner(await race("stale", (i) => `heir-${i}`));
      const late = await claim(0, "renew", "stale", "--session", "dead");
      expect(late).toMatchObject({ code: HELD, out: expect.stringContaining("not yours") });
    },
    CLAIM_TIMEOUT_MS,
  );

  it(
    "renews and releases only for the holder, unless a person forces it",
    async () => {
      expect((await claim(0, "claim", "#7", "--session", "a")).code).toBe(0);
      expect((await claim(0, "renew", "7", "--session", "a")).out).toContain("7: renewed by a");
      expect((await claim(1, "release", "7", "--session", "b")).code).toBe(HELD);
      expect((await claim(1, "release", "7", "--session", "person", "--force")).code).toBe(0);
      expect((await claim(1, "status", "7")).out).toBe("7: free");
      expect((await claim(0, "status")).out).not.toMatch(/^7:/m);
      expect((await claim(1, "claim", "7", "--session", "b")).code).toBe(0);
      expect((await claim(0, "status")).out).toContain("7: held by b");
    },
    CLAIM_TIMEOUT_MS,
  );

  it(
    "says claimed, renewed and released when the push landed but reported a failure",
    async () => {
      const lost = lostReplyEnv();
      for (const [command, done] of [
        ["claim", "claimed"],
        ["renew", "renewed"],
        ["release", "released"],
      ]) {
        const result = await claimWith(lost, 0, command, "lost", "--session", "a");
        expect(result).toMatchObject({ code: 0, out: expect.stringContaining(`lost: ${done} by a`) });
      }
    },
    CLAIM_TIMEOUT_MS,
  );

  it(
    "puts a claim on the default branch's history, changes no file and names no person",
    async () => {
      const person = {
        ...env,
        GIT_AUTHOR_NAME: "A Person",
        GIT_AUTHOR_EMAIL: "person@example.com",
        GIT_COMMITTER_NAME: "A Person",
        GIT_COMMITTER_EMAIL: "person@example.com",
      };
      expect((await claimWith(person, 0, "claim", "rooted", "--session", "a")).code).toBe(0);
      expect(inRemote("rev-parse", "refs/claims/rooted^")).toBe(inRemote("rev-parse", "main"));
      expect(inRemote("diff", "--name-only", "main", "refs/claims/rooted")).toBe("");
      expect(inRemote("log", "-1", "--format=%an %ae %cn %ce", "refs/claims/rooted")).toBe(
        "task-claim task-claim@example.invalid task-claim task-claim@example.invalid",
      );
    },
    CLAIM_TIMEOUT_MS,
  );

  it(
    "leaves an unreadable claim alone until a person forces a release",
    async () => {
      inRemote("update-ref", "refs/claims/junk", "main");
      const tip = inRemote("rev-parse", "refs/claims/junk");
      for (const command of ["claim", "renew", "release"]) {
        const result = await claim(0, command, "junk", "--session", "a");
        expect(result).toMatchObject({ code: 2, out: expect.stringContaining("unreadable claim") });
      }
      expect(inRemote("rev-parse", "refs/claims/junk")).toBe(tip);
      expect((await claim(0, "release", "junk", "--session", "person", "--force")).code).toBe(0);
      expect((await claim(0, "status", "junk")).out).toBe("junk: free");
    },
    CLAIM_TIMEOUT_MS,
  );

  it(
    "exits 2, not 0 or 3, when it cannot claim",
    async () => {
      const noSession = await claim(0, "claim", "9");
      expect(noSession).toMatchObject({ code: 2, out: expect.stringContaining("no session id") });
      const noRemote = await claim(0, "claim", "9", "--session", "a", "--remote", join(root, "missing.git"));
      expect(noRemote.code).toBe(2);
      // `a/b` is a valid ref name, so only the script's own check refuses it.
      const slash = await claim(0, "claim", "a/b", "--session", "a");
      expect(slash).toMatchObject({ code: 2, out: expect.stringContaining("bad task id") });
      const noTtl = await claim(0, "claim", "9", "--session", "a", "--ttl-minutes", "");
      expect(noTtl).toMatchObject({ code: 2, out: expect.stringContaining("--ttl-minutes") });
    },
    CLAIM_TIMEOUT_MS,
  );
});

/** task-claim: only one of many concurrent agent sessions can hold a task (#2669). */
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "..", "skill-plugins/workflow/task-claim/scripts/task-claim.mjs");
const AGENTS = 12;
const ROUNDS = 2;
const run = promisify(execFile);
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  TASK_CLAIM_SESSION: "",
  CLAUDE_CODE_SESSION_ID: "",
  CODEX_THREAD_ID: "",
};

let root: string;
let clones: string[];

async function claim(clone: number, ...args: string[]): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, ...args], { cwd: clones[clone], env });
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
  expect(codes, results.map((r) => r.out).join("\n")).toEqual([0, ...Array(AGENTS - 1).fill(1)]);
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

describe("task-claim", () => {
  it(
    "lets exactly one of 12 concurrent claims win",
    async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        expectOneWinner(await race(`race-${round}`, (i) => `session-${i}`));
      }
    },
    ROUNDS * 30_000,
  );

  it("lets exactly one win when parallel subagents share a session id", async () => {
    expectOneWinner(await race("shared", () => "one-session"));
  }, 30_000);

  it("lets exactly one take over an expired claim, and tells the old holder", async () => {
    expect((await claim(0, "claim", "stale", "--session", "dead", "--ttl-minutes", "0")).code).toBe(0);
    expect((await claim(0, "status", "stale")).out).toContain("stale: expired by dead");
    expectOneWinner(await race("stale", (i) => `heir-${i}`));
    const late = await claim(0, "renew", "stale", "--session", "dead");
    expect(late).toMatchObject({ code: 1, out: expect.stringContaining("not yours") });
  }, 30_000);

  it("renews and releases only for the holder, unless a person forces it", async () => {
    expect((await claim(0, "claim", "#7", "--session", "a")).code).toBe(0);
    expect((await claim(0, "renew", "7", "--session", "a")).out).toContain("7: renewed by a");
    expect((await claim(1, "release", "7", "--session", "b")).code).toBe(1);
    expect((await claim(1, "release", "7", "--session", "person", "--force")).code).toBe(0);
    expect((await claim(1, "status", "7")).out).toBe("7: free");
    expect((await claim(1, "claim", "7", "--session", "b")).code).toBe(0);
    expect((await claim(0, "status")).out).toContain("7: held by b");
  }, 30_000);

  it("puts a claim on the default branch's history and changes no file", async () => {
    expect((await claim(0, "claim", "rooted", "--session", "a")).code).toBe(0);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: join(root, "remote.git"), env, encoding: "utf-8" }).trim();
    expect(git("rev-parse", "refs/claims/rooted^")).toBe(git("rev-parse", "main"));
    expect(git("diff", "--name-only", "main", "refs/claims/rooted")).toBe("");
  }, 30_000);

  it("exits 2, not 0 or 1, when it cannot claim", async () => {
    const noSession = await claim(0, "claim", "9");
    expect(noSession).toMatchObject({ code: 2, out: expect.stringContaining("no session id") });
    expect((await claim(0, "claim", "9", "--session", "a", "--remote", join(root, "missing.git"))).code).toBe(2);
    expect((await claim(0, "claim", "../main", "--session", "a")).code).toBe(2);
  }, 30_000);
});

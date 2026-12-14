import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// scripts/local-gate.sh against a real fixture repo, with fake `gh` and
// `heavy-run` first on PATH. The fake gh serves the PR from a JSON file and
// records every posted commit status; the fake heavy-run stands in for the
// full gate and records where it ran.
const script = resolve(import.meta.dirname, "../../scripts/local-gate.sh");
const repoName = "fyodoriv/agentbrew";
const token = "fixture-token-must-not-print";
const scratchRoots: string[] = [];

afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Gate = "pass" | "fail";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ab-local-gate-"));
  scratchRoots.push(root);
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const bin = join(root, "bin");
  const runs = join(root, "runs");
  for (const dir of [repo, bin, runs]) mkdirSync(dir);
  const files = {
    pr: join(root, "pr.json"),
    movedPr: join(root, "moved-pr.json"),
    statuses: join(root, "statuses.log"),
    heavy: join(root, "heavy.log"),
  };
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      `if [ "$*" = "api repos/${repoName}/pulls/7" ]; then cat "$FIXTURE_PR"; exit 0; fi`,
      `case "$*" in "api --method POST repos/${repoName}/statuses/"*) printf '%s\\n' "$*" >>"$FIXTURE_STATUSES"; exit 0 ;; esac`,
      'echo "unexpected gh $*" >&2; exit 1',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  writeFileSync(
    join(bin, "heavy-run"),
    [
      "#!/bin/sh",
      "merged=no; [ -f base-only.txt ] && merged=yes",
      'printf "%s|%s|merged=%s\\n" "$*" "$PWD" "$merged" >>"$FIXTURE_HEAVY"',
      '[ -z "$FIXTURE_MOVED_PR" ] || cp "$FIXTURE_MOVED_PR" "$FIXTURE_PR"',
      'if [ "$FIXTURE_GATE" = fail ]; then echo "--- test-all: FAILED in 5 ms (rc=1)"; exit 1; fi',
      'echo "verify: passed; 2 of 24 steps from cache. Timings: .metrics/gate-timings.jsonl"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GH_TOKEN: token,
    TMPDIR: runs,
    FIXTURE_PR: files.pr,
    FIXTURE_STATUSES: files.statuses,
    FIXTURE_HEAVY: files.heavy,
    PATH: `${bin}:${process.env.PATH}`,
  };
  // The host BASH_ENV would put the owner's shims back on PATH.
  delete env.BASH_ENV;
  delete env.ENV;
  delete env.NO_CACHE;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf-8", stdio: "pipe", timeout: 10_000 }).trim();

  git(root, "init", "--bare", "-b", "main", origin);
  git(repo, "init", "-b", "main");
  mkdirSync(join(repo, "scripts"));
  writeFileSync(join(repo, "scripts", "worktree-deps.sh"), "echo deps ok\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "base");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "switch", "-q", "-c", "feature");
  writeFileSync(join(repo, "feature.txt"), "feature\n");
  git(repo, "add", "feature.txt");
  git(repo, "commit", "-m", "feature");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "push", "-q", "origin", "HEAD:refs/pull/7/head");
  // main moves on after the branch starts, so the gate must merge it in.
  git(repo, "switch", "-q", "main");
  writeFileSync(join(repo, "base-only.txt"), "base\n");
  git(repo, "add", "base-only.txt");
  git(repo, "commit", "-m", "base moves on");
  git(repo, "push", "-q", "origin", "main");
  git(repo, "switch", "-q", "--detach", head);

  const writePr = (path: string, sha: string, headRepo: string | null) =>
    writeFileSync(
      path,
      JSON.stringify({
        state: "open",
        head: { sha, repo: headRepo === null ? null : { full_name: headRepo } },
        base: { ref: "main", repo: { full_name: repoName } },
      }),
    );
  writePr(files.pr, head, repoName);

  const run = (gate: Gate, extra: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync("bash", [script, "7"], {
      cwd: repo,
      env: { ...env, FIXTURE_GATE: gate, FIXTURE_MOVED_PR: "", ...extra },
      encoding: "utf-8",
      timeout: 30_000,
    });
    return { code: result.status, output: `${result.stdout}${result.stderr}` };
  };
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf-8") : "");
  const worktrees = () => git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0;
  const leftovers = () => readdirSync(runs).flatMap((dir) => readdirSync(join(runs, dir)));
  return { files, head, run, read, writePr, worktrees, leftovers };
}

describe("scripts/local-gate.sh", () => {
  it("runs the gate through heavy-run on the head merged with main and posts success", () => {
    const f = fixture();
    const { code, output } = f.run("pass");
    expect(code, output).toBe(0);
    const heavy = f.read(f.files.heavy);
    expect(heavy).toMatch(/^--no-pause npm run verify\|.*agentbrew-local-gate\.[^|]*\/worktree\|merged=yes$/m);
    const statuses = f.read(f.files.statuses).trim().split("\n");
    expect(statuses).toHaveLength(2);
    expect(statuses[0]).toContain(`statuses/${f.head} -f state=pending -f context=local-gate`);
    expect(statuses[1]).toContain(`statuses/${f.head} -f state=success -f context=local-gate`);
    expect(statuses[1]).toContain("description=Mac: verify: passed; 2 of 24 steps from cache");
    expect(statuses[1]).not.toContain("Timings");
    // The scratch worktree is gone; only the log stays.
    expect(f.worktrees()).toBe(1);
    expect(f.leftovers()).toEqual(["gate.log"]);
    expect(output).not.toContain(token);
  });

  it("posts failure with the failed step when the gate fails", () => {
    const f = fixture();
    const { code, output } = f.run("fail");
    expect(code, output).toBe(1);
    const statuses = f.read(f.files.statuses).trim().split("\n");
    expect(statuses.at(-1)).toContain(`statuses/${f.head} -f state=failure -f context=local-gate`);
    expect(statuses.at(-1)).toContain("description=Mac: verify failed at test-all (rc=1)");
    expect(f.worktrees()).toBe(1);
    expect(output).not.toContain(token);
  });

  it("keeps the result on the tested SHA and exits 3 when the head moves during the run", () => {
    const f = fixture();
    const moved = "b".repeat(40);
    f.writePr(f.files.movedPr, moved, repoName);
    const { code, output } = f.run("pass", { FIXTURE_MOVED_PR: f.files.movedPr });
    expect(code, output).toBe(3);
    expect(output).toContain("head moved");
    const statuses = f.read(f.files.statuses);
    expect(statuses).toContain(`statuses/${f.head} -f state=success`);
    expect(statuses).not.toContain(moved);
    expect(f.worktrees()).toBe(1);
  });

  it.each([
    ["a fork", "stranger/agentbrew"],
    ["a deleted fork", null],
  ])("refuses a PR from %s without running code or posting a status", (_name, headRepo) => {
    const f = fixture();
    f.writePr(f.files.pr, f.head, headRepo);
    const { code, output } = f.run("pass");
    expect(code, output).toBe(2);
    expect(output).toContain("fork code never runs here");
    expect(f.read(f.files.statuses)).toBe("");
    expect(f.read(f.files.heavy)).toBe("");
    expect(f.worktrees()).toBe(1);
  });
});

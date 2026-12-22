import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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
const groups: ChildProcess[] = [];

afterEach(() => {
  for (const child of groups.splice(0)) killGroup(child, "SIGKILL");
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // The group is already gone.
  }
}

async function waitFor(path: string) {
  const deadline = Date.now() + 15_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

type Gate = "pass" | "fail";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ab-local-gate-"));
  scratchRoots.push(root);
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const bin = join(root, "bin");
  const tmp = join(root, "tmp");
  const cache = join(root, "cache");
  // #2105: run folders live outside $TMPDIR, which macOS sweeps at 03:35.
  const runs = join(cache, "agentbrew", "local-gate.noindex");
  for (const dir of [repo, bin, tmp, runs]) mkdirSync(dir, { recursive: true });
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
      `case "$*" in "api --method POST repos/${repoName}/statuses/"*) printf '%s\\n' "$*" >>"$FIXTURE_STATUSES" ;; *) echo "unexpected gh $*" >&2; exit 1 ;; esac`,
      // A slow network call while the run is being stopped.
      'case "$*" in *state=error*) [ -z "$FIXTURE_ERROR_HANG" ] || { : >"$FIXTURE_ERROR_HANG"; sleep 30; } ;; esac',
      "exit 0",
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
      'if [ "${FIXTURE_PAUSED:-0}" = 1 ]; then',
      '  echo "heavy-run: paused: real-time app" >&2',
      '  echo "heavy-run: resumed" >&2',
      "fi",
      "shift",
      'exec "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  writeFileSync(
    join(bin, "npm"),
    [
      "#!/bin/sh",
      '[ "$*" = "run verify" ] || exit 99',
      '[ "${FIXTURE_QUOTED_PAUSE:-0}" != 1 ] || echo "heavy-run: paused: fixture output" >&2',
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
    TMPDIR: tmp,
    XDG_CACHE_HOME: cache,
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
  writeFileSync(
    join(repo, "scripts", "worktree-deps.sh"),
    '[ -z "$FIXTURE_DEPS_HANG" ] || { : >"$FIXTURE_DEPS_HANG"; sleep 30; }\necho deps ok\n',
  );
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

  const run = (gate: Gate, extra: NodeJS.ProcessEnv = {}, args = ["7"]) => {
    const result = spawnSync("bash", [script, ...args], {
      cwd: repo,
      env: { ...env, FIXTURE_GATE: gate, FIXTURE_MOVED_PR: "", ...extra },
      encoding: "utf-8",
      timeout: 30_000,
    });
    return { code: result.status, output: `${result.stdout}${result.stderr}` };
  };
  // Starts a run in its own process group, so a test can stop the whole
  // group the way a harness stops a background task.
  const start = (extra: NodeJS.ProcessEnv = {}) => {
    const child = spawn("bash", [script, "7"], {
      cwd: repo,
      env: { ...env, FIXTURE_GATE: "pass", FIXTURE_MOVED_PR: "", ...extra },
      detached: true,
      stdio: "ignore",
    });
    groups.push(child);
    const closed = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
    return { child, closed };
  };
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf-8") : "");
  const worktrees = () => git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0;
  const leftovers = () => readdirSync(runs).flatMap((dir) => readdirSync(join(runs, dir)));
  return { root, repo, tmp, runs, files, head, run, start, git, read, writePr, worktrees, leftovers };
}

describe("scripts/local-gate.sh", () => {
  it("runs the gate through heavy-run on the head merged with main and posts success", () => {
    const f = fixture();
    const { code, output } = f.run("pass");
    expect(code, output).toBe(0);
    const heavy = f.read(f.files.heavy);
    expect(heavy).toMatch(
      /^--no-pause \/bin\/sh -c exec npm run verify 2>&1\|.*agentbrew-local-gate\.[^|]*\/worktree\|merged=yes$/m,
    );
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

  // #2105: macOS deletes files older than 3 days under $TMPDIR every day at
  // 03:35, and cloned node_modules keep their old dates.
  it("keeps the run folder under the cache folder, not under $TMPDIR", () => {
    const f = fixture();
    const { code, output } = f.run("pass");
    expect(code, output).toBe(0);
    expect(f.read(f.files.heavy)).toContain(`|${f.runs}/agentbrew-local-gate.`);
    expect(readdirSync(f.tmp).filter((name) => name.startsWith("agentbrew-local-gate."))).toEqual([]);
    expect(output).toContain(`local-gate: log: ${f.runs}/agentbrew-local-gate.`);
  });

  it("removes run folders older than 14 days that hold no pid file", () => {
    const f = fixture();
    const old = new Date(Date.now() - 20 * 24 * 3600 * 1000);
    const stale = join(f.runs, "agentbrew-local-gate.stale");
    const busy = join(f.runs, "agentbrew-local-gate.busy");
    const fresh = join(f.runs, "agentbrew-local-gate.fresh");
    for (const dir of [stale, busy, fresh]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "gate.log"), "old log\n");
    }
    writeFileSync(join(busy, "pid"), `${process.pid}\n`);
    for (const dir of [stale, busy]) utimesSync(dir, old, old);
    const { code, output } = f.run("pass");
    expect(code, output).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  it("posts failure with the failed step when the gate fails", () => {
    const f = fixture();
    const { code, output } = f.run("fail", { FIXTURE_QUOTED_PAUSE: "1" });
    expect(code, output).toBe(1);
    expect(output).toContain("heavy-run: paused: fixture output");
    const statuses = f.read(f.files.statuses).trim().split("\n");
    expect(statuses.at(-1)).toContain(`statuses/${f.head} -f state=failure -f context=local-gate`);
    expect(statuses.at(-1)).toContain("description=Mac: verify failed at test-all (rc=1)");
    expect(f.worktrees()).toBe(1);
    expect(output).not.toContain(token);
  });

  it.each(["fail", "pass"] as const)("posts an inconclusive result after a pause even if verify would %s", (gate) => {
    const f = fixture();
    const { code, output } = f.run(gate, { FIXTURE_PAUSED: "1" });
    expect(code, output).toBe(4);
    expect(output).toContain("heavy-run: resumed");
    expect(output).toContain("local-gate: inconclusive");
    const statuses = f.read(f.files.statuses).trim().split("\n");
    expect(statuses).toHaveLength(2);
    expect(statuses[1]).toContain(`statuses/${f.head} -f state=error -f context=local-gate`);
    expect(statuses[1]).toContain("description=Mac: verify inconclusive");
    expect(f.worktrees()).toBe(1);
  });

  it("exits inconclusive in checkout mode without posting a commit status", () => {
    const f = fixture();
    const { code, output } = f.run("fail", { FIXTURE_PAUSED: "1" }, ["--checkout"]);
    expect(code, output).toBe(4);
    expect(output).toContain("heavy-run: resumed");
    expect(output).toContain("--- test-all: FAILED");
    expect(output).toContain("local-gate: inconclusive");
    expect(f.read(f.files.statuses)).toBe("");
    expect(f.read(f.files.heavy)).toMatch(/\|[^|]+\/repo\|merged=no$/m);
    expect(f.worktrees()).toBe(1);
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

  // #2094: stopping a background task stops its whole process group.
  describe("a hard stop of the process group", () => {
    it("removes the worktree and posts error after SIGTERM during the dependency install", async () => {
      const f = fixture();
      const hang = join(f.root, "deps-started");
      const { child, closed } = f.start({ FIXTURE_DEPS_HANG: hang });
      await waitFor(hang);
      expect(f.worktrees()).toBe(2);
      killGroup(child, "SIGTERM");
      expect(await closed).toBe(130);
      expect(f.worktrees()).toBe(1);
      expect(f.read(f.files.statuses)).toContain(`statuses/${f.head} -f state=error -f context=local-gate`);
    });

    it("removes the worktree before the error post, so a SIGKILL after SIGTERM leaves none", async () => {
      const f = fixture();
      const hang = join(f.root, "deps-started");
      const posting = join(f.root, "error-post-started");
      const { child, closed } = f.start({ FIXTURE_DEPS_HANG: hang, FIXTURE_ERROR_HANG: posting });
      await waitFor(hang);
      killGroup(child, "SIGTERM");
      await waitFor(posting);
      killGroup(child, "SIGKILL");
      await closed;
      expect(f.worktrees()).toBe(1);
    });

    it("sweeps the worktree of a run killed with SIGKILL at the start of the next run", async () => {
      const f = fixture();
      const hang = join(f.root, "deps-started");
      const { child, closed } = f.start({ FIXTURE_DEPS_HANG: hang });
      await waitFor(hang);
      killGroup(child, "SIGKILL");
      await closed;
      // No trap survives SIGKILL: the worktree stays until the next run.
      expect(f.worktrees()).toBe(2);
      const { code, output } = f.run("pass");
      expect(code, output).toBe(0);
      expect(output).toContain("removed a stale worktree from a stopped run");
      expect(f.worktrees()).toBe(1);
      // The dead run's pid file goes too, so its folder can age out.
      expect(readdirSync(f.runs).filter((dir) => existsSync(join(f.runs, dir, "pid")))).toEqual([]);
    });

    it.each([
      ["a run that is still alive", `${process.pid}\n`],
      ["a run without a pid file (an older script)", null],
    ])("keeps the worktree of %s", (_name, pid) => {
      const f = fixture();
      const live = join(f.runs, "agentbrew-local-gate.live");
      mkdirSync(live);
      if (pid !== null) writeFileSync(join(live, "pid"), pid);
      f.git(f.repo, "worktree", "add", "--quiet", "--detach", join(live, "worktree"), f.head);
      const { code, output } = f.run("pass");
      expect(code, output).toBe(0);
      expect(output).not.toContain("stale worktree");
      expect(f.worktrees()).toBe(2);
      expect(existsSync(join(live, "worktree"))).toBe(true);
    });
  });
});

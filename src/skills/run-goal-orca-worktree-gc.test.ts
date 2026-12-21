import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// #2472: coordinators remove finished Orca worktrees by themselves, and fail closed.
const script = join(process.cwd(), "skill-plugins", "workflow", "run-goal", "scripts", "orca-worktree-gc.sh");
// Git prints real paths, so the fixture paths must be real too (macOS /var is a link).
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "run-goal-worktree-gc-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const OLD = "2020-01-01T00:00:00Z";
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

const { BASH_ENV: _b, ENV: _e, ...cleanEnv } = gitEnv as Record<string, string | undefined>;

function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", env: { ...gitEnv, ...env } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const bin = join(scratch, "bin");
const origin = join(scratch, "origin.git");
const repo = join(scratch, "repo");
const caller = join(scratch, "caller");
const openFile = join(scratch, "open.json");
const allFile = join(scratch, "all.json");

/** A branch worktree: `commit` adds a commit (dated `date`), `push` publishes it. */
function worktree(name: string, opts: { commit?: string; push?: boolean } = {}) {
  const path = join(scratch, "wt", name);
  git(repo, ["worktree", "add", "-q", "-b", name, path, "origin/main"]);
  if (opts.commit) {
    writeFileSync(join(path, `${name}.txt`), name);
    git(path, ["add", `${name}.txt`]);
    git(path, ["commit", "-q", "-m", name], { GIT_AUTHOR_DATE: opts.commit, GIT_COMMITTER_DATE: opts.commit });
  }
  if (opts.push) git(path, ["push", "-q", "origin", name]);
  return path;
}

type Agent = { worktree: string; state: string };

function agentsFile(agents: Agent[]) {
  const file = join(scratch, "agents.json");
  const rows = agents.map((a, i) => ({
    orcaSessionId: `s${i}`,
    state: a.state,
    worktreeId: `repo-id::${a.worktree}`,
    updatedAt: 1_577_836_800_000,
  }));
  writeFileSync(file, JSON.stringify({ ok: true, result: { agents: rows } }));
  return file;
}

function prs(open: string[], all: { branch: string; sha: string }[] = []) {
  writeFileSync(openFile, JSON.stringify(open.map((headRefName) => ({ headRefName }))));
  writeFileSync(
    allFile,
    JSON.stringify([
      ...open.map((headRefName) => ({ headRefName, headRefOid: "0".repeat(40) })),
      ...all.map((p) => ({ headRefName: p.branch, headRefOid: p.sha })),
    ]),
  );
}

function run(args: string[], env: Record<string, string> = {}, cwd = caller) {
  return spawnSync("bash", [script, "--repo", repo, "--log", join(scratch, "gc.log"), ...args], {
    cwd,
    encoding: "utf-8",
    // The host BASH_ENV re-adds the real gh shim ahead of the fake one.
    env: { ...cleanEnv, PATH: `${bin}:${process.env.PATH}`, ORCA_CLI_COMMAND: "", ...env },
  });
}

const removable = (stdout: string) =>
  stdout
    .split("\n")
    .filter((l) => l.startsWith("would rm"))
    .map((l) => l.split("\t")[1]);

beforeAll(() => {
  mkdirSync(bin, { recursive: true });
  const gh = join(bin, "gh");
  writeFileSync(
    gh,
    `#!/bin/sh
[ -z "$FAKE_GH_FAIL" ] || exit 1
case "$*" in
  *"--state open"*) cat "${openFile}" ;;
  *) cat "${allFile}" ;;
esac
`,
  );
  chmodSync(gh, 0o755);

  git(scratch, ["init", "-q", "--bare", "-b", "main", origin]);
  git(scratch, ["clone", "-q", origin, repo]);
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"], { GIT_AUTHOR_DATE: OLD, GIT_COMMITTER_DATE: OLD });
  git(repo, ["push", "-q", "origin", "HEAD:main"]);
  git(repo, ["fetch", "-q", "origin"]);
  git(repo, ["config", "remote.origin.url", "https://github.com/octo/fixture.git"]);
  git(repo, ["config", `url.${origin}.insteadOf`, "https://github.com/octo/fixture.git"]);
  mkdirSync(caller, { recursive: true });
});

describe("run-goal orca-worktree-gc.sh", () => {
  it("keeps what holds work and removes what holds nothing, in a dry run", () => {
    const unpushed = worktree("unpushed", { commit: OLD });
    const openPr = worktree("open-pr", { commit: OLD, push: true });
    const lock = worktree("lock-only", { commit: OLD, push: true });
    writeFileSync(join(lock, "package-lock.json"), '{"changed":true}\n');
    const dirty = worktree("dirty", { commit: OLD, push: true });
    writeFileSync(join(dirty, "scratch.txt"), "work\n");
    const recent = worktree("recent", { commit: new Date().toISOString(), push: true });
    const working = worktree("working", { commit: OLD, push: true });
    prs(["open-pr"]);
    const agents = agentsFile([
      ...[unpushed, openPr, lock, dirty, recent].map((worktree) => ({ worktree, state: "done" })),
      { worktree: working, state: "working" },
    ]);

    const r = run(["--agents-file", agents, "--verbose"]);
    expect(r.status).toBe(0);
    expect(removable(r.stdout)).toEqual([lock]);
    expect(r.stdout).toMatch(new RegExp(`keep\\t${unpushed}\\tunpushed commits`));
    expect(r.stdout).toMatch(new RegExp(`keep\\t${openPr}\\topen PR`));
    expect(r.stdout).toMatch(new RegExp(`keep\\t${dirty}\\tuncommitted changes`));
    expect(r.stdout).toMatch(new RegExp(`keep\\t${recent}\\tno PR, idle`));
    expect(r.stdout).toMatch(new RegExp(`keep\\t${working}\\tagent working or waiting`));
    expect(r.stdout).toMatch(new RegExp(`keep\\t${repo}\\tmain worktree`));
    for (const p of [unpushed, openPr, lock, dirty, recent, working]) expect(existsSync(p)).toBe(true);
  });

  it("removes a worktree whose PR is merged even when its commit is recent and its branch gone", () => {
    const merged = worktree("merged", { commit: new Date().toISOString() });
    const sha = git(merged, ["rev-parse", "HEAD"]);
    prs([], [{ branch: "merged", sha }]);
    const r = run(["--agents-file", agentsFile([{ worktree: merged, state: "done" }])]);
    expect(removable(r.stdout)).toContain(merged);
  });

  it("with --go removes only the eligible worktree and logs it", () => {
    const gone = worktree("gone-after-go", { commit: OLD, push: true });
    writeFileSync(join(gone, "package-lock.json"), '{"x":1}\n');
    const kept = worktree("kept-after-go", { commit: OLD });
    prs([]);
    const agents = agentsFile([
      { worktree: gone, state: "done" },
      { worktree: kept, state: "done" },
    ]);
    const r = run(["--agents-file", agents, "--go"]);
    expect(r.status).toBe(0);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(kept)).toBe(true);
    expect(r.stdout).toMatch(new RegExp(`^rm\\t${gone}\\t`, "m"));
    expect(readFileSync(join(scratch, "gc.log"), "utf-8")).toContain(`\trm\t${gone}\t`);
  });

  it("removes nothing when the agent list cannot be read", () => {
    const wt = worktree("agents-unreadable", { commit: OLD, push: true });
    prs([]);
    const garbage = join(scratch, "garbage.json");
    writeFileSync(garbage, "not json");
    for (const file of [garbage, join(scratch, "missing.json")]) {
      const r = run(["--agents-file", file, "--go"]);
      expect(r.status).toBe(3);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("agent list unreadable");
    }
    expect(existsSync(wt)).toBe(true);
  });

  it("removes nothing when the PR list cannot be read", () => {
    const wt = worktree("prs-unreadable", { commit: OLD, push: true });
    prs([]);
    const r = run(["--agents-file", agentsFile([{ worktree: wt, state: "done" }]), "--go"], { FAKE_GH_FAIL: "1" });
    expect(r.status).toBe(3);
    expect(r.stdout).not.toMatch(/^rm\t/m);
    expect(r.stderr).toContain("PR list");
    expect(existsSync(wt)).toBe(true);
  });

  it("never removes the worktree the caller stands in", () => {
    const wt = worktree("caller-inside", { commit: OLD, push: true });
    prs([]);
    const r = run(["--agents-file", agentsFile([{ worktree: wt, state: "done" }]), "--verbose"], {}, wt);
    expect(r.stdout).toMatch(new RegExp(`keep\\t${wt}\\tcaller is inside it`));
  });

  it("rejects a call with no repo", () => {
    const r = spawnSync("bash", [script], { encoding: "utf-8" });
    expect(r.status).toBe(2);
  });
});

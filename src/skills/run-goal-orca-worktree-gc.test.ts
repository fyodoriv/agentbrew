import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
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
const ZERO_SHA = "0".repeat(40);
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
const orcaLog = join(scratch, "orca.log");

/** A branch worktree: `commit` adds a commit (dated `commit`), `push` publishes it. */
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

/** An Orca `agent list --json` answer. The main checkout always gets a finished agent, so the list is never empty. */
function agentsFile(agents: Agent[], result: Record<string, unknown> = {}) {
  const file = join(scratch, "agents.json");
  const rows = [...agents, { worktree: repo, state: "done" }].map((a, i) => ({
    orcaSessionId: `s${i}`,
    state: a.state,
    worktreeId: `repo-id::${a.worktree}`,
    updatedAt: 1_577_836_800_000,
  }));
  writeFileSync(file, JSON.stringify({ ok: true, result: { agents: rows, ...result } }));
  return file;
}

type Pr = { branch: string; sha?: string };

function prs(open: Pr[], closed: Pr[] = []) {
  const row = (p: Pr) => ({ headRefName: p.branch, headRefOid: p.sha ?? ZERO_SHA });
  writeFileSync(openFile, JSON.stringify(open.map(row)));
  writeFileSync(allFile, JSON.stringify([...open, ...closed].map(row)));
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

const keepLine = (path: string, why: string) => new RegExp(`keep\\t${path}\\t${why}`);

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

  // A stub of the Orca CLI: it answers `agent list --json` and `worktree rm`, and drains stdin.
  const orca = join(bin, "orca");
  writeFileSync(
    orca,
    `#!/bin/sh
echo "$*" >> "${orcaLog}"
case "$1 $2" in
  "agent list") cat "$FAKE_ORCA_AGENTS" ;;
  "worktree rm")
    cat >/dev/null
    git -C "${repo}" worktree remove --force "\${4#path:}" ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(orca, 0o755);

  git(scratch, ["init", "-q", "--bare", "-b", "main", origin]);
  git(scratch, ["clone", "-q", origin, repo]);
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  writeFileSync(join(repo, "README.md"), "x\n");
  writeFileSync(join(repo, ".gitignore"), ".env.local\nnode_modules/\ndist/\nout/\n");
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
    prs([{ branch: "open-pr" }]);
    const agents = agentsFile([
      ...[unpushed, openPr, lock, dirty, recent].map((worktree) => ({ worktree, state: "done" })),
      { worktree: working, state: "working" },
    ]);

    const r = run(["--agents-file", agents, "--verbose"]);
    expect(r.status).toBe(0);
    expect(removable(r.stdout)).toEqual([lock]);
    expect(r.stdout).toMatch(keepLine(unpushed, "unpushed commits"));
    expect(r.stdout).toMatch(keepLine(openPr, "open PR"));
    expect(r.stdout).toMatch(keepLine(dirty, "uncommitted changes"));
    expect(r.stdout).toMatch(keepLine(recent, "no PR, idle"));
    expect(r.stdout).toMatch(keepLine(working, "agent working or waiting"));
    expect(r.stdout).toMatch(keepLine(repo, "main worktree"));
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

  it("removes nothing when the agent list is truncated, not ok, or empty", () => {
    const wt = worktree("agents-cut", { commit: OLD, push: true });
    prs([]);
    const cases: Record<string, unknown>[] = [
      { ok: true, result: { agents: [{ state: "done", worktreeId: `x::${repo}` }], truncated: true } },
      { ok: false, result: { agents: [{ state: "done", worktreeId: `x::${repo}` }] } },
      { ok: true, result: { agents: [] } },
    ];
    for (const body of cases) {
      const file = join(scratch, "agents-cut.json");
      writeFileSync(file, JSON.stringify(body));
      const r = run(["--agents-file", file, "--go"]);
      expect(r.status).toBe(3);
      expect(r.stdout).toBe("");
    }
    expect(existsSync(wt)).toBe(true);
  });

  it("matches a working agent whose path is a symlink to the worktree", () => {
    const wt = worktree("agent-via-link", { commit: OLD, push: true });
    const link = join(scratch, "link-to-agent-via-link");
    symlinkSync(wt, link);
    prs([]);
    const r = run(["--agents-file", agentsFile([{ worktree: link, state: "working" }]), "--verbose"]);
    expect(r.stdout).toMatch(keepLine(wt, "agent working or waiting"));
    expect(removable(r.stdout)).not.toContain(wt);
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
    expect(r.stdout).toMatch(keepLine(wt, "caller is inside it"));
  });

  it("keeps a detached HEAD at an open PR head, and a renamed branch at one", () => {
    const src = worktree("pr-source", { commit: OLD, push: true });
    const sha = git(src, ["rev-parse", "HEAD"]);
    const detached = join(scratch, "wt", "detached-at-pr");
    git(repo, ["worktree", "add", "-q", "--detach", detached, sha]);
    const renamed = worktree("renamed-locally", { commit: OLD, push: true });
    const renamedSha = git(renamed, ["rev-parse", "HEAD"]);
    prs([
      { branch: "pr-source", sha },
      { branch: "published-name", sha: renamedSha },
    ]);
    const agents = agentsFile([src, detached, renamed].map((worktree) => ({ worktree, state: "done" })));
    const r = run(["--agents-file", agents, "--verbose"]);
    expect(r.stdout).toMatch(keepLine(detached, "detached HEAD"));
    expect(r.stdout).toMatch(keepLine(renamed, "open PR"));
    expect(removable(r.stdout)).not.toContain(detached);
    expect(removable(r.stdout)).not.toContain(renamed);
  });

  it("counts only commits on origin, after origin's deleted branch is pruned", () => {
    const wt = worktree("origin-branch-deleted", { commit: OLD, push: true });
    git(repo, ["push", "-q", "origin", "--delete", "origin-branch-deleted"]);
    prs([]);
    const r = run(["--agents-file", agentsFile([{ worktree: wt, state: "done" }]), "--verbose"]);
    expect(r.stdout).toMatch(keepLine(wt, "unpushed commits"));
  });

  it("keeps a worktree with a rebase in progress", () => {
    const wt = worktree("mid-rebase", { commit: OLD, push: true });
    mkdirSync(join(git(wt, ["rev-parse", "--absolute-git-dir"]), "rebase-merge"));
    prs([]);
    const r = run(["--agents-file", agentsFile([{ worktree: wt, state: "done" }]), "--verbose"]);
    expect(r.stdout).toMatch(keepLine(wt, "git operation in progress \\(rebase-merge\\)"));
  });

  it("keeps an ignored file that is not rebuildable and drops a rebuildable one", () => {
    const secret = worktree("ignored-secret", { commit: OLD, push: true });
    writeFileSync(join(secret, ".env.local"), "TOKEN=placeholder\n");
    const build = worktree("ignored-build", { commit: OLD, push: true });
    mkdirSync(join(build, "node_modules"));
    writeFileSync(join(build, "node_modules", "x.js"), "x\n");
    prs([]);
    const agents = agentsFile([secret, build].map((worktree) => ({ worktree, state: "done" })));
    const r = run(["--agents-file", agents, "--verbose"]);
    expect(r.stdout).toMatch(keepLine(secret, "ignored files present"));
    expect(removable(r.stdout)).toContain(build);
  });

  it("keeps a staged or untracked lockfile change and a nested lockfile", () => {
    const staged = worktree("lock-staged", { commit: OLD, push: true });
    writeFileSync(join(staged, "package-lock.json"), '{"staged":true}\n');
    git(staged, ["add", "package-lock.json"]);
    const nested = worktree("lock-nested", { commit: OLD, push: true });
    mkdirSync(join(nested, "sub"));
    writeFileSync(join(nested, "sub", "package-lock.json"), "{}\n");
    prs([]);
    const agents = agentsFile([staged, nested].map((worktree) => ({ worktree, state: "done" })));
    const r = run(["--agents-file", agents, "--verbose"]);
    expect(r.stdout).toMatch(keepLine(staged, "uncommitted changes"));
    expect(r.stdout).toMatch(keepLine(nested, "uncommitted changes"));
  });

  it("keeps a nested ignored out/ dir and drops a top-level dist/", () => {
    const nested = worktree("ignored-nested-out", { commit: OLD, push: true });
    mkdirSync(join(nested, "reports", "out"), { recursive: true });
    writeFileSync(join(nested, "reports", "out", "result.csv"), "a,b\n");
    const top = worktree("ignored-top-dist", { commit: OLD, push: true });
    mkdirSync(join(top, "dist"));
    writeFileSync(join(top, "dist", "x.js"), "x\n");
    prs([]);
    const agents = agentsFile([nested, top].map((worktree) => ({ worktree, state: "done" })));
    const r = run(["--agents-file", agents, "--verbose"]);
    expect(r.stdout).toMatch(keepLine(nested, "ignored files present"));
    expect(removable(r.stdout)).toContain(top);
  });

  it("warns on a cut all-state PR list and keeps a worktree whose PR it cannot find", () => {
    const unknown = worktree("cut-unknown", { commit: OLD, push: true });
    const known = worktree("cut-known", { commit: OLD, push: true });
    const closed = Array.from({ length: 1000 }, (_, i) => ({ headRefName: `old-${i}`, headRefOid: ZERO_SHA }));
    writeFileSync(openFile, "[]");
    writeFileSync(allFile, JSON.stringify([...closed, { headRefName: "cut-known", headRefOid: ZERO_SHA }]));
    const agents = agentsFile([unknown, known].map((worktree) => ({ worktree, state: "done" })));
    const r = run(["--agents-file", agents, "--verbose"]);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("warning: the PR list");
    expect(r.stdout).toMatch(keepLine(unknown, "PR list cut, PR state unknown"));
    expect(removable(r.stdout)).toContain(known);
  });

  it("removes nothing when the open PR list is at its limit", () => {
    const wt = worktree("open-list-full", { commit: OLD, push: true });
    const open = Array.from({ length: 500 }, (_, i) => ({ headRefName: `open-${i}`, headRefOid: ZERO_SHA }));
    writeFileSync(openFile, JSON.stringify(open));
    writeFileSync(allFile, JSON.stringify(open));
    const r = run(["--agents-file", agentsFile([{ worktree: wt, state: "done" }]), "--go"]);
    expect(r.status).toBe(3);
    expect(r.stdout).not.toMatch(/^rm\t/m);
    expect(r.stderr).toContain("500 or more open PRs");
    expect(existsSync(wt)).toBe(true);
  });

  it("removes nothing when origin cannot be fetched", () => {
    const wt = worktree("fetch-fails", { commit: OLD, push: true });
    prs([]);
    renameSync(origin, `${origin}.away`);
    try {
      const r = run(["--agents-file", agentsFile([{ worktree: wt, state: "done" }]), "--go"]);
      expect(r.status).toBe(3);
      expect(r.stdout).not.toMatch(/^rm\t/m);
      expect(r.stderr).toContain("fetch for");
    } finally {
      renameSync(`${origin}.away`, origin);
    }
    expect(existsSync(wt)).toBe(true);
  });

  it("removes nothing from a repo when an agent points at a worktree the repo does not list", () => {
    const src = worktree("unmapped-src", { commit: OLD, push: true });
    const other = worktree("unmapped-bystander", { commit: OLD, push: true });
    const moved = join(scratch, "moved-unmapped");
    // Git still lists the old path, so the moved checkout is a worktree of this repo that it does not list.
    renameSync(src, moved);
    prs([]);
    const agents = agentsFile([
      { worktree: moved, state: "done" },
      { worktree: other, state: "done" },
    ]);
    const r = run(["--agents-file", agents, "--go"]);
    expect(r.status).toBe(3);
    expect(r.stdout).not.toMatch(/^rm\t/m);
    expect(r.stderr).toContain("is not a worktree of");
    expect(existsSync(other)).toBe(true);
  });

  it("removes through the Orca CLI, reads the agent list from it, and survives a command that reads stdin", () => {
    const a = worktree("orca-a", { commit: OLD, push: true });
    const b = worktree("orca-b", { commit: OLD, push: true });
    prs([]);
    const agents = agentsFile([a, b].map((worktree) => ({ worktree, state: "done" })));
    const r = run(["--go"], { ORCA_CLI_COMMAND: join(bin, "orca"), FAKE_ORCA_AGENTS: agents });
    expect(r.status).toBe(0);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
    const calls = readFileSync(orcaLog, "utf-8");
    expect(calls).toContain("agent list --json");
    expect(calls).toContain(`worktree rm --worktree path:${a} --force`);
    expect(calls).toContain(`worktree rm --worktree path:${b} --force`);
  });

  it("rejects a call with no repo", () => {
    const r = spawnSync("bash", [script], { encoding: "utf-8" });
    expect(r.status).toBe(2);
  });
});

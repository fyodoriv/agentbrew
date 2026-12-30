import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const skillRoot = join(process.cwd(), "skill-plugins", "workflow", "wrap-up");
const openWork = join(skillRoot, "scripts", "open-work.sh");
const scratch = mkdtempSync(join(tmpdir(), "wrap-up-"));
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  OPEN_WORK_NO_GH: "1",
};

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf-8" });
}

/** A clone of a bare remote whose `main` holds one commit. */
function repo(name: string): string {
  const remote = join(scratch, `${name}.git`);
  const work = join(scratch, name);
  git(scratch, "init", "-q", "--bare", "-b", "main", remote);
  git(scratch, "clone", "-q", remote, work);
  git(work, "checkout", "-q", "-b", "main");
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", "a.txt");
  git(work, "commit", "-q", "-m", "init");
  git(work, "push", "-q", "-u", "origin", "main");
  git(work, "remote", "set-head", "origin", "main");
  return work;
}

function run(...repos: string[]) {
  const r = spawnSync("bash", [openWork, ...repos], { env, encoding: "utf-8" });
  return { status: r.status, out: r.stdout };
}

function inventory(work: string, gh: string, gitStub?: string) {
  const bin = mkdtempSync(join(scratch, "tools-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
  if (gitStub) writeFileSync(join(bin, "git"), `#!/bin/sh\n${gitStub}\n`, { mode: 0o755 });
  const child: NodeJS.ProcessEnv = {
    ...env,
    OPEN_WORK_NO_GH: "0",
    OPEN_WORK_NO_FETCH: "1",
    PATH: `${bin}:${env.PATH}`,
  };
  delete child.BASH_ENV;
  delete child.ENV;
  return spawnSync("bash", [openWork, work], { env: child, encoding: "utf8" });
}

describe("wrap-up open-work.sh", () => {
  it("finds the dirty main checkout from a linked path and lists each checkout once", () => {
    const work = repo("linked-main");
    const linked = join(scratch, "linked");
    const alias = join(scratch, "alias");
    git(work, "worktree", "add", "-q", "-b", "topic", linked);
    symlinkSync(linked, alias);
    writeFileSync(join(work, "a.txt"), "changed");
    const result = run(alias);
    expect(result.status).toBe(1);
    expect(result.out).toContain(`${realpathSync(work)} [main]: 0 commit(s) not on main, 1 uncommitted file(s)`);
    writeFileSync(join(linked, "b.txt"), "new");
    expect(run(alias, work, linked).out.match(/1 uncommitted/g)).toHaveLength(2);
  });

  it("reports a unique detached commit from either checkout, including without a remote", () => {
    const work = repo("detached");
    const wt = join(scratch, "review");
    git(work, "worktree", "add", "-q", "--detach", wt);
    expect(run(wt).status).toBe(0);
    writeFileSync(join(wt, "a.txt"), "unsaved");
    expect(run(work).out).toContain("[detached]: 0 commit(s) not on main, 1 uncommitted file(s)");
    expect(run(wt).out).toMatch(/dirty\s+1 uncommitted or untracked file\(s\) on detached HEAD/);
    git(wt, "restore", "a.txt");
    git(wt, "commit", "-q", "--allow-empty", "-m", "local");
    for (const args of [[work], [wt], [work, wt]]) {
      const result = run(...args);
      expect(result.status).toBe(1);
      expect(
        result.out.match(/worktree\s+.*\[detached\]: 1 commit\(s\) not on main, 0 uncommitted file\(s\)/g),
      ).toHaveLength(1);
    }
    const tip = git(wt, "rev-parse", "HEAD").trim();
    expect(inventory(wt, `case "$*" in *"--state merged"*) echo ${tip} ;; esac`).status).toBe(0);
    git(wt, "commit", "-q", "--allow-empty", "-m", "later review");
    const later = git(wt, "rev-parse", "HEAD").trim();
    git(wt, "checkout", "-q", "--detach", tip);
    expect(inventory(work, `case "$*" in *"--state merged"*) echo ${later} ;; esac`).status).toBe(0);
    git(wt, "update-ref", "refs/remotes/other/topic", later);
    expect(run(work).status).toBe(0);
    git(wt, "update-ref", "-d", "refs/remotes/other/topic");
    git(work, "remote", "remove", "origin");
    expect(inventory(wt, "exit 0").stdout).toContain("[detached]: 1 commit(s) not on main");
  });

  it("skips the bare repository behind a linked checkout", () => {
    repo("bare-main");
    const wt = join(scratch, "bare-review");
    git(join(scratch, "bare-main.git"), "worktree", "add", "-q", "--detach", wt);
    const result = inventory(wt, "exit 0");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("runs the PR query against check runs and legacy statuses", () => {
    const expected = {
      red: ["ACTION_REQUIRED", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "STALE", "UNKNOWN", "FAILURE", "ERROR"],
      green: ["SUCCESS", "NEUTRAL", "SKIPPED"],
      pending: ["", "PENDING", "IN_PROGRESS", "QUEUED"],
    };
    const cases = Object.entries(expected).flatMap(([color, words]) =>
      words.flatMap((word) => ["conclusion", "state"].map((key) => ({ color, check: { [key]: word } }))),
    );
    const prs = cases.map(({ check }, i) => ({
      number: i + 1,
      headRefName: "topic",
      title: "change",
      mergeable: "MERGEABLE",
      statusCheckRollup: [check],
    }));
    const result = inventory(
      repo("checks"),
      `case "$*" in
      *statusCheckRollup*) for query do :; done; printf '%s' '${JSON.stringify(prs)}' | jq -r "$query" ;;
    esac`,
    );
    expect(result.status).toBe(1);
    cases.forEach(({ color }, i) => {
      expect(result.stdout).toContain(`#${i + 1} ready, checks ${color}, mergeable`);
    });
  });

  it("reports unknown when a git inventory read or the merged PR lookup fails", () => {
    const work = repo("unreadable");
    const failedReads = ["status", "worktree", "rev-list", "for-each-ref", "stash"].map((command) =>
      inventory(work, "exit 0", `if [ "$3" = ${command} ]; then exit 1; fi\nPATH=\${PATH#*:} exec git "$@"`),
    );
    for (const result of [...failedReads, inventory(work, 'case "$*" in *"--state merged"*) exit 1 ;; esac')]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("unknown");
      expect(result.stdout).not.toContain("  none");
    }
  });

  it("bounds parallel fetches and preserves local refs", () => {
    const result = spawnSync("python3", ["scripts/test-fetch-repos.py", "-v"], { env, encoding: "utf8" });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    console.info(result.stdout.trim());
  });

  it("prints none and exits 0 for a clean, pushed repo", () => {
    const work = repo("clean");
    const r = run(work);
    expect(r.out).toContain("none");
    expect(r.status).toBe(0);
  });

  it("lists dirty files, unpushed commits, and unmerged branches", () => {
    const work = repo("busy");
    git(work, "checkout", "-q", "-b", "feat/x");
    writeFileSync(join(work, "b.txt"), "b\n");
    git(work, "add", "b.txt");
    git(work, "commit", "-q", "-m", "feat: b");
    writeFileSync(join(work, "c.txt"), "c\n");
    const r = run(work);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/dirty\s+1 uncommitted/);
    expect(r.out).toMatch(/unpushed\s+1 commit\(s\) on feat\/x/);
    expect(r.out).toMatch(/branch\s+feat\/x: 1 commit\(s\) not on main/);
  });

  it("skips a branch whose change was squash-merged", () => {
    const work = repo("squashed");
    git(work, "checkout", "-q", "-b", "feat/done");
    writeFileSync(join(work, "d.txt"), "d\n");
    git(work, "add", "d.txt");
    git(work, "commit", "-q", "-m", "feat: d");
    git(work, "push", "-q", "-u", "origin", "feat/done");
    git(work, "checkout", "-q", "main");
    git(work, "merge", "-q", "--squash", "feat/done");
    git(work, "commit", "-q", "-m", "feat: d (#1)");
    git(work, "push", "-q", "origin", "main");
    const r = run(work);
    expect(r.out).not.toContain("feat/done");
    expect(r.status).toBe(0);
  });

  it("skips a squash-merged branch after main changes the same lines", () => {
    // A three-way merge of the branch then conflicts with main's newer lines; its whole diff still matches the squash commit.
    const work = repo("squashed-then-moved");
    git(work, "checkout", "-q", "-b", "feat/done");
    writeFileSync(join(work, "a.txt"), "a\nb\n");
    git(work, "commit", "-qam", "feat: b");
    writeFileSync(join(work, "a.txt"), "a\nb\nc\n");
    git(work, "commit", "-qam", "feat: c");
    git(work, "push", "-q", "-u", "origin", "feat/done");
    git(work, "checkout", "-q", "main");
    git(work, "merge", "-q", "--squash", "feat/done");
    git(work, "commit", "-q", "-m", "feat: b and c (#1)");
    writeFileSync(join(work, "a.txt"), "a\nB\nC\n");
    git(work, "commit", "-qam", "fix: capitals (#2)");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "-b", "feat/open");
    writeFileSync(join(work, "a.txt"), "a\nB\nC\nd\n");
    git(work, "commit", "-qam", "feat: d");
    const r = run(work);
    expect(r.out).not.toContain("feat/done");
    expect(r.out).toContain("feat/open");
    expect(r.status).toBe(1); // feat/open is open work
  });

  it("tags a branch whose lines reached main through other PRs as likely landed", () => {
    // No patch id or merge matches: main got the same lines plus its own edits.
    const work = repo("landed-elsewhere");
    git(work, "checkout", "-q", "-b", "feat/landed");
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    writeFileSync(join(work, "l.txt"), `${lines.join("\n")}\n`);
    git(work, "add", "l.txt");
    git(work, "commit", "-q", "-m", "feat: l");
    git(work, "checkout", "-q", "main");
    writeFileSync(join(work, "l.txt"), `header\n${lines.join("\n")}\nfooter\n`);
    git(work, "add", "l.txt");
    git(work, "commit", "-q", "-m", "feat: l with more (#2)");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "-b", "feat/open");
    writeFileSync(join(work, "o.txt"), "o\n");
    git(work, "add", "o.txt");
    git(work, "commit", "-q", "-m", "feat: o");
    git(work, "checkout", "-q", "main");
    const r = run(work);
    expect(r.out).toMatch(
      /branch\s+feat\/landed: 1 commit\(s\) not on main, likely landed \(100% of its added lines are on main\): look, then delete it/,
    );
    expect(r.out).toMatch(/branch\s+feat\/open: 1 commit\(s\) not on main\n/);
  });

  it("never tags a refactor of lines main already had, and never runs a file name", () => {
    const work = repo("refactor-only");
    writeFileSync(join(work, "r.txt"), `${Array.from({ length: 10 }, (_, i) => `r ${i}`).join("\n")}\n`);
    git(work, "add", "r.txt");
    git(work, "commit", "-q", "-m", "feat: r");
    git(work, "push", "-q", "origin", "main");
    git(work, "checkout", "-q", "-b", "refactor/move");
    writeFileSync(join(work, "r.txt"), `${Array.from({ length: 10 }, (_, i) => `  r ${9 - i}`).join("\n")}\n`);
    git(work, "commit", "-qam", "refactor: reverse and indent");
    git(work, "checkout", "-q", "-b", "fix/odd-name", "main");
    writeFileSync(join(work, "q$(touch${IFS}PWNED)'.txt"), "odd\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "fix: odd name");
    git(work, "checkout", "-q", "main");
    const r = run(work);
    expect(r.out).toMatch(/branch\s+refactor\/move: 1 commit\(s\) not on main\n/);
    expect(r.out).toMatch(/branch\s+fix\/odd-name: 1 commit\(s\) not on main\n/);
    expect(r.out).not.toContain("likely landed");
    expect(existsSync(join(work, "PWNED")) || existsSync(join(scratch, "PWNED"))).toBe(false);
  });

  it("never tags a branch with unpushed commits as likely landed", () => {
    const work = repo("pushed-then-more");
    git(work, "checkout", "-q", "-b", "feat/pushed");
    const z = `${Array.from({ length: 10 }, (_, i) => `z ${i}`).join("\n")}\n`;
    writeFileSync(join(work, "z.txt"), z);
    git(work, "add", "z.txt");
    git(work, "commit", "-q", "-m", "feat: z");
    git(work, "push", "-q", "-u", "origin", "feat/pushed");
    writeFileSync(join(work, "w.txt"), "new work\n");
    git(work, "add", "w.txt");
    git(work, "commit", "-q", "-m", "feat: w");
    git(work, "checkout", "-q", "main");
    writeFileSync(join(work, "z.txt"), `${z}footer\n`);
    git(work, "add", "z.txt");
    git(work, "commit", "-q", "-m", "feat: z (#6)");
    git(work, "push", "-q", "origin", "main");
    const r = run(work);
    expect(r.out).toMatch(/branch\s+feat\/pushed: 2 commit\(s\) not on main\n/);
    expect(r.out).not.toContain("likely landed");
  });

  it("never tags a branch that only deletes lines as likely landed", () => {
    const work = repo("delete-only");
    git(work, "checkout", "-q", "-b", "chore/rm");
    git(work, "rm", "-q", "a.txt");
    git(work, "commit", "-q", "-m", "chore: rm a");
    git(work, "checkout", "-q", "main");
    const r = run(work);
    expect(r.out).toMatch(/branch\s+chore\/rm: 1 commit\(s\) not on main/);
    expect(r.out).not.toContain("likely landed");
  });

  it("lists a squash-merged branch again after main reverts it", () => {
    const work = repo("squashed-then-reverted");
    git(work, "checkout", "-q", "-b", "feat/undone");
    writeFileSync(join(work, "u.txt"), "u\n");
    git(work, "add", "u.txt");
    git(work, "commit", "-q", "-m", "feat: u");
    git(work, "push", "-q", "-u", "origin", "feat/undone");
    git(work, "checkout", "-q", "main");
    git(work, "merge", "-q", "--squash", "feat/undone");
    git(work, "commit", "-q", "-m", "feat: u (#1)");
    git(work, "revert", "--no-edit", "HEAD");
    git(work, "push", "-q", "origin", "main");
    const r = run(work);
    expect(r.out).toContain("feat/undone");
  });

  it("skips a branch whose tip is a merged PR's head, even when its squash carried a conflict fix", () => {
    const work = repo("merged-pr-head");
    git(work, "checkout", "-q", "-b", "feat/fixed-up");
    writeFileSync(join(work, "a.txt"), "a\nb\n");
    git(work, "commit", "-qam", "feat: b");
    git(work, "push", "-q", "-u", "origin", "feat/fixed-up");
    git(work, "checkout", "-q", "main");
    writeFileSync(join(work, "a.txt"), "a\nB (merged with a conflict fix)\n");
    git(work, "commit", "-qam", "feat: b (#1)");
    git(work, "push", "-q", "origin", "main");
    const tip = git(work, "rev-parse", "feat/fixed-up").trim();
    const bin = join(scratch, "bin-merged");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$*" in *"--state merged"*) echo ${tip} ;; esac\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const ghEnv: NodeJS.ProcessEnv = { ...env, OPEN_WORK_NO_GH: "0", PATH: `${bin}:${process.env.PATH}` };
    delete ghEnv.BASH_ENV;
    delete ghEnv.ENV;
    expect(run(work).out).toContain("feat/fixed-up"); // without gh: no patch id matches, so it is listed
    const out = spawnSync("bash", [openWork, work], { env: ghEnv, encoding: "utf-8" }).stdout;
    expect(out).not.toContain("feat/fixed-up");
  });

  it("skips a clean worktree whose branch was squash-merged, and lists one with uncommitted files", () => {
    const work = repo("shipped-trees");
    const done = join(scratch, "shipped-trees-done");
    const dirty = join(scratch, "shipped-trees-dirty");
    for (const [wt, b] of [
      [done, "feat/done-wt"],
      [dirty, "feat/dirty-wt"],
    ]) {
      git(work, "worktree", "add", "-q", "-b", b, wt, "main");
      writeFileSync(join(wt, `${b.replaceAll("/", "-")}.txt`), "x\n");
      git(wt, "add", ".");
      git(wt, "commit", "-q", "-m", `feat: ${b}`);
      git(work, "merge", "-q", "--squash", b);
      git(work, "commit", "-q", "-m", `feat: ${b} (#1)`);
    }
    git(work, "push", "-q", "origin", "main");
    writeFileSync(join(dirty, "left.txt"), "left\n");
    const r = run(work);
    expect(r.out).not.toContain("feat/done-wt");
    expect(r.out).toMatch(/worktree\s+.*\[feat\/dirty-wt\]: 1 commit\(s\) not on main, 1 uncommitted file\(s\)/);
    expect(r.out.match(/\[feat\/dirty-wt\]/g)).toHaveLength(1); // the last worktree is listed once
  });

  it("asks the remote for its default branch when origin/HEAD is not set", () => {
    const work = repo("trunk");
    git(work, "checkout", "-q", "-b", "trunk");
    git(work, "push", "-q", "-u", "origin", "trunk");
    git(join(scratch, "trunk.git"), "symbolic-ref", "HEAD", "refs/heads/trunk");
    git(work, "remote", "set-head", "origin", "-d");
    git(work, "checkout", "-q", "-b", "feat/y");
    writeFileSync(join(work, "y.txt"), "y\n");
    git(work, "add", "y.txt");
    git(work, "commit", "-q", "-m", "feat: y");
    expect(run(work).out).toMatch(/branch\s+feat\/y: 1 commit\(s\) not on trunk/);
  });

  it("flags secrets and private data as do-not-stage, never prints contents, and spares .env.example", () => {
    const work = repo("risky");
    const canary = "CANARY-SECRET-5531";
    writeFileSync(join(work, ".env"), `TOKEN=${canary}\n`);
    writeFileSync(join(work, ".env.example"), "TOKEN=\n");
    mkdirSync(join(work, "private"));
    writeFileSync(join(work, "private", "rows.csv"), `${canary}\n`);
    const r = run(work);
    expect(r.out).toMatch(/do-not-stage\s+\.env$/m);
    expect(r.out).toMatch(/do-not-stage\s+private\/rows\.csv/);
    expect(r.out).not.toMatch(/do-not-stage\s+\.env\.example/);
    expect(r.out).not.toContain(canary);
  });

  it("does not flag a tracked file that a gitignore lists, such as TASKS.md", () => {
    const work = repo("tracked-ignored");
    writeFileSync(join(work, "TASKS.md"), "# Tasks\n");
    git(work, "add", "-f", "TASKS.md");
    git(work, "commit", "-q", "-m", "docs: tasks");
    writeFileSync(join(work, ".gitignore"), "TASKS.md\n");
    git(work, "add", ".gitignore");
    git(work, "commit", "-q", "-m", "chore: ignore");
    git(work, "push", "-q", "origin", "main");
    expect(run(work).out).not.toContain("do-not-stage");
  });

  it("lists extra worktrees with commits, and skips data and bot branches", () => {
    const work = repo("trees");
    const wt = join(scratch, "trees-wt");
    git(work, "worktree", "add", "-q", "-b", "feat/wt", wt);
    writeFileSync(join(wt, "w.txt"), "w\n");
    git(wt, "add", "w.txt");
    git(wt, "commit", "-q", "-m", "feat: w");
    for (const b of ["tasks-claims", "dependabot/npm/foo"]) {
      git(work, "checkout", "-q", "-b", b, "main");
      writeFileSync(join(work, `${b.replaceAll("/", "-")}.txt`), "x\n");
      git(work, "add", ".");
      git(work, "commit", "-q", "-m", "data");
    }
    git(work, "checkout", "-q", "main");
    const r = run(work);
    expect(r.out).toMatch(/worktree\s+\S*trees-wt \[feat\/wt\]: 1 commit\(s\) not on main/);
    expect(r.out).not.toContain("tasks-claims");
    expect(r.out).not.toContain("dependabot/");
  });

  it("finds every seeded situation of unfinished work (recall metric)", () => {
    const work = repo("all");
    const wt = join(scratch, "all-wt");
    git(work, "worktree", "add", "-q", "-b", "feat/wt", wt);
    writeFileSync(join(wt, "w.txt"), "w\n");
    git(wt, "add", "w.txt");
    git(wt, "commit", "-q", "-m", "feat: w");
    git(work, "checkout", "-q", "-b", "feat/local");
    writeFileSync(join(work, "l.txt"), "l\n");
    git(work, "add", "l.txt");
    git(work, "commit", "-q", "-m", "feat: l");
    writeFileSync(join(work, "a.txt"), "stashed\n");
    git(work, "stash", "push", "-q", "-m", "wip");
    writeFileSync(join(work, "a.txt"), "dirty\n");
    writeFileSync(join(work, "notes.txt"), "n\n");
    writeFileSync(join(work, ".env"), "TOKEN=x\n");
    const bin = join(scratch, "bin-all");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      "#!/bin/sh\ncase \"$*\" in *reviews*) echo '[]'; exit 0 ;; esac\nprintf '7\\tdraft\\tfeat/draft\\tMERGEABLE\\tgreen\\tParked\\n8\\tready\\tfeat/open\\tMERGEABLE\\tred\\tReady\\n'\n",
    );
    chmodSync(join(bin, "gh"), 0o755);
    const ghEnv: NodeJS.ProcessEnv = { ...env, OPEN_WORK_NO_GH: "0", PATH: `${bin}:${process.env.PATH}` };
    // A BASH_ENV startup file can put another `gh` ahead of the fake one on PATH.
    delete ghEnv.BASH_ENV;
    delete ghEnv.ENV;
    const out = spawnSync("bash", [openWork, work], { env: ghEnv, encoding: "utf-8" }).stdout;
    const seen = {
      "dirty tracked": /dirty\s+3 uncommitted/.test(out),
      untracked: /dirty\s+3 uncommitted/.test(out),
      unpushed: /unpushed\s+1 commit\(s\) on feat\/local/.test(out),
      branch: /branch\s+feat\/local: 1 commit/.test(out),
      worktree: /worktree\s+\S*all-wt \[feat\/wt\]/.test(out),
      stash: /stash\s+1 stash/.test(out),
      pr: /pr\s+#8 ready, checks red/.test(out),
      "draft pr": /pr\s+#7 draft, checks green/.test(out),
      "do-not-stage": /do-not-stage\s+\.env$/m.test(out),
    };
    const found = Object.values(seen).filter(Boolean).length;
    console.log(`open-work recall: ${found}/${Object.keys(seen).length}`);
    expect(seen, out).toEqual(Object.fromEntries(Object.keys(seen).map((k) => [k, true])));
  });

  it("flags comments and review bodies by others after the author's last reply (#559)", () => {
    const work = repo("replies");
    const bin = join(scratch, "bin-replies");
    mkdirSync(bin);
    const prs = [
      {
        number: 9,
        author: { login: "me" },
        comments: [
          {
            author: { login: "alice" },
            createdAt: "2026-10-01T00:00:00Z",
            url: "https://x.example.com/c1",
            body: "old q",
          },
          {
            author: { login: "me" },
            createdAt: "2026-10-02T00:00:00Z",
            url: "https://x.example.com/c2",
            body: "answered",
          },
          {
            author: { login: "bob" },
            createdAt: "2026-10-03T00:00:00Z",
            url: "https://x.example.com/c3",
            body: "new q",
          },
          {
            author: { login: "github-actions" },
            createdAt: "2026-10-04T00:00:00Z",
            url: "https://x.example.com/c4",
            body: "ci",
          },
          {
            author: { login: "carol" },
            createdAt: "2026-10-04T00:00:00Z",
            url: "https://x.example.com/c5",
            body: "LGTM-NOISE",
          },
        ],
        reviews: [
          {
            author: { login: "rabbit" },
            submittedAt: "2026-10-05T00:00:00Z",
            body: "Nitpick: outside\ndiff range",
            state: "COMMENTED",
          },
          { author: { login: "dave" }, submittedAt: "2026-10-05T00:00:00Z", body: "", state: "APPROVED" },
          { author: { login: "erin" }, submittedAt: "2026-10-05T00:00:00Z", body: "NOISE only", state: "COMMENTED" },
        ],
      },
    ];
    writeFileSync(join(bin, "prs.json"), JSON.stringify(prs));
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncase "$*" in *reviews*) cat "${join(bin, "prs.json")}" ;; esac\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const ghEnv: NodeJS.ProcessEnv = {
      ...env,
      OPEN_WORK_NO_GH: "0",
      OPEN_WORK_IGNORE_BODIES: "NOISE",
      PATH: `${bin}:${process.env.PATH}`,
    };
    delete ghEnv.BASH_ENV;
    delete ghEnv.ENV;
    const r = spawnSync("bash", [openWork, work], { env: ghEnv, encoding: "utf-8" });
    expect(r.stdout).toMatch(/reply\s+#9 comment by bob https:\/\/x\.example\.com\/c3/);
    // A review has no link. Its line ends at the author: no part of the text.
    expect(r.stdout).toMatch(/reply\s+#9 review by rabbit$/m);
    expect(r.stdout).not.toContain("Nitpick");
    expect(r.stdout).not.toContain("erin");
    expect(r.stdout).not.toContain("alice");
    expect(r.stdout).not.toContain("github-actions");
    expect(r.stdout).not.toContain("carol");
    expect(r.stdout).not.toContain("dave");
    expect(r.stdout).not.toContain("new q");
    expect(r.status).toBe(1);
  });

  it("exits 2 for a path that is not a git checkout", () => {
    expect(run(scratch).status).toBe(2);
  });

  it("stays bash 3.2 safe (no lowercase or uppercase expansions)", () => {
    expect(readFileSync(openWork, "utf-8")).not.toMatch(/\$\{\w+(,,|\^\^)\}/);
  });
});

type FetchCase = "W01" | "W02" | "W03" | "W04";
type Checkout = "first" | "second";
type FetchPhase = "setup" | "git-setup" | "routing" | "caller" | "readback";
const fetchArgs = [
  "fetch",
  "--quiet",
  "--prune",
  "--no-tags",
  "--no-prune-tags",
  "--no-write-fetch-head",
  "--no-recurse-submodules",
  "--refmap=",
  "origin",
  "+refs/heads/*:refs/remotes/origin/*",
] as const;
interface FetchReceipt {
  id: FetchCase;
  exit: number;
  fetches: [Checkout, ...typeof fetchArgs][];
  visited: Checkout[];
  stale: Checkout[];
  localFallback: Checkout[];
  lsRemote: number;
  rejectedPlain: boolean;
  offFixture: number;
}

function receiptDecision(samples: readonly unknown[], id: FetchCase): string {
  if (samples.length === 0) return "missing";
  if (samples.length !== 1) return "duplicate";
  const item = samples[0] as Partial<FetchReceipt> | null;
  const checkouts = (value: unknown): boolean =>
    Array.isArray(value) && value.every((entry: unknown) => entry === "first" || entry === "second");
  const counter = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (
    !item ||
    item.id !== id ||
    ![0, 1, 2].includes(item.exit ?? -1) ||
    !Array.isArray(item.fetches) ||
    !item.fetches.every(
      (fetch: unknown) =>
        Array.isArray(fetch) &&
        fetch.length === fetchArgs.length + 1 &&
        checkouts(fetch.slice(0, 1)) &&
        fetch.slice(1).join(" ") === fetchArgs.join(" "),
    ) ||
    !checkouts(item.visited) ||
    !checkouts(item.stale) ||
    !checkouts(item.localFallback) ||
    !counter(item.lsRemote) ||
    !counter(item.offFixture) ||
    typeof item.rejectedPlain !== "boolean"
  )
    return "malformed";
  return item.offFixture === 0 ? "accepted" : "off-fixture";
}

/**
 * Resolves when the child exits, with its status. No clock per command: a busy machine only makes
 * the wait longer. The test's own limit aborts `signal`, which kills a child that never ends.
 */
function exited(
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; maxBuffer?: number },
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: "utf8", killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ status: Number(error?.code ?? 0), stdout, stderr });
    });
  });
}

async function observeFetchCaller(
  id: FetchCase,
  signal: AbortSignal,
  enter: (phase: FetchPhase) => void,
): Promise<FetchReceipt> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "wrap-fetch-"));
  try {
    const first = join(root, "first");
    const second = join(root, "second");
    const plain = join(root, "plain");
    const bin = join(root, "bin");
    const home = join(root, "home");
    const template = join(root, "empty-template");
    const trace = join(root, "trace");
    for (const dir of [plain, bin, home, template]) mkdirSync(dir);
    const fixtureEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: home,
      TMPDIR: root,
      LC_ALL: "C",
      OPEN_WORK_NO_GH: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TEMPLATE_DIR: template,
      GIT_CEILING_DIRECTORIES: root,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "protocol.allow",
      GIT_CONFIG_VALUE_0: "never",
      GIT_CONFIG_KEY_1: "protocol.file.allow",
      GIT_CONFIG_VALUE_1: "always",
      GIT_CONFIG_KEY_2: "core.hooksPath",
      GIT_CONFIG_VALUE_2: "/dev/null",
    };
    enter("git-setup");
    /** The output of a setup command that must succeed. */
    const output = async (file: string, args: string[], cwd: string, childEnv: NodeJS.ProcessEnv = fixtureEnv) => {
      const done = await exited(file, args, { cwd, env: childEnv, signal, maxBuffer: 64 * 1024 });
      if (done.status !== 0) throw new Error(`fixture command exited ${done.status}: ${done.stderr}`);
      return done.stdout.trim();
    };
    const realGit = await output("/bin/bash", ["-c", "command -v git"], root);
    if (!realGit.startsWith("/")) throw new Error("fixture Git unavailable");
    const git = (cwd: string, ...args: string[]) => output(realGit, args, cwd);
    for (const checkout of [first, second]) {
      const origin = checkout + ".git";
      await git(root, "init", "-q", "--bare", "-b", "main", origin);
      await git(root, "clone", "-q", origin, checkout);
      await git(checkout, "symbolic-ref", "HEAD", "refs/heads/main");
      await git(checkout, "commit", "-q", "--allow-empty", "-m", "fixture");
      await git(checkout, "push", "-q", "-u", "origin", "main");
      await git(checkout, "remote", "set-head", "origin", "main");
      if (id === "W02") await git(checkout, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
      if (
        (await git(checkout, "status", "--porcelain")) !== "" ||
        (await git(checkout, "rev-parse", "HEAD")) !== (await git(checkout, "rev-parse", "refs/remotes/origin/main"))
      ) {
        throw new Error("fixture checkout not clean and pushed");
      }
    }
    const plainProbe = await exited(realGit, ["-C", plain, "rev-parse", "--show-toplevel"], {
      cwd: root,
      env: fixtureEnv,
      signal,
    });
    if (plainProbe.status !== 128) throw new Error("fixture noncheckout not isolated");

    writeFileSync(trace, "");
    const deny = '#!/bin/bash\nprintf "off-fixture\\n" >> "$FETCH_TRACE"\nexit 97\n';
    for (const command of ["gh", "ssh", "curl", "git-remote-http", "git-remote-https"]) {
      writeFileSync(join(bin, command), deny, { mode: 0o700 });
    }
    writeFileSync(
      join(bin, "git"),
      `#!/bin/bash
reject() { printf 'off-fixture\\n' >> "$FETCH_TRACE"; exit 97; }
event() { printf '%s:%s\\n' "$1" "$label" >> "$FETCH_TRACE"; }
[ "$#" -ge 3 ] && [ "$1" = -C ] || reject
case "$2" in
  "$FETCH_FIRST") label=first ;;
  "$FETCH_SECOND") label=second ;;
  "$FETCH_PLAIN")
    [ "$#" = 4 ] && [ "$3" = rev-parse ] && [ "$4" = --show-toplevel ] || reject
    exec "$FETCH_REAL_GIT" "$@" ;;
  *) reject ;;
esac
case "$3" in
  config)
    case "\${*:4}" in
      '--get core.sshCommand'|'--get-all remote.origin.fetch') ;;
      *) reject ;;
    esac ;;
  fetch)
    [ "\${*:3}" = '${fetchArgs.join(" ")}' ] || reject
    event fetch
    if [ "$FETCH_CASE" = W03 ] && [ "$label" = first ]; then exit 1; fi
    exit 0 ;;
  ls-remote)
    event ls-remote
    reject ;;
  rev-parse)
    case "\${*:4}" in
      --show-toplevel|--git-common-dir) ;;
      '-q --verify refs/remotes/origin/main') event origin-main ;;
      *) reject ;;
    esac ;;
  branch) [ "$#" = 4 ] && [ "$4" = --show-current ] || reject; event branch ;;
  symbolic-ref) [ "\${*:4}" = '-q --short refs/remotes/origin/HEAD' ] || reject ;;
  status) case "\${*:4}" in --porcelain|'--porcelain --untracked-files=all') ;; *) reject ;; esac ;;
  stash) [ "\${*:4}" = list ] || reject ;;
  rev-list) [ "\${*:4}" = '--count origin/main..main' ] || reject ;;
  log) [ "\${*:4}" = '-p --no-merges --format=commit %H -n 1000 origin/main' ] || reject ;;
  patch-id) [ "\${*:4}" = --stable ] || reject ;;
  for-each-ref) [ "\${*:4}" = '--format=%(refname:short) refs/heads' ] || reject ;;
  worktree) [ "\${*:4}" = 'list --porcelain' ] || reject ;;
  *) reject ;;
esac
exec "$FETCH_REAL_GIT" "$@"
`,
      { mode: 0o700 },
    );

    const runEnv = {
      ...fixtureEnv,
      PATH: `${bin}:${fixtureEnv.PATH}`,
      OPEN_WORK_NO_FETCH: id === "W02" ? "1" : "0",
      FETCH_FIRST: first,
      FETCH_SECOND: second,
      FETCH_PLAIN: plain,
      FETCH_TRACE: trace,
      FETCH_CASE: id,
      FETCH_REAL_GIT: realGit,
    };
    enter("routing");
    const commands = ["git", "gh", "ssh", "curl"];
    const routed = await output(
      "/bin/bash",
      ["-c", 'for cmd do command -v "$cmd" || exit; done', "fixture", ...commands],
      root,
      runEnv,
    );
    const resolved = routed.split("\n");
    if (resolved.some((path, index) => path !== join(bin, commands[index])) || resolved.length !== commands.length) {
      throw new Error("fixture command routing mismatch");
    }
    enter("caller");
    const run = await exited("/bin/bash", [openWork, ...(id === "W04" ? [plain, second] : [first, second])], {
      cwd: root,
      env: runEnv,
      signal,
      maxBuffer: 64 * 1024,
    });
    enter("readback");
    const events = readFileSync(trace, "utf8").trim().split("\n");
    const visited: Checkout[] = [];
    const stale: Checkout[] = [];
    let checkout: Checkout | undefined;
    for (const line of run.stdout.split("\n")) {
      if (line === first || line === second) {
        checkout = line === first ? "first" : "second";
        visited.push(checkout);
      }
      if (checkout && /^ {2}unknown\s+git fetch failed; results may be stale$/.test(line)) stale.push(checkout);
    }
    const localFallback = (["first", "second"] as const).filter(
      (name) =>
        events.includes(`origin-main:${name}`) &&
        events.indexOf(`branch:${name}`) > events.indexOf(`origin-main:${name}`),
    );
    const fetches: FetchReceipt["fetches"] = [];
    for (const event of events) {
      if (event === "fetch:first" || event === "fetch:second") {
        fetches.push([event === "fetch:first" ? "first" : "second", ...fetchArgs]);
      }
    }
    return {
      id,
      exit: run.status,
      fetches: fetches.sort(([a], [b]) => a.localeCompare(b)),
      visited,
      stale,
      localFallback,
      lsRemote: events.filter((event) => event.startsWith("ls-remote:")).length,
      rejectedPlain: run.stderr.split("\n").includes(`open-work: not a git checkout: ${plain}`),
      offFixture: events.filter((event) => event === "off-fixture").length,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("fetch caller receipt calibration", () => {
  const sample: FetchReceipt = {
    id: "W01",
    exit: 0,
    fetches: [],
    visited: [],
    stale: [],
    localFallback: [],
    lsRemote: 0,
    rejectedPlain: false,
    offFixture: 0,
  };
  it.each([
    ["missing", []],
    ["duplicate", [sample, sample]],
    ["malformed", [{ ...sample, fetches: [["first", "unexpected"]] }]],
    ["off-fixture", [{ ...sample, offFixture: 1 }]],
  ] as const)("rejects %s evidence", (decision, samples) => {
    expect(receiptDecision(samples, "W01")).toBe(decision);
  });
});

describe("registered fetch caller observations", () => {
  it.for([
    { id: "W01", exit: 0, attempted: ["first", "second"], visited: ["first", "second"], stale: [] },
    { id: "W02", exit: 0, attempted: [], visited: ["first", "second"], stale: [] },
    { id: "W03", exit: 1, attempted: ["first", "second"], visited: ["first", "second"], stale: ["first"] },
    { id: "W04", exit: 2, attempted: ["second"], visited: ["second"], stale: [] },
  ] as const)(
    "$id observes the real wrap-up caller",
    { timeout: 60_000 },
    async ({ id, exit, attempted, visited, stale }, { signal }) => {
      let receipt: FetchReceipt;
      let phase: FetchPhase = "setup";
      try {
        receipt = await observeFetchCaller(id, signal, (next) => {
          phase = next;
        });
      } catch {
        const reason = signal.aborted ? "timeout" : "failed";
        console.info(`FETCH_CALLER_OBSERVATION ${JSON.stringify({ id, status: "inconclusive", phase, reason })}`);
        throw new Error(`${id} fixture did not complete (${phase}: ${reason})`);
      }
      console.info(`FETCH_CALLER_OBSERVATION ${JSON.stringify(receipt)}`);
      expect(receiptDecision([receipt], id)).toBe("accepted");
      expect(receipt).toEqual({
        id,
        exit,
        visited,
        stale,
        fetches: attempted.map((name) => [name, ...fetchArgs]),
        localFallback: id === "W02" ? ["first", "second"] : [],
        lsRemote: 0,
        rejectedPlain: id === "W04",
        offFixture: 0,
      });
    },
  );
});

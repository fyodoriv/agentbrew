import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(process.cwd(), "skill-plugins", "workflow", "watch-issues", "scripts", "watch-pass.sh");

const TASKS = `# Tasks

## P1

- [ ] Fix the sync crash
  - **ID**: fix-sync-crash

- [ ] Wait a week
  - **ID**: wait-a-week
  - **Blocked**: needs-time — measure later

- [ ] Someone has this (@claude)
  - **ID**: claimed-one

## P2

- [ ] Add a flag
  - **ID**: add-flag

- [ ] Needs the crash fix first
  - **ID**: after-crash
  - **Blocked by**: fix-sync-crash

- [ ] Task without an id

## P3

- [ ] Nice to have
  - **ID**: nice-to-have
`;

const ISSUES = [
  { number: 12, title: "sync crashes", author: { login: "someone" } },
  { number: 13, title: "my own bug", author: { login: "me" } },
];

const OLD = "2020-01-01T00:00:00Z";
interface Pr {
  number: number;
  title: string;
  headRefName: string;
  headRefOid?: string;
  isDraft?: boolean;
  mergeable?: string;
  statusCheckRollup?: object[];
  updatedAt?: string;
  labels?: { name: string }[];
}
const pr = (p: Pr) => ({
  headRefOid: "abcdef1234",
  isDraft: false,
  mergeable: "MERGEABLE",
  statusCheckRollup: [],
  updatedAt: OLD,
  ...p,
});
const PRS = [
  pr({ number: 7, title: "red one", headRefName: "fix/a", statusCheckRollup: [{ conclusion: "FAILURE" }] }),
  pr({ number: 8, title: "clean one", headRefName: "fix/b", statusCheckRollup: [{ conclusion: "SUCCESS" }] }),
  pr({ number: 9, title: "merge me", headRefName: "fix/c", mergeable: "CONFLICTING" }),
  pr({ number: 10, title: "timed out", headRefName: "fix/d", statusCheckRollup: [{ conclusion: "TIMED_OUT" }] }),
  pr({ number: 11, title: "still running", headRefName: "fix/e", statusCheckRollup: [{ state: "PENDING" }] }),
  pr({
    number: 14,
    title: "draft red",
    headRefName: "fix/f",
    isDraft: true,
    statusCheckRollup: [{ conclusion: "FAILURE" }],
  }),
  pr({ number: 15, title: "busy red", headRefName: "busy-branch", statusCheckRollup: [{ conclusion: "FAILURE" }] }),
  pr({ number: 16, title: "status error", headRefName: "fix/g", statusCheckRollup: [{ state: "ERROR" }] }),
  pr({
    number: 17,
    title: "just pushed",
    headRefName: "fix/h",
    updatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    mergeable: "CONFLICTING",
  }),
];

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, env: gitEnv(), stdio: "ignore" });
}

/** A clone whose origin/main has TASKS.md. Its origin is a GitHub URL rewritten to the local bare repo, so nothing touches the network. */
function fixtureRepo(
  root: string,
  url = "git@github.com:acme/demo.git",
  options: { name?: string; tasks?: string | null; agentfile?: string } = {},
): string {
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  if (options.agentfile) {
    writeFileSync(join(seed, "Agentfile.yaml"), options.agentfile);
    git(seed, "add", "Agentfile.yaml");
  }
  if (options.tasks !== null) {
    writeFileSync(join(seed, "TASKS.md"), options.tasks ?? TASKS);
    git(seed, "add", "TASKS.md");
  }
  git(seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "seed");
  git(seed, "branch", "busy-branch");
  const bare = join(root, "origin.git");
  git(root, "clone", "-q", "--bare", seed, bare);
  const repo = join(root, options.name ?? "demo");
  git(root, "clone", "-q", bare, repo);
  git(repo, "worktree", "add", "-q", join(root, "busy"), "origin/busy-branch", "-b", "busy-branch");
  git(repo, "remote", "set-url", "origin", url);
  git(repo, "config", `url.${bare}.insteadOf`, url);
  return repo;
}

/** A fake gh that prints raw JSON and applies the caller's --jq filter with the real jq. */
function fakeGh(root: string, issues: object[], prs: object[] = PRS): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "issues.json"), JSON.stringify(issues));
  writeFileSync(join(root, "prs.json"), JSON.stringify(prs));
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "api user") echo me; exit 0 ;;
  "issue list") data="${root}/issues.json"
    if [ "$3 $4" = "-R acme/team-tasks" ]; then data="${root}/team.json"; fi ;;
  "pr list") data="${root}/prs.json" ;;
  *) exit 1 ;;
esac
filter=""
limit=30
while [ "$#" -gt 0 ]; do
  case "$1" in
    --jq) filter="$2"; shift ;;
    --limit) limit="$2"; shift ;;
  esac
  shift
done
jq -c --argjson limit "$limit" '.[0:$limit]' "$data" | jq -r "$filter"
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

function run(root: string, bin: string, args: string[], opts: { shell?: string; cwd?: string } = {}) {
  const env: NodeJS.ProcessEnv = { ...gitEnv(), PATH: `${bin}:${process.env.PATH}`, HOME: root };
  delete env.BASH_ENV;
  delete env.ENV;
  return spawnSync(opts.shell ?? "bash", [SCRIPT, "--state-dir", join(root, "state"), ...args], {
    env,
    cwd: opts.cwd,
    encoding: "utf-8",
  });
}

function pass(root: string, bin: string, args: string[], opts: { shell?: string; cwd?: string } = {}): string {
  const result = run(root, bin, args, opts);
  expect(result.status).toBe(0);
  return result.stdout;
}

const line = (key: string, text: string) => `new\t${key}\t${text}`;
const lastLine = (out: string) => out.trim().split("\n").at(-1);

describe("watch-issues pass", () => {
  const task = (priority: string) => ({
    ...ISSUES[0],
    labels: [{ name: "tasks.md" }, { name: `priority/${priority}` }],
  });

  it("reads tasks from the declared queue and keeps ordinary issues and PRs on origin", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-queue-"));
    const repo = fixtureRepo(root, undefined, { agentfile: "task_backend: github-issues\nrepo: 'acme/team-tasks'\n" });
    writeFileSync(join(repo, "Agentfile.yaml"), "task_backend: tasks-md\n");
    writeFileSync(join(root, "team.json"), JSON.stringify([task("P1"), { ...ISSUES[1], number: 14 }]));
    const out = pass(root, fakeGh(root, [task("P0"), ISSUES[1]], [PRS[0]]), [repo]);
    expect(out).toContain("issue acme/team-tasks#12");
    expect(out).not.toContain("#14");
    expect(out).toContain("issue acme/demo#13");
    expect(out).toContain("pr acme/demo#7");
    expect(out).not.toContain("issue acme/demo#12");
    expect(out).not.toContain("fix-sync-crash");
  });

  it("withholds work instead of using the origin when the queue is invalid", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-invalid-"));
    const repo = fixtureRepo(root, undefined, { agentfile: "task_backend: github-issues\nrepo: invalid\n" });
    const result = run(root, fakeGh(root, ISSUES), [repo]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("priority read incomplete");
    expect(result.stdout).not.toContain("new\t");
  });

  it("requires approval for P3 issue tasks", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-p3-"));
    const repo = fixtureRepo(root, undefined, { tasks: null, agentfile: "task_backend: github-issues\n" });
    const bin = fakeGh(root, [task("P3")], []);
    expect(pass(root, bin, [repo])).toContain("watch: 0 new");
    expect(pass(root, bin, ["--include-p3", repo])).toContain("issue acme/demo#12");
  });

  it("puts priority/P0 ahead of the signed-in user's routine issue", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-p0-"));
    const repo = fixtureRepo(root, undefined, { tasks: null });
    const bin = fakeGh(root, [ISSUES[1], task("P0")], []);
    expect(pass(root, bin, ["--limit", "1", repo])).toContain("issue acme/demo#12");
  });

  it("keeps handled tasks separate across repositories with the same folder name", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-seen-"));
    const first = fixtureRepo(join(root, "client"), "git@github.com:client/api.git", { name: "api" });
    const second = fixtureRepo(join(root, "server"), "git@github.com:server/api.git", { name: "api" });
    const bin = fakeGh(root, [], []);
    const key = pass(root, bin, [first]).split("\t")[1];
    pass(root, bin, ["--done", key]);
    expect(pass(root, bin, [first])).not.toContain("Fix the sync crash");
    expect(pass(root, bin, [second])).toContain("Fix the sync crash");
  });

  it("shows the highest ready priority across both repo orders before applying the limit", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const first = fixtureRepo(join(root, "first"), "git@github.com:acme/first.git", {
      name: "first",
      tasks: [
        "# Tasks",
        "## P2",
        "- [ ] Lower priority",
        "  - **ID**: lower",
        "## P0",
        "- [ ] Wait for the owner",
        "  - **ID**: blocked-top",
        "  - **Blocked**: owner permission",
        "- [ ] Already claimed (@worker)",
        "  - **ID**: claimed-top",
        "## P1",
        "- [ ] Ready second",
        "  - **ID**: ready-second",
        "",
      ].join("\n"),
    });
    const second = fixtureRepo(join(root, "second"), "git@github.com:acme/second.git", {
      name: "second",
      tasks: "# Tasks\n## P0\n- [ ] Ready first\n  - **ID**: ready-first\n",
    });
    const bin = fakeGh(root, [], []);
    for (const repos of [
      [first, second],
      [second, first],
    ]) {
      const out = pass(root, bin, ["--limit", "2", ...repos]);
      const keys = out
        .split("\n")
        .filter((row) => row.startsWith("new\t"))
        .map((row) => row.split("\t")[1]);
      expect(keys).toEqual(["task acme/second/ready-first", "task acme/first/ready-second"]);
      expect(lastLine(out)).toBe("watch: 3 new (showing 2), 0 handled");
    }
  });

  it("ranks explicit GitHub priorities ahead of unranked work", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const repo = fixtureRepo(root, undefined, { tasks: "# Tasks\n## P3\n- [ ] Optional later task\n" });
    const issues = [
      ...Array.from({ length: 60 }, (_, index) => ({ ...ISSUES[0], number: 100 + index })),
      { number: 18, title: "Immediate", author: { login: "someone" }, labels: [{ name: "priority: p0" }] },
    ];
    const rankedPr = pr({ ...PRS[0], labels: [{ name: "P1" }] });
    const out = pass(root, fakeGh(root, issues, [rankedPr]), ["--limit", "2", repo]);
    const keys = out
      .split("\n")
      .filter((row) => row.startsWith("new\t"))
      .map((row) => row.split("\t")[1]);
    expect(keys).toEqual(["issue acme/demo#18", "pr acme/demo#7 red abcdef1"]);
  });

  it("uses the current remote queue even with a cached default and a colliding local branch", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const repo = fixtureRepo(root);
    const seed = join(root, "seed");
    const origin = join(root, "origin.git");
    git(seed, "checkout", "-qb", "current");
    writeFileSync(join(seed, "TASKS.md"), "# Tasks\n## P2\n- [ ] Current task\n  - **ID**: current\n");
    git(seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "current task");
    git(seed, "push", origin, "current");
    git(origin, "symbolic-ref", "HEAD", "refs/heads/current");
    git(repo, "branch", "origin/current", "main");
    const out = pass(root, fakeGh(root, [], []), ["--limit", "1", repo]);
    expect(out).toContain(line("task acme/demo/current", "Current task"));
    expect(out).not.toContain("task acme/demo/fix-sync-crash");
  });

  it("allows GitHub work when the remote tree has no optional task file", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const repo = fixtureRepo(root, undefined, { tasks: null });
    const out = pass(root, fakeGh(root, ISSUES, []), ["--limit", "1", repo]);
    expect(out).toContain(line("issue acme/demo#13", "by me (owner): my own bug"));
  });

  it("reads the root task file when given a nested checkout path", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const nested = join(fixtureRepo(root), "nested");
    mkdirSync(nested);
    const out = pass(root, fakeGh(root, [], []), ["--limit", "1", nested]);
    expect(out).toContain(line("task acme/demo/fix-sync-crash", "Fix the sync crash"));
  });

  it("withholds work when the default tree points to a task file outside that tree", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const repo = fixtureRepo(root, undefined, { tasks: null });
    const seed = join(root, "seed");
    symlinkSync("other-queue", join(seed, "TASKS.md"));
    git(seed, "add", "TASKS.md");
    git(seed, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "unexpected queue link");
    git(seed, "push", join(root, "origin.git"), "main");
    const result = run(root, fakeGh(root, ISSUES, []), ["--limit", "1", repo]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("could not read the fetched task file");
    expect(result.stdout).not.toContain("new\t");
  });

  it("does not recommend lower-priority work when a GitHub source reaches its scan limit", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const repo = fixtureRepo(root);
    const issues = Array.from({ length: 1000 }, (_, index) => ({
      ...ISSUES[0],
      number: 100 + index,
      labels: [{ name: "blocked: upstream" }],
    }));
    const result = run(root, fakeGh(root, issues, []), ["--limit", "1", repo]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("priority read incomplete");
    expect(result.stdout).not.toContain("new\t");
  });

  it("skips cached task entries when the live task file cannot be fetched", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-priority-"));
    const repo = fixtureRepo(root);
    renameSync(join(root, "origin.git"), join(root, "offline.git"));
    const result = run(root, fakeGh(root, ISSUES, []), ["--limit", "10", repo]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("priority read incomplete");
    expect(result.stdout).not.toContain("new\t");
  });

  it("lists ready tasks, tagged issues, and broken PRs nobody is on, each with its exact --done key", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const out = pass(root, fakeGh(root, ISSUES), ["--limit", "50", fixtureRepo(root)]);
    expect(out).toContain(line("task acme/demo/fix-sync-crash", "Fix the sync crash"));
    expect(out).toContain(line("task acme/demo/add-flag", "Add a flag"));
    expect(out).toContain(line("task acme/demo/title:Task without an id", "Task without an id"));
    for (const hidden of ["wait-a-week", "claimed-one", "after-crash", "nice-to-have"])
      expect(out).not.toContain(hidden);
    expect(out).toContain(line("issue acme/demo#12", "by someone (outside): sync crashes"));
    expect(out).toContain(line("issue acme/demo#13", "by me (owner): my own bug"));
    expect(out).toContain(line("pr acme/demo#7 red abcdef1", "red one"));
    expect(out).toContain(line("pr acme/demo#9 conflicting abcdef1", "merge me"));
    expect(out).toContain(line("pr acme/demo#10 red abcdef1", "timed out"));
    expect(out).toContain(line("pr acme/demo#16 red abcdef1", "status error"));
    for (const hidden of ["#8 ", "#11 ", "#14 ", "#15 ", "#17 "]) expect(out).not.toContain(hidden);
    expect(out).not.toContain("skip");
    expect(lastLine(out)).toBe("watch: 9 new (showing 9), 0 handled");
  });

  it("holds agent-filed issues until the owner's weekly triage adds the triaged label (issue 1626)", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const footer = "Body.\n\n---\n_🤖 Written by an agent, not Fyodor. Ping me if this looks off._\n";
    const issues = [
      ...ISSUES,
      { number: 20, title: "agent scout finding", author: { login: "me" }, body: footer },
      {
        number: 21,
        title: "agent finding, triaged",
        author: { login: "me" },
        body: footer,
        labels: [{ name: "Triaged" }],
      },
      {
        number: 22,
        title: "agent P1 finding",
        author: { login: "me" },
        body: footer,
        labels: [{ name: "priority/P1" }],
      },
    ];
    const out = pass(root, fakeGh(root, issues, []), ["--limit", "50", fixtureRepo(root)]);
    expect(out).toContain(line("issue acme/demo#13", "by me (owner): my own bug"));
    expect(out).toContain(line("issue acme/demo#21", "by me (owner): agent finding, triaged"));
    expect(out).not.toContain("#20");
    expect(out).not.toContain("#22");
    expect(out).toContain("hold  demo: 2 agent-filed issue(s) wait for the weekly triaged label");
    expect(out).not.toContain("skip");
  });

  it("lists work-blocker issues first, above P0, and never holds them for triaged (issue 2469)", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const footer = "Body.\n\n---\n_🤖 Written by an agent, not Fyodor. Ping me if this looks off._\n";
    const issues = [
      { number: 30, title: "ranked P0", author: { login: "me" }, labels: [{ name: "priority: P0" }] },
      {
        number: 31,
        title: "blocks work, agent-filed, not triaged",
        author: { login: "someone" },
        body: footer,
        labels: [{ name: "Work-Blocker" }],
      },
      {
        number: 32,
        title: "blocks work, P3",
        author: { login: "me" },
        labels: [{ name: "work-blocker" }, { name: "priority: P3" }],
      },
      { number: 33, title: "agent finding, no label", author: { login: "me" }, body: footer },
    ];
    const repo = fixtureRepo(root, "git@github.com:acme/demo.git", { tasks: null });
    const out = pass(root, fakeGh(root, issues, []), ["--limit", "3", repo]);
    const keys = out
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("new\t"))
      .map((l) => l.split("\t")[1]);
    expect(keys).toEqual(["issue acme/demo#31", "issue acme/demo#32", "issue acme/demo#30"]);
    expect(out).toContain(line("issue acme/demo#31", "by someone (outside): blocks work, agent-filed, not triaged"));
    expect(out).toContain("hold  demo: 1 agent-filed issue(s) wait for the weekly triaged label");
    expect(out).not.toContain("#33");
  });

  it("lists the owner's from-work-machine issues after work-blocker, above P0 (issue 2682)", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const footer = "Body.\n\n---\n_🤖 Written by an agent, not Fyodor. Ping me if this looks off._\n";
    const label = { name: "from-work-machine" };
    const issues = [
      { number: 40, title: "ranked P0", author: { login: "me" }, labels: [{ name: "priority: P0" }] },
      { number: 41, title: "from work", author: { login: "Acme" }, body: footer, labels: [label] },
      { number: 42, title: "blocker", author: { login: "me" }, labels: [{ name: "work-blocker" }] },
      { number: 43, title: "other author", author: { login: "someone" }, body: footer, labels: [label] },
      { number: 44, title: "taken", author: { login: "acme" }, assignees: [{ login: "me" }], labels: [label] },
      { number: 45, title: "stuck", author: { login: "acme" }, labels: [label, { name: "blocked" }] },
    ];
    const repo = fixtureRepo(root, "git@github.com:acme/demo.git", { tasks: null });
    const out = pass(root, fakeGh(root, issues, []), ["--limit", "5", repo]);
    const keys = out
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("new\t"))
      .map((l) => l.split("\t")[1]);
    expect(keys).toEqual(["issue acme/demo#42", "issue acme/demo#41", "issue acme/demo#40"]);
    expect(out).toContain("hold  demo: 1 agent-filed issue(s) wait for the weekly triaged label");
  });

  it("uses ranked work first and gives a remaining slot to a broken unranked PR", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const out = pass(root, fakeGh(root, ISSUES, [PRS[0]]), ["--limit", "4", fixtureRepo(root)]);
    const keys = out
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("new\t"))
      .map((l) => l.split("\t")[1]);
    expect(keys).toEqual([
      "task acme/demo/fix-sync-crash",
      "task acme/demo/add-flag",
      "task acme/demo/title:Task without an id",
      "pr acme/demo#7 red abcdef1",
    ]);
    expect(lastLine(out)).toBe("watch: 6 new (showing 4), 0 handled");
  });

  it("--done hides a handled item, but a PR that breaks again comes back as new", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const repo = fixtureRepo(root);
    let bin = fakeGh(root, ISSUES, [PRS[0]]);
    expect(pass(root, bin, ["--done", "pr acme/demo#7 red abcdef1", "--done", "issue acme/demo#12"])).toContain(
      "recorded 2",
    );
    let out = pass(root, bin, ["--limit", "50", repo]);
    expect(out).not.toContain("acme/demo#7");
    expect(out).not.toContain("acme/demo#12");
    expect(lastLine(out)).toBe("watch: 4 new (showing 4), 2 handled");
    bin = fakeGh(root, ISSUES, [{ ...PRS[0], headRefOid: "9999999aaa", mergeable: "CONFLICTING" }]);
    out = pass(root, bin, ["--limit", "50", repo]);
    expect(out).toContain(line("pr acme/demo#7 conflicting 9999999", "red one"));
  });

  it("--done rejects a malformed key, a pasted line with a tab, and a wrong-shaped PR key", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const bin = fakeGh(root, []);
    for (const bad of [
      "acme/demo#12",
      "issue acme/demo#21\tby me (owner): needs sudo",
      "pr acme/demo#7 red",
      "issue acme/demo#12 ",
    ]) {
      const result = run(root, bin, ["--done", bad]);
      expect(result.status, bad).toBe(1);
      expect(result.stderr).toContain("not an item key");
    }
  });

  it("--done fails when it cannot write the seen list, instead of saying it recorded the item", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const bin = fakeGh(root, []);
    mkdirSync(join(root, "state"));
    writeFileSync(join(root, "state", "seen"), "");
    chmodSync(join(root, "state", "seen"), 0o444);
    const result = run(root, bin, ["--done", "issue acme/demo#12"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot write");
    expect(result.stdout).not.toContain("recorded");
  });

  it("reserves an outside issue slot among the remaining unranked slots", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const out = pass(root, fakeGh(root, ISSUES, [PRS[0]]), ["--limit", "5", fixtureRepo(root)]);
    const keys = out
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("new\t"))
      .map((l) => l.split("\t")[1]);
    expect(keys).toEqual([
      "task acme/demo/fix-sync-crash",
      "task acme/demo/add-flag",
      "task acme/demo/title:Task without an id",
      "pr acme/demo#7 red abcdef1",
      "issue acme/demo#12",
    ]);
  });

  it("--include-p3 adds P3 tasks", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const out = pass(root, fakeGh(root, [], []), ["--include-p3", "--limit", "50", fixtureRepo(root)]);
    expect(out).toContain(line("task acme/demo/nice-to-have", "Nice to have"));
  });

  it("reads a dotted repo name from an https origin, without the network", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const out = pass(root, fakeGh(root, ISSUES, []), [
      "--limit",
      "50",
      fixtureRepo(root, "https://github.com/tasksmd/tasks.md.git"),
    ]);
    expect(out).toContain(line("issue tasksmd/tasks.md#12", "by someone (outside): sync crashes"));
    expect(out).not.toContain("skip");
  });

  it("works under macOS /bin/bash 3.2 with a comments-only repos file (falls back to the current repo)", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const repo = fixtureRepo(root);
    mkdirSync(join(root, ".config", "watch-issues"), { recursive: true });
    writeFileSync(join(root, ".config", "watch-issues", "repos"), "# nothing watched yet\n   # still nothing\n");
    const out = pass(root, fakeGh(root, [], []), ["--limit", "50"], { shell: "/bin/bash", cwd: repo });
    expect(out).toContain(line("task acme/demo/fix-sync-crash", "Fix the sync crash"));
  });

  it("reads the repo list from the config file, trims spaces, expands ~, and skips a non-git folder", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    fixtureRepo(root);
    mkdirSync(join(root, "plain"));
    mkdirSync(join(root, ".config", "watch-issues"), { recursive: true });
    writeFileSync(join(root, ".config", "watch-issues", "repos"), "# watched\n  ~/demo  \n~/plain  # not a repo\n");
    const out = pass(root, fakeGh(root, [], []), ["--limit", "50"]);
    expect(out).toContain(line("task acme/demo/fix-sync-crash", "Fix the sync crash"));
    expect(out).toContain(`skip  ${join(root, "plain")}: not a git checkout`);
  });

  it("skips issues assigned to someone else or labelled blocked", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const issues = [
      { number: 20, title: "free", author: { login: "someone" }, assignees: [], labels: [] },
      { number: 21, title: "mine", author: { login: "someone" }, assignees: [{ login: "me" }], labels: [] },
      { number: 22, title: "taken", author: { login: "someone" }, assignees: [{ login: "other" }], labels: [] },
      { number: 23, title: "parked", author: { login: "me" }, assignees: [], labels: [{ name: "blocked: owner" }] },
    ];
    const out = pass(root, fakeGh(root, issues, []), ["--limit", "50", fixtureRepo(root)]);
    expect(out).toContain("issue acme/demo#20");
    expect(out).toContain("issue acme/demo#21");
    expect(out).not.toContain("#22");
    expect(out).not.toContain("#23");
  });

  it("--wait polls until a new item appears, then prints the pass and exits", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const repo = fixtureRepo(root);
    const bin = fakeGh(root, [], []);
    for (const k of ["fix-sync-crash", "add-flag", "title:Task without an id"])
      pass(root, bin, ["--done", `task acme/demo/${k}`]);
    // An issue arrives 6 s after the wait starts.
    writeFileSync(
      join(root, "arrive.sh"),
      `sleep 6; printf '%s' '${JSON.stringify([{ number: 30, title: "new one", author: { login: "me" }, assignees: [], labels: [] }])}' > ${join(root, "issues.json")}`,
    );
    const bg = spawnSync("sh", ["-c", `sh ${join(root, "arrive.sh")} >/dev/null 2>&1 &`]);
    expect(bg.status).toBe(0);
    const started = Date.now();
    const out = pass(root, bin, ["--wait", "30", "--interval", "1", repo]);
    expect(Date.now() - started).toBeLessThan(20000);
    expect(Date.now() - started).toBeGreaterThan(5000);
    expect(out).toContain(line("issue acme/demo#30", "by me (owner): new one"));
  });

  it("--wait keeps an early match when the pass output is longer than a pipe buffer (issue 3153)", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const repo = fixtureRepo(root, undefined, { tasks: null });
    const issues = Array.from({ length: 500 }, (_, i) => ({ ...ISSUES[1], number: i + 1, title: "x".repeat(500) }));
    const out = pass(root, fakeGh(root, issues, []), ["--limit", "500", "--wait", "3", "--interval", "1", repo]);
    expect(out.match(/^new\t/gm)).toHaveLength(500);
    expect(lastLine(out)).toBe("watch: 500 new (showing 500), 0 handled");
  });

  it("--wait ends with only the summary line when nothing new arrives in time", () => {
    const root = mkdtempSync(join(tmpdir(), "watch-pass-"));
    const repo = fixtureRepo(root);
    const bin = fakeGh(root, [], []);
    for (const k of ["fix-sync-crash", "add-flag", "title:Task without an id"])
      pass(root, bin, ["--done", `task acme/demo/${k}`]);
    const started = Date.now();
    const out = pass(root, bin, ["--wait", "3", "--interval", "1", repo]);
    expect(Date.now() - started).toBeLessThan(15000);
    expect(out.trim().split("\n")).toEqual(["watch: 0 new (showing 0), 3 handled"]);
  });
});

describe("watch-issues pull request watch", () => {
  it("keeps closed targets on a restart, so the watcher can find the replacement", () => {
    const skill = readFileSync(join(process.cwd(), "skill-plugins", "workflow", "watch-issues", "SKILL.md"), "utf8");
    const text = skill.replace(/\s+/g, " ");
    expect(text).toContain("start it again with every target that did not merge, closed ones too");
    expect(text).not.toContain("with the targets that are still open");
  });
});

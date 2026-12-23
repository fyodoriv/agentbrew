import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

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
const orcaWorktreeFile = join(scratch, "orca-worktrees.json");
const workspaceRoot = join(scratch, "workspaces");
const processRows = join(scratch, "processes");
const processCwds = join(scratch, "cwds");
// "pid ppid uid stat" rows: what ps says is alive.
const processLive = join(scratch, "live");
const uid = process.getuid?.() ?? 0;
const liveRow = (pid: number, ppid = 99) => `${pid} ${ppid} ${uid} S\n`;
const uvCalls = join(scratch, "uv.log");
const worktrees = new Set<string>();
const orcaWorktrees = new Map<string, Record<string, unknown>>();

/** A branch worktree: `commit` adds a commit (dated `commit`), `push` publishes it. */
function worktree(name: string, opts: { commit?: string; push?: boolean; workspace?: boolean } = {}) {
  const path = opts.workspace ? join(workspaceRoot, "fixture", name) : join(scratch, "wt", name);
  git(repo, ["worktree", "add", "-q", "-b", name, path, "origin/main"]);
  worktrees.add(path);
  if (opts.commit) {
    writeFileSync(join(path, `${name}.txt`), name);
    git(path, ["add", `${name}.txt`]);
    git(path, ["commit", "-q", "-m", name], { GIT_AUTHOR_DATE: opts.commit, GIT_COMMITTER_DATE: opts.commit });
  }
  if (opts.push) git(path, ["push", "-q", "origin", name]);
  return path;
}

type Agent = { worktree: string; state: string; updatedAt?: number };

/** An Orca `agent list --json` answer. The main checkout always gets a finished agent, so the list is never empty. */
function agentsFile(agents: Agent[], result: Record<string, unknown> = {}) {
  const file = join(scratch, "agents.json");
  const rows = [...agents, { worktree: repo, state: "done" }].map((a, i) => ({
    orcaSessionId: `s${i}`,
    state: a.state,
    worktreeId: `repo-id::${a.worktree}`,
    updatedAt: a.updatedAt ?? 1_577_836_800_000,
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
  const rows = [{ path: repo }, ...[...orcaWorktrees].map(([path, record]) => ({ path, ...record }))];
  writeFileSync(orcaWorktreeFile, JSON.stringify({ ok: true, result: { worktrees: rows, truncated: false } }));
  return spawnSync("bash", [script, "--repo", repo, "--log", join(scratch, "gc.log"), ...args], {
    cwd,
    encoding: "utf-8",
    // The host BASH_ENV re-adds the real gh shim ahead of the fake one.
    env: {
      ...cleanEnv,
      PATH: `${bin}:${process.env.PATH}`,
      HEAVY_RUN_DIR: join(scratch, "heavy-run"),
      ORCA_CLI_COMMAND: join(bin, "orca"),
      ORCA_WORKSPACES_ROOT: workspaceRoot,
      XDG_STATE_HOME: join(scratch, "state"),
      ...env,
    },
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
  "worktree list")
    [ -z "$FAKE_ORCA_WORKTREES_FAIL" ] || exit 1
    if [ -n "$FAKE_ORCA_WORKTREES_EMPTY" ]; then
      echo '{"ok":true,"result":{"worktrees":[]}}'
    else
      cat "${orcaWorktreeFile}"
    fi ;;
  "worktree rm")
    cat >/dev/null
    git -C "${repo}" worktree remove --force "\${4#path:}" ;;
  *) exit 1 ;;
esac
`,
  );
  chmodSync(orca, 0o755);

  const probes = {
    "heavy-run": `[ -z "$FAKE_QUEUE_FAIL" ] || exit 1
if [ -n "$FAKE_QUEUE_CHANGE" ]; then
  n=0
  [ ! -f "$FAKE_QUEUE_CHANGE" ] || read -r n < "$FAKE_QUEUE_CHANGE"
  n=$((n + 1))
  echo "$n" > "$FAKE_QUEUE_CHANGE"
  if [ "$n" = "$FAKE_QUEUE_FAIL_AT" ]; then exit 1; fi
  if [ "$n" = 2 ] && [ -n "$FAKE_QUEUE_WRITE_FILE" ]; then
    printf '%s\\n' "unsaved work" > "$FAKE_QUEUE_WRITE_FILE"
  fi
  if [ "$n" -ge 3 ] && [ -n "$FAKE_QUEUE_PATH" ]; then
    echo "busy: 1/2 slots"
    echo "slot 1: cwd=$FAKE_QUEUE_PATH cmd=fixture"
    exit 0
  fi
fi
printf '%s\n' "\${FAKE_QUEUE:-free: 0/2 slots busy}"`,
    lsof: `case " $* " in *" -p "*) exit 1 ;; esac
if [ -n "$FAKE_LATER" ]; then
  if [ -f "$FAKE_LATER.seen" ]; then cp "$FAKE_LATER.rows" "${processRows}"; cp "$FAKE_LATER.cwds" "${processCwds}"; fi
  : > "$FAKE_LATER.seen"
fi
cat "${processCwds}"`,
    ps: `case "$*" in
  *stat=*) cat "${processLive}" ;;
  *etime=*) [ -z "$FAKE_PROCESS_FAIL" ] && cat "${processRows}" ;;
  *) exec /bin/ps "$@" ;;
esac`,
    uv: `printf '%s %s\n' "$UV_LOCK_TIMEOUT" "$*" >> "${uvCalls}"
[ -z "$FAKE_UV_LOCK" ]`,
  };
  for (const [name, source] of Object.entries(probes)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${source}\n`, { mode: 0o755 });
  }
  writeFileSync(processRows, "100 1 2-00:00:00 /bin/sh\n");
  writeFileSync(processCwds, `p100\nfcwd\nn${caller}\n`);
  writeFileSync(processLive, liveRow(100));

  git(scratch, ["init", "-q", "--bare", "-b", "main", origin]);
  git(scratch, ["clone", "-q", origin, repo]);
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  writeFileSync(join(repo, "README.md"), "x\n");
  writeFileSync(join(repo, ".gitignore"), ".env.local\nnode_modules/\ndist/\nout/\n.venv/\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"], { GIT_AUTHOR_DATE: OLD, GIT_COMMITTER_DATE: OLD });
  git(repo, ["push", "-q", "origin", "HEAD:main"]);
  git(repo, ["fetch", "-q", "origin"]);
  git(repo, ["config", "remote.origin.url", "https://github.com/octo/fixture.git"]);
  git(repo, ["config", `url.${origin}.insteadOf`, "https://github.com/octo/fixture.git"]);
  mkdirSync(caller, { recursive: true });
});

function workerWithOutput(
  name: string,
  output = "node_modules",
  kind: "orchestration" | "cli" | "owner" = "orchestration",
) {
  const path = worktree(name, { commit: OLD, workspace: true });
  if (kind === "orchestration") orcaWorktrees.set(path, { lineage: { origin: kind, taskId: "fixture-task" } });
  if (kind === "cli") orcaWorktrees.set(path, { cliProvenance: { kind: "created-by-cli", startupAgent: "codex" } });
  if (kind === "owner") orcaWorktrees.set(path, { createdWithAgent: "codex" });
  mkdirSync(join(path, output), { recursive: true });
  writeFileSync(join(path, output, "build.bin"), "build\n");
  // The unpushed commit and this edit must survive a trim.
  writeFileSync(join(path, "README.md"), "work in progress\n");
  utimesSync(path, new Date(OLD), new Date(OLD));
  return path;
}

afterEach(() => {
  for (const path of worktrees) {
    if (existsSync(path)) git(repo, ["worktree", "remove", "--force", path]);
  }
  worktrees.clear();
  orcaWorktrees.clear();
  writeFileSync(processRows, "100 1 2-00:00:00 /bin/sh\n");
  writeFileSync(processCwds, `p100\nfcwd\nn${caller}\n`);
  writeFileSync(processLive, liveRow(100));
});

describe("idle worker build output", () => {
  it("previews and trims only eligible output from an idle worker with unique work", () => {
    const idle = workerWithOutput("sprint-trim");
    mkdirSync(join(idle, "nested", ".venv"), { recursive: true });
    writeFileSync(join(idle, "nested", ".venv", "build.bin"), "x");
    writeFileSync(join(idle, ".gitignore"), "node_modules/\n.venv/\ntarget/\n");
    mkdirSync(join(idle, "target"));
    writeFileSync(join(idle, "target", "build.bin"), "x");
    writeFileSync(join(idle, ".env.local"), "keep\n");
    const head = git(idle, ["rev-parse", "HEAD"]);
    utimesSync(idle, new Date(OLD), new Date(OLD));
    const agents = agentsFile([{ worktree: idle, state: "idle" }]);
    prs([]);
    writeFileSync(processRows, "100 1 2-00:00:00 /bin/sh\n101 100 2-00:00:00 /opt/bin/codex app-server\n");
    writeFileSync(processCwds, `p100\nfcwd\nn${caller}\np101\nfcwd\nn${idle}\n`);

    const preview = run(["--agents-file", agents]);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain(`Would trim ${idle}:`);
    expect(existsSync(join(idle, "node_modules"))).toBe(true);
    const result = run(["--agents-file", agents, "--go"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Trimmed ${idle}:`);
    for (const output of ["node_modules", "nested/.venv", "target"]) expect(existsSync(join(idle, output))).toBe(false);
    expect(git(idle, ["rev-parse", "HEAD"])).toBe(head);
    expect(readFileSync(join(idle, "README.md"), "utf-8")).toBe("work in progress\n");
    expect(existsSync(join(idle, ".env.local"))).toBe(true);
  });

  it("keeps tracked, unignored, and symlinked output", () => {
    const tracked = workerWithOutput("sprint-tracked");
    git(tracked, ["add", "-f", "node_modules/build.bin"]);
    writeFileSync(join(tracked, "node_modules", "untracked.bin"), "x");
    const unignored = workerWithOutput("sprint-unignored", "target");
    const linked = worktree("sprint-link", { commit: OLD, workspace: true });
    orcaWorktrees.set(linked, { lineage: { origin: "orchestration", taskId: "fixture-task" } });
    symlinkSync(join(unignored, "target"), join(linked, "node_modules"));
    for (const path of [tracked, linked]) utimesSync(path, new Date(OLD), new Date(OLD));
    prs([]);

    const result = run(["--agents-file", agentsFile([]), "--go"]);
    expect(result.status).toBe(0);
    expect(existsSync(join(tracked, "node_modules", "build.bin"))).toBe(true);
    expect(existsSync(join(tracked, "node_modules", "untracked.bin"))).toBe(true);
    expect(existsSync(join(unignored, "target"))).toBe(true);
    expect(existsSync(join(linked, "node_modules"))).toBe(true);
  });

  it("keeps owner workspaces and workers with recent activity, processes, or queued checks", () => {
    const owner = workerWithOutput("my-feature", "node_modules", "owner");
    const working = workerWithOutput("sprint-working");
    const recent = workerWithOutput("sprint-recent-agent");
    const build = workerWithOutput("sprint-old-build");
    const young = workerWithOutput("sprint-young-process");
    const queued = workerWithOutput("sprint-queued");
    const changed = workerWithOutput("sprint-top-changed");
    const control = workerWithOutput("sprint-idle-control");
    utimesSync(changed, new Date(), new Date());
    const agents = agentsFile([
      { worktree: working, state: "working" },
      { worktree: recent, state: "done", updatedAt: Date.now() - 2 * 3_600_000 },
    ]);
    writeFileSync(processRows, "100 1 2-00:00:00 /bin/sh\n102 100 05:00:00 cargo build\n103 100 02:59:59 sleep 600\n");
    writeFileSync(processCwds, `p100\nfcwd\nn${caller}\np102\nfcwd\nn${build}\np103\nfcwd\nn${young}\n`);
    prs([]);
    const result = run(["--agents-file", agents, "--go"], {
      FAKE_QUEUE: `free: 0/2 slots busy\nqueue 1: pid=104 cwd=${queued}/nested cmd=npm test (waiting: starting)`,
    });
    expect(result.status).toBe(0);
    expect(existsSync(join(control, "node_modules"))).toBe(false);
    for (const path of [owner, working, recent, build, young, queued, changed]) {
      expect(existsSync(join(path, "node_modules")), path.split("/").at(-1)).toBe(true);
    }
  });

  it("still previews and removes eligible finished workspaces under the Orca root", () => {
    const merged = worktree("merged-workspace", { commit: OLD, workspace: true });
    const finished = worktree("sprint-finished", { commit: OLD, push: true, workspace: true });
    prs([], [{ branch: "merged-workspace", sha: git(merged, ["rev-parse", "HEAD"]) }]);
    const args = ["--agents-file", agentsFile([])];

    expect(removable(run(args).stdout)).toEqual([merged, finished]);
    expect(run([...args, "--go"]).status).toBe(0);
    expect(existsSync(merged)).toBe(false);
    expect(existsSync(finished)).toBe(false);
  });

  it("still trims and removes worktrees when heavy-run is absent", () => {
    const noQueueBin = join(scratch, "no-heavy-run-bin");
    mkdirSync(noQueueBin);
    for (const command of ["gh", "lsof", "ps", "uv"]) {
      symlinkSync(join(bin, command), join(noQueueBin, command));
    }
    const jq = spawnSync("/bin/sh", ["-c", "command -v jq"], { encoding: "utf-8" });
    expect(jq.status).toBe(0);
    symlinkSync(jq.stdout.trim(), join(noQueueBin, "jq"));
    const env = { PATH: `${noQueueBin}:/usr/bin:/bin` };
    expect(spawnSync("/bin/sh", ["-c", "! command -v heavy-run"], { env }).status).toBe(0);

    const idle = workerWithOutput("sprint-no-queue");
    const finished = worktree("finished-no-queue", { commit: OLD, push: true });
    prs([]);
    const result = run(["--agents-file", agentsFile([]), "--go"], env);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(idle)).toBe(true);
    expect(existsSync(join(idle, "node_modules"))).toBe(false);
    expect(existsSync(finished)).toBe(false);
  });

  it("keeps build output during a rebase or merge", () => {
    const rebase = workerWithOutput("sprint-rebase");
    const merge = workerWithOutput("sprint-merge");
    const mergeDir = git(merge, ["rev-parse", "--absolute-git-dir"]);
    mkdirSync(join(git(rebase, ["rev-parse", "--absolute-git-dir"]), "rebase-merge"));
    writeFileSync(join(mergeDir, "MERGE_HEAD"), git(merge, ["rev-parse", "HEAD"]));
    prs([]);
    const args = ["--agents-file", agentsFile([])];

    const preview = run(args);
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).not.toContain("Would trim");
    const result = run([...args, "--go"]);
    expect(result.status, result.stderr).toBe(0);
    for (const path of [rebase, merge]) expect(existsSync(join(path, "node_modules", "build.bin"))).toBe(true);
  });

  it("keeps worktrees when both activity reads fail and still prunes uv", () => {
    const keep = workerWithOutput("sprint-unreadable");
    const agents = agentsFile([]);
    prs([]);
    const cases: { env: Record<string, string>; diagnostic: string }[] = [
      { env: { FAKE_PROCESS_FAIL: "1" }, diagnostic: "process" },
      { env: { FAKE_QUEUE_FAIL: "1" }, diagnostic: "heavy-run" },
      { env: { FAKE_QUEUE: "busy: 1/2 slots\nslot 1: missing cwd" }, diagnostic: "heavy-run" },
      { env: { FAKE_QUEUE: "busy: 1/2 slots" }, diagnostic: "heavy-run" },
    ];
    for (const [i, { env, diagnostic }] of cases.entries()) {
      const finished = worktree(`removable-with-failed-probe-${i}`, { commit: OLD, push: true });
      rmSync(uvCalls, { force: true });
      const result = run(["--agents-file", agents, "--go"], {
        ...env,
        XDG_STATE_HOME: join(scratch, `state-failed-probe-${i}`),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain(diagnostic);
      expect(result.stderr).toContain("skipping build output trim");
      expect(existsSync(join(keep, "node_modules"))).toBe(true);
      expect(result.stdout).toMatch(keepLine(finished, diagnostic));
      expect(existsSync(finished)).toBe(true);
      expect(readFileSync(uvCalls, "utf8").trim()).toBe("1 cache prune");
    }
  });

  it("uses Orca worker records instead of a worktree name", () => {
    const worker = workerWithOutput("fetch-source");
    const legacy = workerWithOutput("sprint-cli-worker", "node_modules", "cli");
    const owner = workerWithOutput("sprint-owner", "node_modules", "owner");
    orcaWorktrees.set(`/unused-worktree\n${owner}`, { lineage: { origin: "orchestration", taskId: "fixture-task" } });
    prs([]);
    const result = run(["--agents-file", agentsFile([]), "--go"]);

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(worker, "node_modules"))).toBe(false);
    expect(existsSync(join(legacy, "node_modules"))).toBe(false);
    expect(existsSync(join(owner, "node_modules"))).toBe(true);
  });

  it.each([
    "FAKE_ORCA_WORKTREES_FAIL",
    "FAKE_ORCA_WORKTREES_EMPTY",
  ])("skips trims when the Orca worktree list is unavailable (%s)", (mode) => {
    const worker = workerWithOutput(`sprint-record-unavailable-${mode}`);
    const finished = worktree(`finished-without-records-${mode}`, { commit: OLD, push: true });
    prs([]);
    const result = run(["--agents-file", agentsFile([]), "--go"], { [mode]: "1" });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Orca worktree records unreadable or empty");
    expect(existsSync(join(worker, "node_modules"))).toBe(true);
    expect(existsSync(finished)).toBe(false);
  });

  it("keeps finished worktrees with a live child or queued check and removes an idle one", async () => {
    const busy = worktree("finished-with-child", { commit: OLD, push: true });
    const queued = worktree("finished-queued-check", { commit: OLD, push: true });
    const idle = worktree("finished-idle-control", { commit: OLD, push: true });
    const child = spawn(process.execPath, ["-e", "console.log(process.cwd()); setInterval(() => {}, 1000)"], {
      cwd: busy,
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(child, "exit");
    try {
      const [cwd] = await once(child.stdout, "data");
      expect(String(cwd).trim()).toBe(busy);
      writeFileSync(processRows, `100 1 2-00:00:00 /bin/sh\n${child.pid} 100 00:01 node\n`);
      writeFileSync(processCwds, `p100\nfcwd\nn${caller}\np${child.pid}\nfcwd\nn${String(cwd).trim()}\n`);
      prs([]);
      const result = run(["--agents-file", agentsFile([]), "--go"], {
        FAKE_QUEUE: `free: 0/2 slots busy\nqueue 1: cwd=${queued} cmd=fixture`,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(busy)).toBe(true);
      expect(existsSync(queued)).toBe(true);
      expect(existsSync(idle)).toBe(false);
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
      await exited;
    }
  });

  it("removes finished agent windows and keeps independent activity", () => {
    const finished = worktree("done-with-helpers", { commit: OLD, push: true });
    const manual = worktree("done-with-manual-build", { commit: OLD, push: true });
    const unknown = worktree("without-agent-record", { commit: OLD, push: true });
    const queued = worktree("done-with-heavy-run", { commit: OLD, push: true });
    const shellOnly = worktree("done-with-shell", { commit: OLD, push: true });
    const fixtures: [number, number, string, string][] = [
      [100, 1, "/bin/sh", caller],
      [110, 100, "/opt/bin/claude", finished],
      [111, 110, "node helper", finished],
      [112, 111, "node grandchild", finished],
      [120, 100, "codex", manual],
      [121, 120, "node helper", manual],
      [122, 100, "/bin/zsh -i", manual],
      [123, 122, "cargo test", manual],
      [130, 100, "codex", unknown],
      [140, 100, "opencode", queued],
      [150, 100, "-zsh", shellOnly],
    ];
    writeFileSync(
      processRows,
      fixtures
        .map(([pid, ppid, command]) => {
          const age = [110, 120, 140].includes(pid) ? "04:00:00" : "00:01";
          return `${pid} ${ppid} ${age} ${command}\n`;
        })
        .join(""),
    );
    writeFileSync(processCwds, fixtures.map(([pid, , , cwd]) => `p${pid}\nfcwd\nn${cwd}\n`).join(""));
    const agents = agentsFile([finished, manual, queued, shellOnly].map((worktree) => ({ worktree, state: "done" })));
    prs([]);
    const result = run(["--agents-file", agents, "--go"], {
      FAKE_QUEUE: `free: 0/2 slots busy\nqueue 1: cwd=${queued} cmd=fixture`,
    });

    expect(result.status, result.stderr).toBe(0);
    for (const path of [finished, shellOnly]) expect(existsSync(path), path).toBe(false);
    for (const path of [manual, unknown, queued]) expect(existsSync(path), path).toBe(true);
  });

  it("keeps a new Codex process even with a finished Orca agent record", () => {
    const worktreePath = worktree("new-codex-with-done-record", { commit: OLD, push: true });
    writeFileSync(processRows, "100 1 2-00:00:00 /bin/sh\n110 100 00:01 codex\n111 110 00:01 node helper\n");
    writeFileSync(processCwds, `p100\nfcwd\nn${caller}\np110\nfcwd\nn${worktreePath}\np111\nfcwd\nn${worktreePath}\n`);
    prs([]);
    const agents = agentsFile([{ worktree: worktreePath, state: "done" }]);

    const result = run(["--agents-file", agents, "--go", "--verbose"]);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(keepLine(worktreePath, "process or heavy-run check uses it"));
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("keeps a file written during the removal activity probe", () => {
    const worktreePath = worktree("written-during-removal", { commit: OLD, push: true });
    const save = join(worktreePath, "write-during-probe.txt");
    prs([]);
    const probe = join(scratch, "queue-write-during-probe");

    const result = run(["--agents-file", agentsFile([]), "--go", "--verbose"], {
      FAKE_QUEUE_CHANGE: probe,
      FAKE_QUEUE_WRITE_FILE: save,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(probe, "utf8").trim()).toBe("2");
    expect(result.stdout).toMatch(keepLine(worktreePath, "changed before removal: uncommitted changes"));
    expect(readFileSync(save, "utf8")).toBe("unsaved work\n");
  });

  it("retries an unreadable removal probe once", () => {
    const finished = worktree("finished-removal-retry", { commit: OLD, push: true });
    prs([]);
    const probe = join(scratch, "removal-retry");
    const result = run(["--agents-file", agentsFile([]), "--go"], {
      FAKE_QUEUE_CHANGE: probe,
      FAKE_QUEUE_FAIL_AT: "2",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(finished)).toBe(false);
    expect(readFileSync(probe, "utf8").trim()).toBe("3");
  });

  it("still removes finished worktrees if activity becomes unreadable at the trim recheck", () => {
    const idle = workerWithOutput("sprint-recheck");
    const finished = worktree("finished-after-recheck", { commit: OLD, push: true });
    prs([]);
    const probe = join(scratch, "queue-recheck");
    const result = run(["--agents-file", agentsFile([]), "--go"], {
      FAKE_QUEUE_CHANGE: probe,
      FAKE_QUEUE_FAIL_AT: "2",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("skipping build output trim");
    expect(existsSync(join(idle, "node_modules"))).toBe(true);
    expect(existsSync(finished)).toBe(false);
    expect(readFileSync(probe, "utf8").trim()).toBe("3");
  });

  it("runs the daily uv prune when the trimmer safely keeps a worker", () => {
    const idle = workerWithOutput("sprint-queue-race");
    prs([]);
    rmSync(uvCalls, { force: true });
    const result = run(["--agents-file", agentsFile([]), "--go"], {
      FAKE_QUEUE_CHANGE: join(scratch, "queue-race"),
      FAKE_QUEUE_PATH: idle,
      XDG_STATE_HOME: join(scratch, "queue-race-state"),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Keep ${idle}:`);
    expect(existsSync(join(idle, "node_modules"))).toBe(true);
    expect(readFileSync(uvCalls, "utf8").trim()).toBe("1 cache prune");
  });

  it("goes on past a process that lsof leaves out, unless its command names the worktree", () => {
    const named = worktree("unseen-named", { commit: OLD, push: true });
    const other = worktree("unseen-other", { commit: OLD, push: true });
    prs([]);
    writeFileSync(
      processRows,
      `100 1 2-00:00:00 /bin/sh\n200 100 05:00:00 helper\n201 100 05:00:00 node ${named}/server.js\n`,
    );
    writeFileSync(processLive, liveRow(100) + liveRow(200) + liveRow(201));

    const result = run(["--agents-file", agentsFile([]), "--go"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr.match(/process folders unreadable/g)).toHaveLength(1);
    expect(existsSync(named)).toBe(true);
    expect(existsSync(other)).toBe(false);
  });

  it.each([
    ["an agent that lsof leaves out", "unseen-agent", "100 1 2-00:00:00 /bin/sh\n200 100 05:00:00 claude\n"],
    ["a command list that lacks a live process", "cut-command-list", "100 1 2-00:00:00 /bin/sh\n"],
  ])("keeps a finished worktree with %s", (_name, branch, rows) => {
    const wt = worktree(branch, { commit: OLD, push: true });
    prs([]);
    writeFileSync(processRows, rows);
    writeFileSync(processLive, liveRow(100) + liveRow(200));

    const result = run(["--agents-file", agentsFile([]), "--go"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(wt)).toBe(true);
  });

  it("makes no deletions when an agent record has no worktree path", () => {
    const wt = worktree("agent-no-path", { commit: OLD, push: true });
    prs([]);
    const file = join(scratch, "agents-no-path.json");
    const agents = [{ state: "done", worktreeId: `x::${repo}` }, { state: "working" }];
    writeFileSync(file, JSON.stringify({ ok: true, result: { agents } }));

    const result = run(["--agents-file", file, "--go"]);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("agent list");
    expect(existsSync(wt)).toBe(true);
  });

  it("keeps a worktree with a detached agent, also with a finished Orca record", () => {
    const wt = worktree("sprint-detached-agent", { commit: OLD, push: true, workspace: true });
    prs([]);
    writeFileSync(processRows, "100 1 2-00:00:00 /bin/sh\n101 1 2-00:00:00 codex\n");
    writeFileSync(processCwds, `p100\nfcwd\nn${caller}\np101\nfcwd\nn${wt}\n`);

    const result = run(["--agents-file", agentsFile([{ worktree: wt, state: "done" }]), "--go"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(wt)).toBe(true);
  });

  it("keeps a worktree where an agent starts after the first decision", () => {
    const wt = worktree("late-agent", { commit: OLD, push: true });
    prs([]);
    const later = join(scratch, "late-agent");
    writeFileSync(`${later}.rows`, "100 1 2-00:00:00 /bin/sh\n101 100 00:01 claude\n");
    writeFileSync(`${later}.cwds`, `p100\nfcwd\nn${caller}\np101\nfcwd\nn${wt}\n`);

    const result = run(["--agents-file", agentsFile([]), "--go", "--verbose"], { FAKE_LATER: later });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(keepLine(wt, "process or heavy-run check uses it"));
    expect(existsSync(wt)).toBe(true);
  });

  it("does not trim when a build starts after the first idle read", () => {
    const wt = workerWithOutput("sprint-late-build");
    prs([]);
    const later = join(scratch, "late-build");
    writeFileSync(`${later}.rows`, "100 1 2-00:00:00 /bin/sh\n101 100 00:01 cargo build\n");
    writeFileSync(`${later}.cwds`, `p100\nfcwd\nn${caller}\np101\nfcwd\nn${wt}\n`);

    const result = run(["--agents-file", agentsFile([]), "--go"], { FAKE_LATER: later });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(wt, "node_modules"))).toBe(true);
  });

  it("names an orphaned helper, and stops counting it after a day", () => {
    const old = workerWithOutput("sprint-old-orphan");
    const young = workerWithOutput("sprint-young-orphan");
    prs([]);
    writeFileSync(processRows, "100 1 2-00:00:00 /bin/sh\n101 1 2-00:00:00 node\n102 1 05:00:00 node\n");
    writeFileSync(processCwds, `p100\nfcwd\nn${caller}\np101\nfcwd\nn${old}\np102\nfcwd\nn${young}\n`);

    const result = run(["--agents-file", agentsFile([]), "--go"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`orphan\t${old}\tpid 101 node`);
    expect(result.stdout).toContain(`orphan\t${young}\tpid 102 node`);
    expect(existsSync(join(old, "node_modules"))).toBe(false);
    expect(existsSync(join(young, "node_modules"))).toBe(true);
  });

  it("reads a queued check whose path holds ' cmd='", () => {
    const path = join(workspaceRoot, "has cmd=x", "cmd-path");
    git(repo, ["worktree", "add", "-q", "-b", "cmd-path", path, "origin/main"]);
    worktrees.add(path);
    prs([]);

    const result = run(["--agents-file", agentsFile([]), "--go"], {
      FAKE_QUEUE: `free: 0/2 slots busy\nqueue 1: pid=104 cwd=${path} cmd=npm test (waiting: starting)`,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it("retries a failed uv prune and records only a successful day", () => {
    const env = { XDG_STATE_HOME: join(scratch, "uv-state") };
    const agents = ["--agents-file", agentsFile([])];
    prs([]);
    rmSync(uvCalls, { force: true });
    expect(run(agents, env).status).toBe(0);
    expect(existsSync(uvCalls)).toBe(false);
    expect(run([...agents, "--go"], { ...env, FAKE_UV_LOCK: "1" }).status).toBe(0);
    expect(run([...agents, "--go"], env).status).toBe(0);
    expect(run([...agents, "--go"], env).status).toBe(0);
    expect(readFileSync(uvCalls, "utf-8").trim().split("\n")).toEqual(["1 cache prune", "1 cache prune"]);
  });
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
    worktrees.add(detached);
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
    renameSync(moved, src);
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

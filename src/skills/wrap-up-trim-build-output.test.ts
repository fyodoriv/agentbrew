import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const trim = join(process.cwd(), "skill-plugins", "workflow", "wrap-up", "scripts", "trim-build-output.sh");
const scratch = mkdtempSync(join(tmpdir(), "trim-build-"));
const bin = join(scratch, "bin");
mkdirSync(bin);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
delete env.BASH_ENV;
delete env.ENV;

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf-8" });
}

/** heavy-run stand-in: prints `status` for --status, or fails when status is null. */
function heavyRun(status: string | null): void {
  const body = status === null ? "exit 3" : `printf '%s\\n' ${JSON.stringify(status)}`;
  writeFileSync(join(bin, "heavy-run"), `#!/bin/bash\n[ "$1" = --status ] || exit 2\n${body}\n`);
  chmodSync(join(bin, "heavy-run"), 0o755);
}

/** A main checkout plus a linked worktree with build output in it. */
function worktree(name: string): { main: string; wt: string } {
  const main = join(scratch, name);
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, ".gitignore"), "node_modules/\ntarget/\n.venv/\n");
  mkdirSync(join(main, "keep", "target"), { recursive: true });
  writeFileSync(join(main, "keep", "target", "tracked.txt"), "tracked\n");
  git(main, "add", "-f", ".gitignore", "keep/target/tracked.txt");
  git(main, "commit", "-q", "-m", "init");
  const wt = join(scratch, `${name}-wt`);
  git(main, "worktree", "add", "-q", "-b", `w-${name}`, wt);
  for (const dir of ["node_modules/pkg", "pkg/a/node_modules/x", "target/debug", ".venv/bin"]) {
    mkdirSync(join(wt, dir), { recursive: true });
    writeFileSync(join(wt, dir, "f"), "x\n");
  }
  writeFileSync(join(wt, "keep", "target", "built.o"), "o\n");
  return { main, wt };
}

function run(...args: string[]) {
  const r = spawnSync("bash", [trim, ...args], { env, encoding: "utf-8" });
  return { status: r.status, out: r.stdout };
}

describe("wrap-up trim-build-output.sh", () => {
  it("removes ignored build folders and keeps tracked files and commits", () => {
    heavyRun("busy: 0/1 slots");
    const { wt } = worktree("trim");
    const r = run(wt);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/Trimmed .*: \d+ KiB in 4 folders/);
    for (const gone of ["node_modules", "pkg/a/node_modules", "target", ".venv"]) {
      expect(existsSync(join(wt, gone))).toBe(false);
    }
    expect(existsSync(join(wt, "keep", "target", "tracked.txt"))).toBe(true);
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it("keeps a target folder when only its contents are ignored", () => {
    heavyRun("busy: 0/1 slots");
    const { wt } = worktree("ignored-file");
    writeFileSync(join(wt, ".gitignore"), ".env\n");
    const target = join(wt, "deploy", "target");
    mkdirSync(target, { recursive: true });
    const fixture = join(target, ".env");
    writeFileSync(fixture, "fixture\n");

    const r = run(wt);
    expect(r.status).toBe(0);
    expect(existsSync(fixture)).toBe(true);
    expect(r.out).toContain("Nothing to trim");
  });

  it("changes nothing on a dry run", () => {
    heavyRun("busy: 0/1 slots");
    const { wt } = worktree("dry");
    const r = run("--dry-run", wt);
    expect(r.status).toBe(0);
    expect(r.out).toContain("Would remove node_modules");
    expect(existsSync(join(wt, "node_modules", "pkg", "f"))).toBe(true);
  });

  it("keeps a worktree that a heavy-run check uses", () => {
    const { wt } = worktree("busy");
    heavyRun(`slot 1: 12:00:00 pid=1 cwd=${wt}/pkg cmd=npm test (running: 5s)`);
    const r = run(wt);
    expect(r.status).toBe(1);
    expect(r.out).toContain("a heavy-run check uses it");
    expect(existsSync(join(wt, "node_modules", "pkg", "f"))).toBe(true);
  });

  it("does not match a sibling path that shares the prefix", () => {
    const { wt } = worktree("prefix");
    heavyRun(`slot 1: 12:00:00 pid=1 cwd=${wt}-other cmd=npm test (running: 5s)`);
    expect(run(wt).status).toBe(0);
    expect(existsSync(join(wt, "node_modules"))).toBe(false);
  });

  it("keeps everything when heavy-run status cannot be read", () => {
    heavyRun(null);
    const { wt } = worktree("unknown");
    const r = run(wt);
    expect(r.status).toBe(1);
    expect(r.out).toContain("heavy-run status unknown");
    expect(existsSync(join(wt, "node_modules", "pkg", "f"))).toBe(true);
  });

  it.each(["listing", "index"])("reports an unreadable %s as a failure", (stage) => {
    heavyRun("busy: 0/1 slots");
    const { wt } = worktree(`unreadable-${stage}`);
    const realGit = execFileSync("sh", ["-c", "command -v git"], { env, encoding: "utf8" }).trim();
    const stub = join(bin, "git");
    writeFileSync(
      stub,
      `#!/bin/sh
case "$FAKE_TRIM_STAGE:$*" in
  listing:*" ls-files --others "*) printf 'node_modules/\\000'; exit 128 ;;
  index:*" ls-files --cached "*) exit 128 ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`,
      { mode: 0o755 },
    );
    try {
      const result = spawnSync("bash", [trim, wt], {
        env: { ...env, FAKE_TRIM_STAGE: stage },
        encoding: "utf8",
      });

      expect(result.status).toBe(2);
      expect(result.stdout).toContain(stage === "index" ? "index unreadable" : "ignored files unreadable");
      expect(existsSync(join(wt, "node_modules", "pkg", "f"))).toBe(true);
    } finally {
      rmSync(stub);
    }
  });

  it("never trims the main checkout", () => {
    heavyRun("busy: 0/1 slots");
    const { main } = worktree("main");
    mkdirSync(join(main, "node_modules"));
    const r = run(main);
    expect(r.status).toBe(1);
    expect(r.out).toContain("not a linked worktree");
    expect(existsSync(join(main, "node_modules"))).toBe(true);
  });

  it("skips a symlinked node_modules that points at another checkout", () => {
    heavyRun("busy: 0/1 slots");
    const { main, wt } = worktree("link");
    rmSync(join(wt, "node_modules"), { recursive: true });
    mkdirSync(join(main, "node_modules", "shared"), { recursive: true });
    symlinkSync(join(main, "node_modules"), join(wt, "node_modules"));
    const r = run(wt);
    expect(r.status).toBe(0);
    expect(existsSync(join(main, "node_modules", "shared"))).toBe(true);
    expect(existsSync(join(wt, "node_modules"))).toBe(true);
  });
});

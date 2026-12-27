import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// `producer | grep -q` under pipefail: grep exits at the first match, the producer
// gets SIGPIPE, and a match reads as a failed check.
const HELPERS = join(import.meta.dirname, "..", "..", "revamp", "tests", "helpers.bash");
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(fakes: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "revamp-pipes-"));
  roots.push(dir);
  for (const [name, body] of Object.entries(fakes)) {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  return dir;
}

/** Run a helper with pipefail on, as list-task-gaps.sh does. */
function run(dir: string, script: string, ...args: string[]) {
  // No BASH_ENV or ENV: a host start-up file must not put another tool on PATH.
  const env = { PATH: `${dir}${delimiter}/usr/bin${delimiter}/bin`, HOME: dir, REVAMP_HOME: dir };
  return spawnSync("bash", ["-c", `set -o pipefail; source "$1"; shift; ${script}`, "t", HELPERS, ...args], {
    encoding: "utf8",
    env,
  });
}

// Far more than a pipe buffer, after the line that matches.
const LONG_TAIL = "head -c 2000000 /dev/zero | tr '\\0' '\\n'";

describe("revamp story checks whose grep exits before its input ends", () => {
  it("keeps a native executable native", () => {
    const dir = scratch({ file: `echo 'x: Mach-O 64-bit executable arm64'; ${LONG_TAIL}` });

    expect(run(dir, "is_native_exe /bin/ls").status).toBe(0);
  });

  it("reads a long --help as listing run-dotfiles and run-group", () => {
    const usage = "agentbrew-hook run-dotfiles <id> agentbrew-hook run-group <id>...";
    const dir = scratch({ "agentbrew-hook": `echo '${usage}'; ${LONG_TAIL}` });

    expect(run(dir, "s10_sync_hint 1 1").stdout.trim()).toBe("run agentbrew sync --only hooks");
  });

  it("accepts an archive whose listing goes on after the target", () => {
    const dir = scratch({ tar: `echo wanted/file; ${LONG_TAIL}` });
    const archive = join(dir, "a.tar");
    writeFileSync(archive, "x");
    const sum = createHash("sha256").update("x").digest("hex");

    expect(run(dir, 'restore_archive_holds wanted "$1" "$2"', archive, sum).status).toBe(0);
  });

  it("still rejects an archive that tar cannot read to the end", () => {
    const dir = scratch({ tar: "echo wanted/file; exit 2" });
    const archive = join(dir, "a.tar");
    writeFileSync(archive, "x");
    const sum = createHash("sha256").update("x").digest("hex");

    const result = run(dir, 'restore_archive_holds wanted "$1" "$2" || echo "$RESTORE_WHY"', archive, sum);

    expect(result.stdout.trim()).toBe("wanted is not in its archive");
  });

  it("does not call a file native when file(1) prints a match and then fails", () => {
    const dir = scratch({ file: "echo 'x: Mach-O 64-bit executable arm64'; exit 2" });

    expect(run(dir, "is_native_exe /bin/ls").status).not.toBe(0);
  });

  it("does not trust the usage of a --help that fails", () => {
    const usage = "agentbrew-hook run-dotfiles <id> agentbrew-hook run-group <id>...";
    const dir = scratch({ "agentbrew-hook": `echo '${usage}'; exit 2` });

    expect(run(dir, "s10_sync_hint 1 1").stdout).toContain("agentbrew-hook --help failed");
  });

  it("separates a match, no match and a failed producer", () => {
    const dir = scratch({ broken: "echo wanted; exit 2", long: `echo wanted; ${LONG_TAIL}` });
    const status = (args: string) => run(dir, `match_from ${args}`).status;

    expect([status("-q wanted :: long"), status("-q absent :: long"), status("-q wanted :: broken")]).toEqual([
      0, 1, 2,
    ]);
  });
});

describe("git maintenance registrations when git config cannot be read", () => {
  /** A git whose registration read exits `status`; every other call is logged. */
  function fakeGit(status: number): string {
    return scratch({
      git: `case "$*" in *--get-all*) exit ${status} ;; esac\necho "$*" >>"$HOME/writes"`,
    });
  }

  function writes(dir: string): string {
    const log = join(dir, "writes");
    return existsSync(log) ? readFileSync(log, "utf8") : "";
  }

  function record(dir: string, rows: string): string {
    const path = join(dir, "record.tsv");
    writeFileSync(path, rows);
    return path;
  }

  it("adds a registration when the read says there is none", () => {
    const dir = fakeGit(1);
    const path = record(dir, "");

    expect(run(dir, 'git_maintenance_add "$1" /repo', path).status).toBe(0);
    expect(writes(dir)).toContain("--add maintenance.repo /repo");
  });

  it("adds nothing and notes nothing after a failed read", () => {
    const dir = fakeGit(128);
    const path = record(dir, "");

    const result = run(dir, 'git_maintenance_add "$1" /repo', path);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("git config exit 128");
    expect(writes(dir)).toBe("");
    expect(readFileSync(path, "utf8")).toBe("");
  });

  it("removes nothing after a failed read", () => {
    const dir = fakeGit(128);
    const path = record(dir, "scheduler\tpresent\nadded\t/repo\n");

    const result = run(dir, 'git_maintenance_undo "$1"', path);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("git config exit 128");
    expect(writes(dir)).toBe("");
  });

  it("writes no record after a failed read", () => {
    const result = run(fakeGit(128), "git_maintenance_record");

    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
  });
});

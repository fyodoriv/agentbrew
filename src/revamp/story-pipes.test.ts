import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("pipes nothing into an early-exit grep", () => {
    const piped = readFileSync(HELPERS, "utf8")
      .split("\n")
      .filter((line) => /(^|[^|])\|\s*grep\s+-[a-zA-Z]*[qmL]/.test(line));

    expect(piped).toEqual([]);
  });
});

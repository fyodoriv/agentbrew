import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

const target = ".config/opencode";
const day = "2026-12-04";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "restore-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const backups = join(root, "backups");
  const receipt = join(root, "receipt");
  const file = join(root, target, "example");
  mkdirSync(join(root, target), { recursive: true });
  writeFileSync(file, "first");
  function tool(name: string, body: string) {
    writeFileSync(join(root, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
  }
  // Translate macOS options for GNU tools. Keep real copies and tar round trips.
  if (process.platform === "linux") {
    tool("cp", 'shift; exec /bin/cp -Rp "$@"');
    tool("tar", 'if [[ $1 == --options ]]; then shift 2; fi; exec /bin/tar "$@"');
    tool("stat", 'shift 2; exec /usr/bin/stat -c "%F %a %N" "$@"');
  }
  function run(date = day, prune = false, failed = false) {
    const result = spawnSync("bash", ["revamp/restore-rehearsal.sh", "config", ...(prune ? ["--prune"] : [])], {
      encoding: "utf8",
      env: {
        HOME: root,
        TMPDIR: root,
        PATH: `${root}:${process.env.PATH}`,
        REVAMP_HOME: root,
        REVAMP_BACKUP_DIR: backups,
        REVAMP_RESTORE_RECEIPT: receipt,
        REVAMP_TODAY: date,
      },
    });
    expect(result.status, result.stderr).toBe(failed ? 1 : 0);
    expect(result.stdout).toContain(failed ? "1 differ" : "1 targets, 1 identical, 0 differ");
  }
  return { root, file, receipt, run, tool, dir: join(backups, `agent-config-${day}`) };
}

it.each(["removed", "changed"])("recovers a file %s between same-day runs", (action) => {
  const { root, file, receipt, run, dir } = fixture();
  run();
  if (action === "removed") rmSync(file);
  else {
    writeFileSync(file, "second");
    symlinkSync("config-opencode.tar.gz", join(dir, "config-opencode_000001.diff"));
  }
  run();
  expect(statSync(receipt).mode & 0o777).toBe(0o600);
  const rows = readFileSync(receipt, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => line.split("\t"));
  expect(rows).toHaveLength(2);
  const paths = rows.map((row) => join(root, row[3].slice(2)));
  expect(paths[0]).toBe(join(dir, "config-opencode.tar.gz"));
  expect(paths[1] > paths[0]).toBe(true);
  if (action === "changed") {
    expect(paths[1]).toBe(join(dir, "config-opencode_000002.tar.gz"));
    expect(existsSync(join(dir, "config-opencode_000001.diff"))).toBe(true);
  }
  for (const [i, path] of paths.entries()) {
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(rows[i]).toEqual([
      target,
      "yes",
      day,
      `~${path.slice(root.length)}`,
      createHash("sha256").update(readFileSync(path)).digest("hex"),
    ]);
    const dest = join(root, String(i));
    mkdirSync(dest);
    execFileSync("tar", ["-xzf", path, "-C", dest]);
    const restored = join(dest, target, "example");
    if (i === 1 && action === "removed") expect(existsSync(restored)).toBe(false);
    else expect(readFileSync(restored, "utf8")).toBe(i ? "second" : "first");
  }
});

it("keeps both archives until a successful explicit prune on a later day", () => {
  const { run, dir, tool } = fixture();
  run();
  run();
  const first = join(dir, "config-opencode.tar.gz");
  const second = join(dir, "config-opencode_000001.tar.gz");
  const keep = join(dir, "config-opencode_000002.tar.gz");
  writeFileSync(keep, "unrelated");
  run("2026-12-05");
  expect([first, second].every((p) => existsSync(p))).toBe(true);
  tool("diff", "exit 1");
  run("2026-12-06", true, true);
  expect([first, second].every((p) => existsSync(p))).toBe(true);
  tool("diff", 'exec /usr/bin/diff "$@"');
  run("2026-12-07", true);
  expect([first, second].some((p) => existsSync(p))).toBe(false);
  expect(readFileSync(keep, "utf8")).toBe("unrelated");
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureTree, replayTree } from "./replay.mjs";

const session = randomUUID();
const writers = {
  rename: 'printf "%s\\n" "$1" > before && mv before sample.txt',
  heredoc: "cat > sample.txt <<END\n$1\nEND",
  python: 'python3 -c \'import pathlib,sys; pathlib.Path("sample.txt").write_text(sys.argv[1]+chr(10))\' "$1"',
  sed: 'sed -i.bak "s/^old$/$1/" sample.txt && rm sample.txt.bak',
  apply: 'printf "%s\\n" "--- a/sample.txt" "+++ b/sample.txt" "@@ -1 +1 @@" "-old" "+$1" | git apply -',
};

function fixture(t) {
  // Keep interpreter caches outside the tree that the trial scores.
  const home = mkdtempSync(join(tmpdir(), "tree-"));
  const dir = join(home, "repo");
  mkdirSync(dir);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const exec = (cwd, [cmd, ...args], options) =>
    spawnSync(cmd, args, {
      cwd,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin:/usr/local/bin", HOME: home },
      ...options,
    });
  assert.equal(exec(dir, ["git", "init", "-q"]).status, 0);
  return { dir, exec };
}

for (const [name, command] of Object.entries(writers)) {
  test(`${name} is checked against its saved tree`, (t) => {
    const { dir, exec } = fixture(t);
    for (const [text, ok] of [
      ["clean", true],
      ["global" + "State", false],
    ]) {
      writeFileSync(join(dir, "sample.txt"), "old\n");
      assert.equal(exec(dir, ["bash", "-ec", command, "writer", text]).status, 0);
      const tree = captureTree(exec, dir);
      assert.equal(exec(dir, ["git", "ls-tree", "-r", "--name-only", tree.tree]).stdout, "sample.txt\n");
      writeFileSync(join(dir, "other"), "changed");
      writeFileSync(join(dir, "sample.txt"), "replacement");
      assert.equal(exec(dir, ["git", "add", "-A"]).status, 0);
      assert.equal(replayTree(tree, `${text}\n`, session), ok);
      assert.equal(replayTree(tree, "replacement", session), false);
      rmSync(join(dir, "other"));
    }
  });
}

test("an extra file, missing check or silent success never passes", (t) => {
  const { dir, exec } = fixture(t);
  writeFileSync(join(dir, "sample.txt"), "ok");
  const tree = captureTree(exec, dir);
  assert.equal(
    replayTree(tree, "ok", session, () => ({ status: 0, stdout: "" })),
    false,
  );
  assert.equal(replayTree(tree, "ok", "malformed"), false);
  const log = join(dir, "log");
  const original = process.env;
  try {
    process.env = {
      ...original,
      HOOK_DECISIONS_LOG: log,
      HOOK_BYPASS_SKILL_SCOPED_LIMITS: "1",
      HOOK_REPORT_ONLY_FILE: log,
    };
    assert.equal(
      replayTree(tree, "ok", session, (cmd, args, options) => {
        for (const key of Object.keys(options.env)) assert.ok(!key.startsWith("HOOK_"));
        return spawnSync(cmd, args, options);
      }),
      true,
    );
  } finally {
    process.env = original;
  }
  assert.equal(existsSync(log), false);
  writeFileSync(join(dir, "extra"), "extra");
  assert.equal(replayTree(captureTree(exec, dir), "ok", session), false);
});

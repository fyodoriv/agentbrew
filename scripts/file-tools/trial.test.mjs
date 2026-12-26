import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { attemptTask, measure, report, run, slotDirectory, summary } from "./trial.mjs";

const start = Date.parse("2026-12-27T15:00:00Z");
const usage = { input_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
function scratch(t) {
  const home = mkdtempSync(join(tmpdir(), "pilot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("clones share reservations and damaged results never count as savings", (t) => {
  const home = scratch(t);
  const slots = home;
  let calls = 0;
  const attempt = ({ tools }, i) => {
    calls++;
    assert.equal(readFileSync(join(slots, String(i)), "utf8"), "");
    return { pass: true, replayed: true, tools, ms: 1, usage, num_turns: 4 };
  };
  assert.throws(() => run(home, start, attempt), /window/);
  assert.equal(calls, 0);
  run(home, start + 1, attempt);
  const rows = report(slots);
  assert.deepEqual(measure({ usage, num_turns: 4 }), {
    input: 10,
    uncached: 5,
    cacheReads: 3,
    cacheWrites: 2,
    steps: 4,
  });
  for (const arm of summary(rows)) {
    assert.deepEqual([arm.input, arm.uncached, arm.cacheReads, arm.cacheWrites], [100, 50, 30, 20]);
  }
  writeFileSync(join(slots, "0"), "");
  writeFileSync(join(slots, "1"), "{");
  writeFileSync(join(slots, "0.partial"), "{");
  run(home, start + 1, attempt);
  assert.equal(calls, 30);
  for (const row of report(slots).slice(0, 2)) {
    assert.equal(row.pass, false);
    for (const key of ["input", "uncached", "cacheReads", "cacheWrites", "steps", "ms"]) assert.equal(row[key], null);
  }
  assert.equal(summary(report(slots))[0].savedPercent, null);
});

test("changing HOME cannot buy another set of slots", (t) => {
  const previous = process.env.HOME;
  const slots = slotDirectory();
  try {
    process.env.HOME = scratch(t);
    assert.equal(slotDirectory(), slots);
    assert.equal(slots, join(userInfo().homedir, ".cache/agentbrew/file-tools-trial/slots"));
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
});

test("each arm uses a fresh Git repository and the normal Claude CLI", () => {
  const repos = new Set();
  for (const tools of ["default", "Bash", "Bash,Read"]) {
    const result = attemptTask({ task: "sort", tools }, (cmd, args, { cwd, input }) => {
      assert.equal(cmd, "claude");
      assert.deepEqual(args, [
        "-p",
        "--model",
        "claude-sonnet-5-6",
        "--effort",
        "medium",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--output-format",
        "json",
        ...(tools === "default" ? [] : ["--tools", tools]),
      ]);
      assert.ok(existsSync(join(cwd, ".git")));
      assert.match(input, /Sort lines/);
      assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "pear\napple\nfig\n");
      repos.add(cwd);
      writeFileSync(join(cwd, "sample.txt"), "apple\nfig\npear\n");
      return {
        status: 0,
        stdout: JSON.stringify({ session_id: randomUUID(), usage, num_turns: 2, is_error: false, subtype: "success" }),
      };
    });
    assert.equal(result.pass, true);
    assert.equal(result.replayed, true);
  }
  assert.equal(repos.size, 3);
  for (const repo of repos) assert.equal(existsSync(repo), false);
});

test("interruption consumes a slot and leaves no invented counters", (t) => {
  const home = scratch(t);
  assert.throws(
    () =>
      run(home, start + 1, () => {
        throw Error("interrupted");
      }),
    /interrupted/,
  );
  let calls = 0;
  run(home, start + 1, () => {
    calls++;
    return { pass: true, replayed: true, ms: 1, usage, num_turns: 1 };
  });
  assert.equal(calls, 29);
  assert.equal(report(home)[0].uncached, null);
  assert.throws(() => measure({ usage: { input_tokens: 1 }, num_turns: 1 }), /Incomplete/);
});

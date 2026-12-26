import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { measure, report, run, slotDirectory, summary } from "./trial.mjs";
import { withWorker } from "./worker.mjs";

const start = Date.parse("2026-12-27T15:00:00Z");
const usage = { input_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
function scratch(t) {
  const home = mkdtempSync(join(tmpdir(), "pilot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("clones share reservations and damaged results never count as savings", (t) => {
  const home = scratch(t);
  const slots = slotDirectory(home);
  assert.equal(slots, join(home, ".cache/agentbrew/file-tools-trial/slots"));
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

test("no Claude launch on missing isolation or unverified fresh sign-in", () => {
  for (const failure of ["run", "mkdir", "login", "status", "wrong-config"]) {
    let ran = false;
    const fake = (cmd, args, opts) => {
      assert.equal(cmd, "docker");
      assert.deepEqual(Object.keys(opts.env).sort(), ["DOCKER_CONFIG", "HOME", "PATH", "TMPDIR"]);
      assert.ok(existsSync(opts.env.HOME));
      assert.ok(!args.includes("-p"));
      if (args.includes(failure)) return { status: 1 };
      if (args[0] === "run") {
        assert.ok(args.includes("--read-only"));
        assert.ok(!args.includes("--volume"));
        return { status: 0, stdout: "a".repeat(64) };
      }
      return {
        status: 0,
        stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", configDirectory: "/different" }),
      };
    };
    assert.throws(() =>
      withWorker(() => {
        ran = true;
      }, fake),
    );
    assert.equal(ran, false);
  }
});

function gitOutput(args) {
  if (args.includes("write-tree")) return { status: 0, stdout: "a".repeat(40) };
  if (args.includes("ls-tree")) return { status: 0, stdout: `100644 blob ${"b".repeat(40)}\tsample.txt\0` };
  if (args.includes("cat-file")) return { status: 0, stdout: "apple\nfig\npear\n" };
  return { status: 0, stdout: "" };
}

test("verified worker initializes a fresh repository and restricts Claude", () => {
  const seen = [];
  let clientHome;
  withWorker(
    (attempt) => {
      const row = attempt({ task: "sort", tools: "Bash" }, 0);
      assert.equal(row.pass, true);
      assert.equal(row.usage.input_tokens, 5);
    },
    (cmd, args, { env }) => {
      assert.equal(cmd, "docker");
      clientHome = env.HOME;
      seen.push(args[0]);
      if (args[0] === "run") return { status: 0, stdout: "a".repeat(64) };
      if (args[0] === "rm") return { status: 0 };
      assert.deepEqual(args.slice(5, 11), [
        "/usr/bin/env",
        "-i",
        "PATH=/usr/local/bin:/usr/bin:/bin",
        "HOME=/trial/home",
        "CLAUDE_CONFIG_DIR=/trial/config",
        "TMPDIR=/trial/tmp",
      ]);
      if (args.includes("status"))
        return {
          status: 0,
          stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", configDirectory: "/trial/config" }),
        };
      if (args.includes("git")) return gitOutput(args);
      if (args.includes("init")) assert.match(args.join(" "), /git init/);
      if (args.includes("-p")) {
        assert.equal(args[3], "/trial/repo-0");
        for (const flag of ["--safe-mode", "--strict-mcp-config", "--no-session-persistence"])
          assert.ok(args.includes(flag));
        assert.equal(JSON.parse(args.at(-1)).disableAllHooks, true);
        assert.equal(args[args.indexOf("--tools") + 1], "Bash");
        assert.equal(args[args.indexOf("--model") + 1], "sonnet");
        assert.equal(args[args.indexOf("--effort") + 1], "medium");
        return {
          status: 0,
          stdout: JSON.stringify({
            session_id: randomUUID(),
            usage,
            num_turns: 2,
            is_error: false,
            subtype: "success",
          }),
        };
      }
      return { status: 0, stdout: "" };
    },
  );
  assert.equal(seen.at(-1), "rm");
  assert.equal(existsSync(clientHome), false);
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
  assert.equal(report(slotDirectory(home))[0].uncached, null);
  assert.throws(() => measure({ usage: { input_tokens: 1 }, num_turns: 1 }), /Incomplete/);
});

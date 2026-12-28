import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { attemptTask, measure, report, run, slotDirectory, summary } from "./trial.mjs";

const start = Date.parse("2026-12-27T15:00:00Z");
const stateChange = '{"type":"system","subtype":"session_state_changed"}\n';
function fakeClaude(first) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stdout.write(stateChange);
  child.stdout.write(`${JSON.stringify(first)}\n`);
  child.kill = (signal) => {
    child.killed = signal;
    child.stdout.end();
    child.emit("close", null, signal);
  };
  return child;
}

test("premature output or unexpected tools stop the process and pilot immediately", async (t) => {
  const init = { type: "system", subtype: "init", tools: ["Bash", "Read", "Edit", "Write", "Glob", "Grep"] };
  for (const [tools, first] of [
    ["default", { type: "assistant" }],
    ["default", { type: "result" }],
    ["default", { ...init, tools: [...init.tools, "mcp__artifact__create"] }],
    ["default", { ...init, mcp_servers: [{ name: "artifact" }] }],
    ["Bash", { ...init, tools: ["Bash", "Read"] }],
    ["Bash,Read", { ...init, tools: ["Bash", "Read", "Edit"] }],
    ["Bash,Read", { ...init, tools: ["Bash"] }],
    ["Bash,Read,Edit,Write", init],
  ]) {
    const dir = scratch(t);
    const child = fakeClaude(first);
    await assert.rejects(
      run(dir, start + 1, ({ task }) => attemptTask({ task, tools }, () => child)),
      /init/,
    );
    assert.equal(child.killed, "SIGKILL");
    assert.equal(report(dir)[0].input, null);
    assert.equal(existsSync(join(dir, "1")), false);
  }
});
const usage = { input_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
function scratch(t) {
  const home = mkdtempSync(join(tmpdir(), "pilot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("clones share reservations and damaged results never count as savings", async (t) => {
  const home = scratch(t);
  const slots = home;
  let calls = 0;
  const attempt = ({ tools }, i) => {
    calls++;
    assert.equal(readFileSync(join(slots, String(i)), "utf8"), "");
    return { pass: true, replayed: true, tools, ms: 1, usage, num_turns: 4 };
  };
  await assert.rejects(() => run(home, start, attempt), /window/);
  assert.equal(calls, 0);
  await run(home, start + 1, attempt);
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
  await run(home, start + 1, attempt);
  assert.equal(calls, 40);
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

test("each arm uses a fresh Git repository and the normal Claude CLI", async () => {
  const repos = new Set();
  for (const tools of ["default", "Bash", "Bash,Read", "Bash,Read,Edit,Write"]) {
    const result = await attemptTask({ task: "sort", tools }, (cmd, args, { cwd }) => {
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
        "stream-json",
        "--verbose",
        "--settings",
        '{"enableArtifact":false}',
        "--permission-mode",
        "acceptEdits",
        "--allowedTools",
        "Bash",
        "Read",
        "Edit",
        "Write",
        "Glob",
        "Grep",
        ...(tools === "default" ? [] : ["--tools", tools]),
      ]);
      assert.ok(existsSync(join(cwd, ".git")));

      assert.equal(readFileSync(join(cwd, "sample.txt"), "utf8"), "pear\napple\nfig\n");
      repos.add(cwd);
      writeFileSync(join(cwd, "sample.txt"), "apple\nfig\npear\n");
      const visible =
        tools === "default" ? ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "TodoWrite"] : tools.split(",");
      const child = fakeClaude({ type: "system", subtype: "init", tools: visible, mcp_servers: [] });
      child.stdin.on("finish", () => {
        assert.match(child.stdin.read().toString(), /Sort lines/);
        child.stdout.write(
          `${JSON.stringify({
            type: "result",
            session_id: randomUUID(),
            usage,
            num_turns: 2,
            is_error: false,
            subtype: "success",
          })}\n`,
        );
        child.stdout.end(stateChange);
        setImmediate(() => child.emit("close", 0));
      });
      return child;
    });
    assert.equal(result.pass, true);
    assert.equal(result.replayed, true);
  }
  assert.equal(repos.size, 4);
  for (const repo of repos) assert.equal(existsSync(repo), false);
});

test("interruption consumes a slot and leaves no invented counters", async (t) => {
  const home = scratch(t);
  await assert.rejects(
    () =>
      run(home, start + 1, () => {
        throw Error("interrupted");
      }),
    /interrupted/,
  );
  let calls = 0;
  await run(home, start + 1, () => {
    calls++;
    return { pass: true, replayed: true, ms: 1, usage, num_turns: 1 };
  });
  assert.equal(calls, 39);
  assert.equal(report(home)[0].uncached, null);
  assert.throws(() => measure({ usage: { input_tokens: 1 }, num_turns: 1 }), /Incomplete/);
});

test("Codex rotates three repetitions and scores cached input once", async (t) => {
  const { codexPlan, codexUsage } = await import("./codex.mjs");
  assert.equal(codexPlan.length, 90);
  assert.equal(new Set(codexPlan.map(({ task, tools, repeat }) => [task, tools, repeat].join("/"))).size, 90);
  const slots = scratch(t);
  const usage = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 12 };
  const counters = codexUsage(usage, 3);
  assert.deepEqual(counters, { input: 100, cacheReads: 80, output: 12, steps: 3 });
  assert.throws(() => codexUsage({ ...usage, cached_input_tokens: 101 }, 3));
  assert.throws(() => codexUsage({}, 3));
  let calls = 0;
  const fake = () => {
    calls++;
    return { pass: true, replayed: true, ms: 1000, ...counters };
  };
  await run(slots, start + 1, fake, codexPlan);
  await run(slots, start + 1, fake, codexPlan);
  assert.equal(calls, 90);
  const rows = report(slots, codexPlan);
  assert.equal(rows.length, 90);
  for (const arm of summary(rows)) {
    assert.deepEqual([arm.pass, arm.input, arm.cacheReads, arm.output, arm.steps], [30, 3000, 2400, 360, 90]);
  }
  writeFileSync(join(slots, "0"), "");
  assert.equal(summary(report(slots, codexPlan))[0].savedPercent, null);
});

test("Codex replays the tree and keeps only counters for each tool set", async () => {
  const { parseCodex } = await import("./codex.mjs");
  const events = [
    { type: "thread.started", thread_id: randomUUID() },
    { type: "item.completed", item: { type: "error" } },
    { type: "turn.started" },
    { type: "item.started", item: { type: "command_execution" } },
    { type: "item.completed", item: { type: "command_execution" } },
    { type: "item.completed", item: { type: "reasoning" } },
    { type: "item.completed", item: { type: "agent_message" } },
    { type: "turn.completed", usage: { input_tokens: 19, cached_input_tokens: 10, output_tokens: 8 } },
  ].map((event) => JSON.stringify(event));
  await assert.rejects(parseCodex(events.slice(1)));
  await assert.rejects(parseCodex(events.slice(0, -1)));
  await assert.rejects(parseCodex([...events, events.at(-1)]));
  await assert.rejects(parseCodex([...events.slice(0, 3), '{"type":"turn.failed"}']));
  for (const tools of ["default", "no-mcp", "minimal"]) {
    const result = await attemptTask({ task: "sort", tools, repeat: 1 }, (cmd, args, { cwd }) => {
      assert.equal(cmd, "codex");
      assert.equal(args[0], "exec");
      for (const flag of ["--ephemeral", "--json", "workspace-write", "gpt-6.3-astra", "model_reasoning_effort=medium"])
        assert.ok(args.includes(flag));
      assert.equal(args.includes("--ignore-user-config"), tools !== "default");
      assert.equal(args.includes("apps"), tools !== "default");
      assert.equal(args.includes("view_image"), tools === "minimal");
      assert.equal(args.includes('web_search="disabled"'), tools === "minimal");
      writeFileSync(join(cwd, "sample.txt"), "apple\nfig\npear\n");
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stdin.on("finish", () => {
        assert.match(child.stdin.read().toString(), /Sort lines/);
        child.stdout.end(events.join("\n"));
        setImmediate(() => child.emit("close", 0));
      });
      return child;
    });
    assert.deepEqual(result, {
      pass: true,
      replayed: true,
      ms: result.ms,
      input: 19,
      cacheReads: 10,
      output: 8,
      steps: 2,
    });
  }
});

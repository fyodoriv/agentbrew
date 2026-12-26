import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { tasks } from "./tasks.mjs";
import { measure, run, score } from "./trial.mjs";

test("the pilot charges failed attempts and never restarts a reserved slot", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const response = {
    usage: { input_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    num_turns: 4,
    subtype: "success",
    is_error: false,
  };
  const launch = (cmd, args, { cwd, input }) => {
    calls++;
    assert.equal(cmd, "claude");
    assert.equal(args[args.indexOf("--model") + 1], "sonnet");
    assert.equal(args[args.indexOf("--effort") + 1], "medium");
    const task = tasks.find(([, , instruction]) => input.includes(instruction));
    const path = join(cwd, "sample.txt");
    assert.equal(readFileSync(path, "utf8"), task[1] + "\n");
    assert.equal(score(cwd, task[3], response), false);
    if (calls === 1) return { status: 1, stdout: "" };
    writeFileSync(path, task[3] + "\n");
    return { status: 0, stdout: JSON.stringify(response) };
  };
  const start = Date.parse("2026-12-27T15:00:00Z");
  assert.throws(() => run(dir, start, launch), /window/);
  assert.equal(calls, 0);
  assert.throws(() => run(dir, start + 1, launch), /metrics/);
  run(dir, start + 1, launch);
  run(dir, start + 1, launch);
  assert.equal(calls, 30);
  assert.equal(JSON.parse(readFileSync(join(dir, "0"))).pass, false);
  assert.equal(JSON.parse(readFileSync(join(dir, "29"))).pass, true);
  assert.deepEqual(measure(response), { input: 10, uncached: 5, steps: 4 });
});

test("missing usage never looks like savings", async () => {
  const { summary } = await import("./trial.mjs");
  const rows = summary([
    { tools: "default", input: 100 },
    { tools: "Bash", input: 80 },
    { tools: "Bash,Read", input: null },
  ]);
  assert.equal(Math.round(rows[1].savedPercent), 20);
  assert.equal(rows[2].savedPercent, null);
});

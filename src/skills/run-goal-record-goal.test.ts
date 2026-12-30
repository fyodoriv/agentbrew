import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Issue 2131: nothing wrote the goal record that revamp story S02 reads.
const skillRoot = join(process.cwd(), "skill-plugins", "workflow", "run-goal");
const script = join(skillRoot, "scripts", "record-goal.py");
const helpers = join(process.cwd(), "revamp", "tests", "helpers.bash");
const scratch = mkdtempSync(join(tmpdir(), "run-goal-record-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SESSION = "1e0f31e5-20f0-40ee-b049-e53095df0e8e";

function dir(): string {
  return mkdtempSync(join(scratch, "case-"));
}

function retro(d: string, body: string, session = SESSION): string {
  const path = join(d, `${session}.retro.md`);
  writeFileSync(path, body);
  return path;
}

function run(...args: string[]) {
  return spawnSync("python3", ["-I", script, ...args], { encoding: "utf-8" });
}

function lines(log: string): Record<string, unknown>[] {
  return readFileSync(log, "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

// A started Python process that waits for one signal (the end of its stdin), then runs `code`.
async function waiting(code: string, ...args: string[]): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn("python3", ["-I", "-c", code, ...args]);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return child;
}

function exit(child: ChildProcessWithoutNullStreams): Promise<number | null> {
  return new Promise((resolve) => child.on("close", resolve));
}

const WRITER = `
import argparse, datetime, json, re, runpy, sys, tempfile
print("ready", flush=True)
sys.stdin.read()
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

const HOLDER = `
import fcntl, sys
lock = open(sys.argv[1], "a")
fcntl.flock(lock, fcntl.LOCK_EX)
print("held", flush=True)
sys.stdin.read()
`;

// Twenty rounds of two processes, and one wait of 10 seconds for the lock.
const RACE_TIMEOUT = 120_000;
const LOCK_TIMEOUT = 60_000;

describe("run-goal record-goal.py", () => {
  // Issue 3240: two goals that ended at the same time both said success, and one record was lost.
  it(
    "keeps both records when two processes write at the same time, 20 rounds",
    async () => {
      const d = dir();
      // Many earlier lines make the read and the change slow enough to overlap.
      const earlier = Array.from({ length: 4000 }, (_, i) => `{"goal":"old${i}","finished":"2026-01-01"}`);
      for (let round = 0; round < 20; round++) {
        const log = join(d, `round-${round}.jsonl`);
        writeFileSync(log, `${earlier.join("\n")}\n`);
        const writers = await Promise.all(
          ["aaaaaaaa", "bbbbbbbb"].map((goal) =>
            waiting(WRITER, script, "--goal", goal, "--outcome", "success", "--skill-edits", "0", "--log", log),
          ),
        );
        const codes = writers.map(exit);
        for (const w of writers) w.stdin.end();
        expect(await Promise.all(codes)).toEqual([0, 0]);
        const goals = lines(log).map((l) => l.goal);
        expect(goals.slice(-2).sort(), `round ${round}`).toEqual(["aaaaaaaa", "bbbbbbbb"]);
        expect(goals).toHaveLength(earlier.length + 2);
      }
    },
    RACE_TIMEOUT,
  );

  it(
    "writes nothing and exits 1 when the lock cannot be had within 10 seconds",
    async () => {
      const log = join(dir(), "goal-retros.jsonl");
      const holder = await waiting(HOLDER, `${log}.lock`);
      const released = exit(holder);
      try {
        const r = run("--goal", "abcd1234", "--outcome", "success", "--skill-edits", "0", "--log", log);
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/record-goal: .*lock.*10 s.*nothing written/);
        expect(existsSync(log)).toBe(false);
      } finally {
        holder.stdin.end();
        await released;
      }
      expect(run("--goal", "abcd1234", "--outcome", "success", "--skill-edits", "0", "--log", log).status).toBe(0);
    },
    LOCK_TIMEOUT,
  );

  it("writes one line from a met retro: short id, date, success, edit count, no goal text", () => {
    const d = dir();
    const log = join(d, "state", "goal-retros.jsonl");
    const r = run(
      "--retro",
      retro(d, "# Retro: ship the secret widget\n\nGoal result: met (3/3 met)\n- run-goal: goal met, no edit\n"),
      "--skill-edits",
      "0",
      "--finished",
      "2026-12-14",
      "--log",
      log,
    );
    expect(r.status).toBe(0);
    expect(lines(log)).toEqual([{ goal: "1e0f31e5", finished: "2026-12-14", outcome: "success", skill_edits: 0 }]);
    expect(readFileSync(log, "utf-8")).not.toContain("widget");
  });

  it("maps partly met and blocked to outcomes that are not success", () => {
    const d = dir();
    const log = join(d, "goal-retros.jsonl");
    run("--retro", retro(d, "**Goal result:** partly met (2/3)\n", "aaaaaaaa-1"), "--skill-edits", "1", "--log", log);
    run("--retro", retro(d, "- Goal result: blocked (no login)\n", "bbbbbbbb-2"), "--skill-edits", "0", "--log", log);
    expect(lines(log).map((l) => [l.goal, l.outcome])).toEqual([
      ["aaaaaaaa", "partial"],
      ["bbbbbbbb", "blocked"],
    ]);
  });

  it("writes nothing for a goal still in progress or with no result", () => {
    const d = dir();
    const log = join(d, "goal-retros.jsonl");
    for (const body of [
      "Goal result: in progress (workers running)\n",
      "# Retro\n- not a result: Goal result: met\n",
    ]) {
      const r = run("--retro", retro(d, body), "--skill-edits", "0", "--log", log);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("nothing written");
    }
    expect(existsSync(log)).toBe(false);
  });

  it("replaces the line of a resumed goal and keeps other lines byte for byte", () => {
    const d = dir();
    const log = join(d, "goal-retros.jsonl");
    const other = '{"goal": "cccccccc", "finished": "2026-12-01", "outcome": "success", "skill_edits": 2}';
    writeFileSync(log, `${other}\nnot json\n`);
    const path = retro(d, "Goal result: partly met\n");
    run("--retro", path, "--skill-edits", "2", "--finished", "2026-12-10", "--log", log);
    writeFileSync(path, "Goal result: in progress\nGoal result: met\n");
    run("--retro", path, "--skill-edits", "0", "--finished", "2026-12-11", "--log", log);
    const text = readFileSync(log, "utf-8").split("\n");
    expect(text.slice(0, 2)).toEqual([other, "not json"]);
    expect(text.filter((l) => l.includes("1e0f31e5"))).toEqual([
      '{"goal":"1e0f31e5","finished":"2026-12-11","outcome":"success","skill_edits":0}',
    ]);
  });

  it("refuses goal text as the id, an impossible date and a negative count", () => {
    const d = dir();
    const log = join(d, "goal-retros.jsonl");
    const base = ["--outcome", "success", "--log", log];
    expect(run("--goal", "ship the widget", "--skill-edits", "0", ...base).status).toBe(1);
    expect(run("--goal", "abcd1234", "--skill-edits", "0", "--finished", "2026-02-30", ...base).status).toBe(2);
    expect(run("--goal", "abcd1234", "--skill-edits", "-1", ...base).status).toBe(2);
    expect(existsSync(log)).toBe(false);
    const file = join(d, "a-file");
    writeFileSync(file, "");
    const blocked = run(
      "--goal",
      "abcd1234",
      "--outcome",
      "success",
      "--skill-edits",
      "0",
      "--log",
      join(file, "g.jsonl"),
    );
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("cannot write goal record");
    expect(run("--goal", "abcd1234", "--skill-edits", "0", ...base).status).toBe(0);
  });

  it("feeds revamp story S02: its clean-goal count reads the recorded line", () => {
    const d = dir();
    const log = join(d, "goal-retros.jsonl");
    run("--retro", retro(d, "Goal result: met\n"), "--skill-edits", "0", "--finished", "2026-12-10", "--log", log);
    run("--goal", "dddddddd", "--outcome", "success", "--skill-edits", "3", "--finished", "2026-12-10", "--log", log);
    const env: NodeJS.ProcessEnv = { ...process.env, REVAMP_HOME: d, REVAMP_TODAY: "2026-12-15", REVAMP_GOAL_LOG: log };
    delete env.BASH_ENV;
    delete env.ENV;
    const r = spawnSync("bash", ["-c", 'source "$1"; clean_goals_28d', "_", helpers], { encoding: "utf-8", env });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("1");
  });
});

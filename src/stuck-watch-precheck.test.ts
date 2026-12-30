import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const script = join(__dirname, "..", "scripts", "stuck-watch-precheck.mjs");
const RUN = 0;
const SKIP = 10;
// This test starts many real checks at once, and a hosted runner starts them slowly.
const CONCURRENT_TRIM_TIMEOUT_MS = 25_000;
const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;

describe("stuck watch precheck", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "stuck-watch-"));
    fake(
      "orca",
      `case "$2" in ps) cat "${dir}/ps.json" ;; *) case "$*" in *--cursor*) cat "${dir}/page2.json" ;; *) cat "${dir}/workers.json" ;; esac ;; esac`,
    );
    fake("dashboard", "echo 'all dashboards answer'");
    seed([], []);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function fake(name: string, body: string): void {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }

  function seed(agents: object[], workers: object[], nextCursor?: string): void {
    const reply = (result: object) => JSON.stringify({ ok: true, result });
    writeFileSync(join(dir, "ps.json"), reply({ worktrees: [{ worktreeId: "w1", agents }], truncated: false }));
    writeFileSync(join(dir, "workers.json"), reply({ workers, page: { nextCursor } }));
  }

  function checkEnv(load: number, extra: NodeJS.ProcessEnv) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      STUCK_WATCH_ORCA: join(dir, "orca"),
      STUCK_WATCH_DASHBOARD: join(dir, "dashboard"),
      STUCK_WATCH_LOAD: String(load),
      ...extra,
    };
    delete env.BASH_ENV;
    delete env.ENV;
    return env;
  }

  function precheck(load = 1, args: string[] = [], extra: NodeJS.ProcessEnv = {}) {
    const env = checkEnv(load, extra);
    const result = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
    return { status: result.status, out: result.stdout.trim() };
  }

  const agent = (state: string, updatedMinutesAgo: number, session = "s1") => ({
    paneKey: session,
    orcaSessionId: session,
    state,
    updatedAt: minutesAgo(updatedMinutesAgo),
  });
  const worker = (workerState: string, verdict: string, session = "s1") => ({
    dispatchId: "ctx_1",
    workerState,
    resource: { endpointIncarnation: `structured:${session}` },
    projection: { liveness: { verdict } },
  });
  const statePath = () => join(dir, ".config", "agentbrew", "stuck-watch.json");

  function shiftState(minutes: number): void {
    const state = JSON.parse(readFileSync(statePath(), "utf8")) as Record<string, number>;
    for (const key of Object.keys(state)) state[key] = minutesAgo(minutes);
    writeFileSync(statePath(), JSON.stringify(state));
  }

  const logPath = () => join(dir, ".config", "agentbrew", "stuck-watch.jsonl");

  it.each([
    [60, true, SKIP],
    [200, true, RUN],
    [20, false, RUN],
  ] as const)("checks a live worker after %i minutes with background work %s", (minutes, active, expected) => {
    const children = active ? [{ state: "working" }] : [];
    seed([{ ...agent("working", minutes), children }], [worker("ready", "live")]);
    expect(precheck().status).toBe(expected);
  });

  it.each([
    undefined,
    "# No saved settings\n",
    "stuckQueuedMinutes: '60'\n",
  ])("uses quiet defaults with state %j", (state) => {
    if (state !== undefined) {
      mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
      writeFileSync(join(dir, ".config", "agentbrew", "state.yaml"), state);
    }
    fake("heavy-run", "echo 'free: 0/1 slots busy'");
    seed(
      [
        agent("working", 14),
        { ...agent("working", 60, "s2"), children: [{ state: "working" }] },
        agent("waiting", 200, "s3"),
      ],
      [worker("ready", "live", "s2"), worker("ready", "live", "s3")],
    );
    const env = checkEnv(1, { STUCK_WATCH_HEAVY_RUN: join(dir, "heavy-run") });
    const list = spawnSync(process.execPath, [script, "--list", "--dry-run"], { env, encoding: "utf8" });
    const watch = spawnSync(process.execPath, [script, "--scheduled", "--dry-run"], { env, encoding: "utf8" });
    expect(list.status).toBe(RUN);
    expect(list.stdout.trim()).toBe("nothing is stuck");
    expect(watch.status).toBe(SKIP);
    expect(existsSync(statePath())).toBe(false);
    expect(existsSync(logPath())).toBe(false);
    expect(list.stderr).toBe("");
    expect(watch.stderr).toBe("");
  });

  it("applies both custom limits without warnings", () => {
    mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
    writeFileSync(
      join(dir, ".config", "agentbrew", "state.yaml"),
      "'stuckWorkingMinutes': '5' # ordinary work\nstuckBackgroundMinutes: 720\n",
    );
    seed([agent("working", 6), { ...agent("working", 200, "s2"), children: [{ state: "working" }] }], []);
    const result = spawnSync(process.execPath, [script, "--dry-run"], { env: checkEnv(1, {}), encoding: "utf8" });
    expect(result.status).toBe(RUN);
    expect(result.stdout.trim()).toMatch(/^run: agent:s1:\d+$/);
    expect(result.stderr).toBe("");
  });

  it("reports unreadable settings once and still checks for stuck sessions", () => {
    mkdirSync(join(dir, ".config", "agentbrew", "state.yaml"), { recursive: true });
    seed([agent("working", 20)], []);
    const result = spawnSync(process.execPath, [script, "--dry-run"], { env: checkEnv(1, {}), encoding: "utf8" });
    expect(result.status).toBe(RUN);
    expect(result.stderr.trim()).toBe("Cannot read state.yaml. Using the default stuck watch limits.");
  });

  it.each([
    ["stuckWorkingMinutes: null\n", "stuckWorkingMinutes", 15],
    ["'stuckBackgroundMinutes': null\n", "stuckBackgroundMinutes", 180],
    ['"stuckWorkingMinutes": null\n', "stuckWorkingMinutes", 15],
  ])("warns only for the explicit null in %j", (state, key, fallback) => {
    mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
    writeFileSync(join(dir, ".config", "agentbrew", "state.yaml"), state);
    const result = spawnSync(process.execPath, [script, "--scheduled", "--dry-run"], {
      env: checkEnv(1, {}),
      encoding: "utf8",
    });
    expect(result.status).toBe(SKIP);
    expect(result.stderr.trim()).toBe(`${key} must be 5 to 720 minutes. Using the default of ${fallback} minutes.`);
  });

  it("warns once for malformed YAML without printing its content", () => {
    mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
    writeFileSync(join(dir, ".config", "agentbrew", "state.yaml"), "agents: [ # fixture-content-marker\n");
    seed([agent("working", 20)], []);
    const result = spawnSync(process.execPath, [script, "--scheduled", "--dry-run"], {
      env: checkEnv(1, {}),
      encoding: "utf8",
    });
    expect(result.status).toBe(RUN);
    expect(result.stderr.trim()).toBe(
      "Cannot parse state.yaml as a YAML mapping. Using the default stuck watch limits.",
    );
    expect(existsSync(logPath())).toBe(false);
  });

  it.each(["0", "4", "721", "9".repeat(400), "text", ""])("falls back for out-of-range limits", (value) => {
    mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
    writeFileSync(
      join(dir, ".config", "agentbrew", "state.yaml"),
      `stuckWorkingMinutes: ${value}\nstuckBackgroundMinutes: ${value}\n`,
    );
    const result = spawnSync(process.execPath, [script], { env: checkEnv(1, {}), encoding: "utf8" });
    expect(result.stderr.trim().split("\n")).toEqual([
      "stuckWorkingMinutes must be 5 to 720 minutes. Using the default of 15 minutes.",
      "stuckBackgroundMinutes must be 5 to 720 minutes. Using the default of 180 minutes.",
    ]);
    seed([agent("working", 20)], []);
    expect(precheck().status).toBe(RUN);
    seed([{ ...agent("working", 200), children: [{ state: "working" }] }], []);
    expect(precheck().status).toBe(RUN);
  });

  it("still reports a standalone agent silent for 13 hours at the longest limit", () => {
    mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
    writeFileSync(join(dir, ".config", "agentbrew", "state.yaml"), "stuckWorkingMinutes: 720");
    seed([agent("working", 719)], []);
    expect(precheck().status).toBe(SKIP);
    seed([agent("working", 13 * 60)], []);
    expect(precheck().out).toMatch(/^run: agent:/);
  });

  function startCheck(args: string[] = [script]) {
    return new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, args, { env: checkEnv(1, {}), stdio: "ignore" });
      child.on("error", reject);
      child.on("close", resolve);
    });
  }

  it("keeps every concurrent append", async () => {
    const checks = Array.from({ length: 6 }, () => startCheck());
    expect(await Promise.all(checks)).toEqual(checks.map(() => SKIP));
    const lines = readFileSync(logPath(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(checks.length);
    for (const line of lines) expect(JSON.parse(line).decision).toBe("skip");
  });

  it(
    "keeps recent decisions and 20 appends during scheduled replacement",
    async () => {
      mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
      const recent = [60, 120, 180].map((age) => JSON.stringify({ time: minutesAgo(age), decision: "run" }));
      writeFileSync(logPath(), `${'{"time":0}\n'.repeat(50000)}${recent.join("\n")}\n`);
      // Pause just before the rename, after any final size check.
      const pause = join(dir, "pause.cjs");
      writeFileSync(
        pause,
        `
      const fs = require("node:fs");
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        fs.writeFileSync(to + ".ready", "");
        const stop = Date.now() + 15000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(to + ".resume") && Date.now() < stop) Atomics.wait(wait, 0, 0, 10);
        rename(from, to);
      };
      require("node:module").syncBuiltinESMExports();
    `,
      );
      const scheduled = startCheck(["--require", pause, script, "--scheduled"]);
      try {
        await vi.waitFor(() => expect(existsSync(`${logPath()}.ready`)).toBe(true), { timeout: 5000 });
        const checks = Array.from({ length: 20 }, () => startCheck());
        expect(await Promise.all(checks)).toEqual(checks.map(() => SKIP));
      } finally {
        writeFileSync(`${logPath()}.resume`, "");
        expect(await scheduled).toBe(SKIP);
      }
      const lines = readFileSync(logPath(), "utf8").trim().split("\n");
      expect(lines.slice(0, recent.length)).toEqual(recent);
      const decisions = lines.slice(recent.length).map((line) => JSON.parse(line).decision);
      expect(decisions).toEqual(Array(21).fill("skip"));
    },
    CONCURRENT_TRIM_TIMEOUT_MS,
  );

  it("records only decision counts and drops old rows", () => {
    seed([agent("working", 20)], [worker("ready", "live")]);
    fake("dashboard", "echo unavailable; exit 1");
    precheck(41);
    const row = JSON.parse(readFileSync(logPath(), "utf8"));
    expect(row).toEqual({
      time: expect.any(Number),
      decision: "run",
      load: 1,
      dashboard: 1,
      agent: 1,
      worker: 1,
    });
    const expired = `${JSON.stringify({ ...row, time: minutesAgo(31 * 1440) })}\n`;
    writeFileSync(logPath(), expired);
    expect(precheck(41).status).toBe(SKIP);
    expect(readFileSync(logPath(), "utf8")).toMatch(/^.+\n.+\n$/);
    writeFileSync(logPath(), `${expired.repeat(7000)}${JSON.stringify(row)}\n`);
    expect(precheck(41).status).toBe(SKIP);
    expect(readFileSync(logPath(), "utf8").startsWith(expired)).toBe(true);
    expect(precheck(41, ["--scheduled"]).status).toBe(SKIP);
    const rows = readFileSync(logPath(), "utf8").trim().split("\n");
    expect(rows).toHaveLength(3);
    expect(JSON.parse(rows[0])).toEqual(row);
    expect(JSON.parse(rows[1])).toEqual({ ...row, time: expect.any(Number), decision: "skip" });
  });

  it("skips when nothing is stuck", () => {
    seed(
      [agent("working", 1), agent("done", 90, "s2")],
      [worker("succeeded", "unverifiable"), worker("ready", "live")],
    );
    expect(precheck()).toEqual({ status: SKIP, out: "skip: nothing to look at" });
  });

  it.each(["blocked", "waiting"])("stays quiet for a %s session, which waits for a person", (state) => {
    seed([agent(state, 90)], [worker("ready", "live")]);
    expect(precheck().status).toBe(SKIP);
  });

  it.each(["errored", undefined])("runs for the unknown state %s", (state) => {
    seed([{ ...agent("working", 1), state }], []);
    expect(precheck().out).toMatch(/^run: agent:s1:/);
  });

  it("runs for a session with no update time", () => {
    seed([{ ...agent("working", 1), updatedAt: undefined }], []);
    expect(precheck().status).toBe(RUN);
  });

  it("runs for a seeded stuck session, once until the repeat time", () => {
    seed([agent("working", 16)], []);
    expect(precheck().status).toBe(RUN);
    shiftState(59);
    expect(precheck().status).toBe(SKIP);
    shiftState(61);
    expect(precheck().status).toBe(RUN);
  });

  it("forgets a signal when the clock went back", () => {
    seed([agent("working", 16)], []);
    expect(precheck().status).toBe(RUN);
    shiftState(-30);
    expect(precheck().status).toBe(RUN);
  });

  it("runs again at once when the same session stalls a second time", () => {
    seed([agent("working", 40)], []);
    expect(precheck().status).toBe(RUN);
    seed([agent("working", 20)], []);
    expect(precheck().status).toBe(RUN);
  });

  it.each([
    ["an unfinished worker that is not live", worker("ready", "unverifiable"), [agent("working", 1)]],
    ["a silent worker beside a busy session", worker("ready", "live"), [agent("done", 20), agent("working", 1, "s2")]],
    ["a worker with no matching session", worker("ready", "live", "gone"), [agent("working", 1)]],
  ])("runs for %s", (_name, stuck, agents) => {
    seed(agents, [stuck]);
    expect(precheck().out).toMatch(/^run: worker:ctx_1:/);
  });

  it("reads later pages of the worker list", () => {
    seed([], [], "next");
    writeFileSync(
      join(dir, "page2.json"),
      JSON.stringify({ ok: true, result: { workers: [worker("ready", "exited")] } }),
    );
    expect(precheck().out).toMatch(/^run: worker:ctx_1:/);
  });

  it("runs for high load once, also when the load crosses the limit again", () => {
    expect(precheck(41)).toEqual({ status: RUN, out: "run: load" });
    expect(precheck(1).status).toBe(SKIP);
    expect(precheck(41).status).toBe(SKIP);
  });

  it("runs when a dashboard is down", () => {
    fake("dashboard", "echo 'down: agentsview'; exit 1");
    expect(precheck()).toEqual({ status: RUN, out: "run: dashboard:down: agentsview" });
  });

  it("runs when Orca cannot answer", () => {
    fake("orca", "exit 1");
    const result = precheck();
    expect(result.status).toBe(RUN);
    expect(result.out).toContain("orca");
    expect(JSON.parse(readFileSync(logPath(), "utf8"))).toMatchObject({ decision: "run", error: true });
  });

  it.each([
    ["a cut answer", `echo '{"ok":true,"result":{"worktrees":[{"title":"private words'`],
    ["text that is not JSON", "echo private words"],
  ])("runs on %s and does not quote it", (_name, body) => {
    fake("orca", body);
    const result = precheck();
    expect(result.status).toBe(RUN);
    expect(result.out).toContain("not JSON");
    expect(result.out).not.toContain("private");
  });

  it("runs when the check takes too long", () => {
    fake("orca", "exec sleep 5");
    const result = precheck(1, [], { STUCK_WATCH_DEADLINE_MS: "200" });
    expect(result).toEqual({ status: RUN, out: "run: the check took too long" });
  });

  it("changes no state on a dry run", () => {
    seed([agent("working", 16)], []);
    expect(precheck(1, ["--dry-run"]).status).toBe(RUN);
    expect(existsSync(statePath())).toBe(false);
    expect(existsSync(logPath())).toBe(false);
  });

  describe("--list", () => {
    const queueDir = () => join(dir, "heavy", "queue");
    const snapshot = () => readdirSync(dir, { recursive: true }).sort();

    function listed(prState = "open", extra: NodeJS.ProcessEnv = {}) {
      const file = join(dir, "ps.json");
      const reply = JSON.parse(readFileSync(file, "utf8"));
      Object.assign(reply.result.worktrees[0], {
        repo: "app",
        path: "/w/fix-1",
        linkedPR: { number: 7, state: prState },
      });
      writeFileSync(file, JSON.stringify(reply));
      return precheck(1, ["--list"], {
        STUCK_WATCH_HEAVY_RUN: join(dir, "heavy-run"),
        HEAVY_RUN_DIR: join(dir, "heavy"),
        ...extra,
      });
    }

    function queue(waitedMinutes: number): void {
      mkdirSync(queueDir(), { recursive: true });
      const ticket = join(queueDir(), "0000000003-4242");
      writeFileSync(ticket, "pid=4242 secret-command\n");
      const since = new Date(minutesAgo(waitedMinutes));
      utimesSync(ticket, since, since);
      fake("heavy-run", "echo 'busy: 1/1 slots'; echo 'queue 1: pid=4242 secret-command (waiting: load)'");
    }

    const said = (state: string, updatedMinutesAgo: number, message: string) => ({
      ...agent(state, updatedMinutesAgo),
      agentType: "claude",
      lastAssistantMessage: message,
    });

    beforeEach(() => fake("heavy-run", "echo 'free: 0/1 slots busy'"));

    it("says nothing is stuck for healthy agents and a short wait, and writes nothing", () => {
      seed([said("working", 14, "private words"), said("done", 90, "Not BLOCKED.")], []);
      queue(59);
      const before = snapshot();
      expect(listed("merged")).toEqual({ status: 0, out: "nothing is stuck" });
      expect(snapshot()).toEqual(before);
    });

    it("lists a silent agent after its child has finished", () => {
      seed([{ ...agent("working", 20), children: [{ state: "done" }] }], []);
      expect(listed().out).toContain("no new output for 20 min");
      expect(precheck().status).toBe(RUN);
    });

    it("flags a working agent with no new output", () => {
      seed([said("working", 31, "private words")], []);
      expect(listed().out).toBe("stuck: 1\n- claude in app/fix-1: working, no new output for 31 min");
    });

    it.each([
      ["done", "Merged and done. Nothing is waiting on you."],
      ["working", "Tests are waiting on a slot; I am waiting for CI."],
    ])("does not list a %s agent that only mentions waiting", (state, message) => {
      seed([said(state, 1, message)], []);
      expect(listed("merged").out).toBe("nothing is stuck");
    });

    it("uses the configured background limit for both checks", () => {
      seed([{ ...agent("working", 60), children: [{ state: "working" }] }], [worker("ready", "live")]);
      expect(listed().out).toBe("nothing is stuck");
      mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
      writeFileSync(join(dir, ".config", "agentbrew", "state.yaml"), "stuckBackgroundMinutes: 45");
      expect(listed().out).toContain("background task still runs");
      expect(precheck().status).toBe(RUN);
    });

    it("says that a background task still runs under a quiet agent", () => {
      seed([{ ...said("working", 200, ""), children: [{ kind: "command", state: "working" }] }], []);
      expect(listed().out).toBe(
        "stuck: 1\n- claude in app/fix-1: working, no new output for 200 min (a background task still runs)",
      );
    });

    it.each(["merged", "closed"])("flags an agent that waits on a %s PR", (prState) => {
      seed([said("done", 1, "I am waiting for CI.")], []);
      expect(listed(prState).out).toContain(`waits on PR #7, which is ${prState}`);
    });

    it("flags a BLOCKED line and does not quote it", () => {
      seed([said("done", 1, "I stopped here. BLOCKED app#1 private reason")], []);
      expect(listed().out).toBe("stuck: 1\n- claude in app/fix-1: shows a BLOCKED line");
    });

    it("flags a heavy check queued too long, without its command", () => {
      seed([], []);
      queue(61);
      expect(listed().out).toBe("stuck: 1\n- heavy-run pid 4242: queued for 61 min (load)");
    });

    it("takes both thresholds from the settings", () => {
      mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
      writeFileSync(
        join(dir, ".config", "agentbrew", "state.yaml"),
        "stuckWorkingMinutes: '10'\nstuckQueuedMinutes: \"5\"\n",
      );
      seed([said("working", 11, "")], []);
      queue(6);
      expect(listed().out).toMatch(/^stuck: 2\n/);
    });

    const daysOld = (days: number) => said("done", days * 24 * 60, "BLOCKED app#1");

    it("leaves out a session older than 7 days and says how many", () => {
      seed([daysOld(8)], []);
      expect(listed().out).toBe(
        "nothing stuck in what was checked\nnote: agents with no update for more than 7 days are not listed: 1",
      );
    });

    it("takes the age limit from the settings", () => {
      mkdirSync(join(dir, ".config", "agentbrew"), { recursive: true });
      writeFileSync(join(dir, ".config", "agentbrew", "state.yaml"), "stuckMaxAgeDays: '30'\n");
      seed([daysOld(8)], []);
      expect(listed().out).toBe("stuck: 1\n- claude in app/fix-1: shows a BLOCKED line");
    });

    it.each([undefined, null, 0])("keeps a stuck session with the update time %s", (updatedAt) => {
      seed([{ ...daysOld(8), updatedAt }], []);
      expect(listed().out).toContain("shows a BLOCKED line");
    });

    it.each([
      ["an unknown first line", "echo 'slots 0 of 40 in use'"],
      ["no output", "true"],
      ["an unknown queue row", "echo 'busy: 1/1 slots'; echo 'queue 1: private words'"],
    ])("notes %s from heavy-run and does not say nothing is stuck", (_name, body) => {
      seed([], []);
      fake("heavy-run", body);
      expect(listed()).toEqual({
        status: 1,
        out: "nothing stuck in what was checked\nnote: heavy checks were not checked: heavy-run --status has an unknown format",
      });
    });

    it.each([
      "busy: 1/40 slots",
      "exclusive: pid=1 cmd=x (running: 5s)",
    ])("reads the status that starts %s", (first) => {
      seed([], []);
      fake("heavy-run", `echo '${first}'`);
      expect(listed().out).toBe("nothing is stuck");
    });

    it("still shows heavy checks when the runner is absent", () => {
      seed([], []);
      queue(61);
      const result = listed("open", { STUCK_WATCH_ORCA: join(dir, "no-orca") });
      expect(result.status).toBe(0);
      expect(result.out).toContain("heavy-run pid 4242");
      expect(result.out).toContain("runner not found");
    });

    it("never says nothing is stuck when the runner fails", () => {
      fake("orca", "exit 1");
      const result = precheck(1, ["--list"], { STUCK_WATCH_HEAVY_RUN: join(dir, "heavy-run") });
      expect(result.status).toBe(1);
      expect(result.out).toContain("agents were not checked");
      expect(result.out).not.toContain("nothing is stuck");
    });
  });
});

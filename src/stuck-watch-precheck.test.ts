import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(__dirname, "..", "scripts", "stuck-watch-precheck.mjs");
const RUN = 0;
const SKIP = 10;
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

  function precheck(load = 1, args: string[] = [], extra: NodeJS.ProcessEnv = {}) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...extra,
      HOME: dir,
      STUCK_WATCH_ORCA: join(dir, "orca"),
      STUCK_WATCH_DASHBOARD: join(dir, "dashboard"),
      STUCK_WATCH_LOAD: String(load),
    };
    delete env.BASH_ENV;
    delete env.ENV;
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
  });
});

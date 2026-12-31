// Behavior tests for templates/scripts/agent-perf.mjs (the perf log reader)
// and for the step keys that hooks/checks/perf-record.sh writes.

import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  blockedPct,
  blockedPctCommand,
  buildBrief,
  buildReport,
  buildTurn,
  formatMs,
  formatReport,
  formatStatusline,
  guardsHash,
  projectForDir,
  ranInViewer,
  sessionStats,
  summarize,
  // @ts-expect-error — pure-ESM .mjs helper; vitest resolves it via Node ESM.
} from "../../templates/scripts/agent-perf.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const HELPER = join(REPO_ROOT, "templates", "scripts", "agent-perf.mjs");
const HOOK = join(REPO_ROOT, "hooks", "checks", "perf-record.sh");
const NOW = Date.parse("2026-10-15T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Row {
  project?: string;
  ts: string;
  sid: string;
  tool?: string;
  ms?: number | null;
  ok?: boolean;
  key?: string;
  agent?: string | null;
  ev?: "turn" | "attempt" | "denied";
  id?: string;
  bg?: boolean;
}

let base: string;
let dir: string;

function at(offsetMs: number): string {
  return new Date(NOW - offsetMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function tool(key: string, ms: number, extra: Partial<Row> = {}): Row {
  return { project: "alpha", ts: at(HOUR), sid: "s1", tool: "Bash", ms, ok: true, key, agent: null, ...extra };
}

function writeRows(rows: Row[], month = "2026-10"): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, `${month}.jsonl`), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

function attempt(key: string, id: string, extra: Partial<Row> = {}): Row {
  return { project: "alpha", ts: at(HOUR), sid: "s1", ev: "attempt", tool: "Bash", key, id, agent: null, ...extra };
}

const ctx = () => ({ dir, nowMs: NOW, cwd: "/nowhere/alpha" });

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "agent-perf-"));
  dir = join(base, "state", "agentbrew", "perf");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("summarize", () => {
  it("computes per-key count, sum, nearest-rank p50/p95, max, and failures", () => {
    const rows = [1000, 2000, 3000, 4000, 100_000].map((ms) => tool("npm run verify", ms));
    rows.push(tool("git push", 500, { ok: false }));

    const summary = summarize(rows);

    expect(summary.keys[0]).toEqual({
      key: "npm run verify",
      count: 5,
      sumMs: 110_000,
      p50Ms: 3000,
      p95Ms: 100_000,
      maxMs: 100_000,
      failures: 0,
    });
    expect(summary.failuresByKey).toEqual([{ key: "git push", failures: 1, count: 1 }]);
    expect(summary.slowest[0]).toMatchObject({ key: "npm run verify", ms: 100_000 });
    expect(summary.calls).toBe(6);
    expect(summary.failures).toBe(1);
  });

  it("leaves subagent calls and turn rows out of the totals", () => {
    const summary = summarize([
      tool("agent:Explore", 60_000),
      tool("rg foo", 59_000, { agent: "Explore" }),
      { ts: at(HOUR), sid: "s1", ev: "turn" },
      tool("no duration", Number.NaN, { ms: null }),
    ]);

    expect(summary.toolMs).toBe(60_000);
    expect(summary.calls).toBe(1);
    expect(summary.subagentCalls).toBe(1);
    expect(summary.keys.map((k: { key: string }) => k.key)).toEqual(["agent:Explore", "rg foo"]);
  });
});

describe("attempts and blocked calls", () => {
  it("pairs attempts with completions by session and id", () => {
    const summary = summarize([
      attempt("npm test", "a1"),
      tool("npm test", 1000, { id: "a1" }),
      attempt("cd <path>", "a2"),
      attempt("cd <path>", "a3"),
      { ...attempt("cd <path>", "a3"), ev: "denied" },
      attempt("Edit:ts", "a4"),
      // The same id in another session does not complete a1's twin there.
      attempt("git push", "a1", { sid: "s2" }),
      // A completion row without an attempt row (the attempt hook missed it).
      tool("rg <arg>", 5, { id: "a5" }),
      // Rows written before ids existed take no part in pairing.
      tool("old row", 7),
    ]);

    expect(summary.attempts).toBe(5);
    expect(summary.blocked).toBe(4);
    expect(summary.blockedKeys).toEqual([
      { key: "cd <path>", count: 2 },
      { key: "Edit:ts", count: 1 },
      { key: "git push", count: 1 },
    ]);
    // 5 of the 6 calls with an id have an attempt row (a5 has only a completion).
    expect(summary.captureRate).toBeCloseTo(5 / 6, 5);
    expect(summary.calls).toBe(3);
  });

  it("reports null capture and zero blocked without id rows", () => {
    const summary = summarize([tool("npm test", 1000)]);
    expect(summary).toMatchObject({ attempts: 0, blocked: 0, blockedKeys: [], captureRate: null });
  });

  it("shows blocked calls in the text report and the brief", () => {
    writeRows([
      ...[50_000, 60_000, 70_000].flatMap((ms, i) => [
        attempt("npm run verify", `v${i}`),
        tool("npm run verify", ms, { id: `v${i}` }),
      ]),
      attempt("cd <path>", "b1"),
      attempt("cd <path>", "b2"),
      attempt("Edit:ts", "b3"),
    ]);

    const text = formatReport(buildReport({}, ctx()));
    expect(text).toContain("Blocked: 3 of 6 attempted calls never ran (capture 100% of 6 calls with an id).");
    expect(text).toContain("  cd <path>: 2");

    const brief = buildBrief({}, ctx());
    expect(brief.split("\n").length).toBeLessThanOrEqual(5);
    expect(brief).toContain("Blocked calls: 3 never ran (top: cd <path> 2x)");
  });

  it("names the allowed forms of the installed guards only", () => {
    writeRows([attempt("npx vitest", "b1")]);
    const home = join(base, "home");
    const bin = join(base, "bin");
    const lib = join(home, ".claude", "codeassist", "hooks-scripts", "lib");
    for (const made of [bin, lib]) mkdirSync(made, { recursive: true });
    appendFileSync(join(bin, "heavy-run"), "");
    const checkout = join(base, "alpha");
    for (const made of ["hooks", join("src", "hooks")]) mkdirSync(join(checkout, made), { recursive: true });
    appendFileSync(join(checkout, "hooks", "manifest.yaml"), "");
    appendFileSync(join(checkout, "src", "hooks", "manifest.ts"), "");
    const brief = (cwd = "/nowhere/alpha") => buildBrief({ project: "alpha" }, { ...ctx(), cwd, home, path: bin });

    expect(brief()).toContain("Blocked calls: 1 never ran (top: npx vitest 1x).");
    expect(brief()).not.toContain("Shell preflight:");

    const guards = [
      "block-local-tests",
      "require-heavy-run",
      "detached-start-needs-watch",
      "background-suite-fail-fast",
      "no-git-add-all",
      "no-destructive-commands",
    ];
    function install(enabled: string[]) {
      writeFileSync(
        join(home, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: enabled.join(" ") }] }] } }),
      );
    }
    install(guards);
    const startup = buildBrief(
      { project: "alpha", startup: true },
      { ...ctx(), cwd: "/nowhere/alpha", home, path: bin },
    );
    expect(startup).toContain("Blocked: 1\nAgent time");
    expect(startup).toContain("jobs: run_in_background, no &");
    expect(startup).toContain("git add <files>, no -A");
    expect(startup).toContain("git ls-tree");
    // agentbrew#2914: "cargo clean" without the queue was the most refused Cargo form.
    const queue = "heavy-run <cmd> (cargo fmt/clean); rustfmt --edition N F.rs";
    expect(startup).toContain(queue);
    expect(startup).not.toContain("waits >60s");
    expect(startup).not.toMatch(/no local tests|ci-watch-fail-fast/);
    const plain = brief();
    expect(plain).toContain("heavy-run cargo <fmt|clean|check|clippy|test|build>");
    expect(plain).toContain("changed: rustfmt --edition N --config skip_children=true FILE.rs");
    expect(plain).toContain("run_in_background, no nohup/&");
    expect(plain).toContain("--bail=50/--maxfail=50");
    expect(plain).toContain("git add <files>");
    expect(plain).not.toContain("push for CI tests");
    expect(plain).not.toContain("ci-watch-fail-fast");

    appendFileSync(join(lib, "ci-watch-fail-fast.sh"), "");
    const watcher = "bash ~/.claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh ID --repo O/R";
    const cwd = join(checkout, "src");
    for (const inside of [brief(), brief(cwd)]) {
      expect(inside).toContain(`${watcher} (bg timeout 2700000)`);
      expect(inside.slice(inside.indexOf("Shell preflight:")).length).toBeLessThan(400);
      expect(inside.split("\n").length).toBeLessThanOrEqual(5);
    }
    expect(brief(cwd)).toContain("push for CI tests");

    const all = [...guards, "poll-loop-hint"];
    install(all);
    const start = (path = bin) => buildBrief({ project: "alpha", startup: true }, { ...ctx(), cwd, home, path });
    const forms = start().split("\n")[0];
    expect(forms).toContain(queue);
    expect(forms).toContain("jobs/waits >60s: run_in_background, no &");
    expect(forms).toContain(watcher);
    expect(forms).not.toContain("maxfail");
    const withoutQueue = buildBrief({ project: "alpha" }, { ...ctx(), cwd, home, path: "" });
    expect(withoutQueue).not.toMatch(/heavy-run|cargo|rustfmt/);
    expect(start("").split("\n")[0]).toBe(forms.replace(`${queue}; `, ""));

    for (const [guard, form, replacement] of [
      ["require-heavy-run", `${queue}; `, ""],
      ["block-local-tests", "no local tests; push; ", ""],
      ["detached-start-needs-watch", "jobs/waits >60s: run_in_background, no &", "waits >60s: run_in_background"],
      ["poll-loop-hint", "jobs/waits >60s", "jobs"],
      ["no-git-add-all", "git add <files>, no -A; ", ""],
      ["background-suite-fail-fast", `${watcher}; `, ""],
      ["no-destructive-commands", "; ask before destructive Git", ""],
    ]) {
      install(all.filter((id) => id !== guard));
      const expected = forms.replace(form, replacement);
      expect(forms).toContain(form);
      expect(start().split("\n")[0]).toBe(
        guard === "block-local-tests" ? expected.replace(watcher, `${watcher}; --bail=50/--maxfail=50`) : expected,
      );
    }

    install(all);
    writeRows(Array.from({ length: 9998 }, (_, i) => attempt("cargo fmt", String(i))));
    for (const projectDir of [cwd, "/nowhere/alpha"]) {
      const text = buildBrief({ project: "alpha", startup: true }, { ...ctx(), cwd: projectDir, home, path: bin });
      expect(text).toContain(queue);
      expect(text).toContain("Blocked: 9999");
      expect([...text].length).toBeLessThanOrEqual(320);
    }
  });

  it("gives shell preflight guidance before a project records its first refusal", () => {
    const home = join(base, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    const hooks = ["detached-start-needs-watch", "no-destructive-commands"];
    appendFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: hooks.join(" ") }] }] } }),
    );

    const brief = buildBrief({}, { ...ctx(), home });
    expect(brief).toContain("Shell preflight:");
    expect(brief).toContain("Check cwd/paths");
    expect(brief).toContain("run_in_background");
    expect(brief).toContain("git status/diff");
    expect(brief.split("\n")).toHaveLength(1);
  });

  it("pairs a call whose completion row landed in another project (a cd into another repo)", () => {
    writeRows([
      // `cd ~/beta && rg …` starts in alpha; the completion row is written under beta.
      attempt("cd <path>", "x1"),
      tool("cd <path>", 800, { id: "x1", project: "beta" }),
      // The same before the 7-day window, completed after its edge.
      attempt("cd <path>", "x2", { ts: at(7 * DAY + HOUR) }),
      tool("cd <path>", 900, { id: "x2", project: "beta", ts: at(7 * DAY - HOUR) }),
      // A call that never ran anywhere stays blocked.
      attempt("Edit:ts", "x3"),
    ]);

    const alpha = buildReport({}, ctx());
    expect(alpha).toMatchObject({ attempts: 2, blocked: 1, blockedKeys: [{ key: "Edit:ts", count: 1 }] });
    // Session mode scans 31 days, so it sees x2 too.
    expect(buildReport({ session: "s1" }, ctx())).toMatchObject({ attempts: 3, blocked: 1 });
    expect(buildBrief({}, ctx())).toContain("Blocked calls: 1 never ran (top: Edit:ts 1x)");

    // beta's completions (x1, x2) have their attempt rows in alpha, so the attempt hook did capture them.
    const beta = buildReport({ project: "beta" }, ctx());
    expect(beta).toMatchObject({ attempts: 0, blocked: 0, callsWithId: 2, captureRate: 1 });

    const all = buildReport({ all: true }, ctx());
    expect(all).toMatchObject({ attempts: 2, blocked: 1 });
    expect(alpha.blocked).toBeLessThanOrEqual(all.blocked);
  });
});

describe("background agent launches", () => {
  const base = {
    project: "p",
    ts: "2026-10-15T12:00:00Z",
    sid: "s",
    tool: "Agent",
    key: "agent:general-purpose",
    agent: null,
  };
  const attempt = (id: string) => ({ ...base, ev: "attempt", id, bg: true });
  const done = (id: string, ms: number) => ({ ...base, ms, ok: true, id, bg: true });

  it("count as ran with no completion row yet, and once when the row arrives", () => {
    expect(summarize([attempt("a")])).toMatchObject({ attempts: 1, blocked: 0 });
    expect(summarize([attempt("a"), done("a", 918_013)])).toMatchObject({ attempts: 1, blocked: 0 });
  });

  it("still count as never ran when a denied row names them", () => {
    const denied = { ...base, ev: "denied", id: "b" };
    expect(summarize([attempt("b"), denied])).toMatchObject({
      blocked: 1,
      blockedKeys: [{ key: "agent:general-purpose", count: 1 }],
    });
  });

  it("leave the worker's run time out of tool time, the step ranking, and human wait", () => {
    const summary = summarize([done("a", 918_013), done("c", 2_400_000)]);
    expect(summary.toolMs).toBe(0);
    expect(summary.keys).toEqual([]);
    expect(summary.humanWait.calls).toBe(0);
  });
});

describe("human wait", () => {
  const NAV = "mcp__Claude_Browser__navigate";

  it("moves a long call (LONG_CALL_MS or more) from tool time to human wait", () => {
    const summary = summarize([
      // A site-approval prompt inside the tool: duration_ms holds the whole wait.
      tool(NAV, 8 * HOUR + 45 * 60_000, { agent: "general-purpose" }),
      ...[900, 1000, 23_000].map((ms) => tool(NAV, ms, { agent: "general-purpose" })),
      tool("git status", 36 * 60_000),
      tool("until <arg>", 10 * 60_000),
      tool("until <arg>", 9 * 60_000),
    ]);

    expect(summary.toolMs).toBe(19 * 60_000);
    expect(summary.calls).toBe(2);
    expect(summary.keys[0]).toMatchObject({ key: "until <arg>", sumMs: 19 * 60_000 });
    expect(summary.keys.find((k: { key: string }) => k.key === NAV)).toMatchObject({
      count: 3,
      sumMs: 24_900,
      maxMs: 23_000,
    });
    expect(summary.keys.find((k: { key: string }) => k.key === "git status")).toBeUndefined();
    expect(summary.slowest[0]).toMatchObject({ key: "until <arg>", ms: 10 * 60_000 });
    expect(summary.humanWait).toMatchObject({
      calls: 2,
      ms: 8 * HOUR + 45 * 60_000 + 36 * 60_000,
      promptCalls: 0,
      longCalls: 2,
    });
    expect(summary.humanWait.longest.map((w: { key: string; reason: string }) => [w.key, w.reason])).toEqual([
      [NAV, "over 30 min"],
      ["git status", "over 30 min"],
    ]);
  });

  it("counts a wait of a minute or more before the run as a prompt wait, apart from tool time", () => {
    const summary = summarize([
      // Attempt 5 min before the completion row, ran 2 s: 4m58s on a permission prompt.
      attempt("cargo test", "p1", { ts: at(HOUR + 5 * 60_000) }),
      tool("cargo test", 2000, { id: "p1" }),
      // 30 s from attempt to run: other hooks and queueing, not a person.
      attempt("npm test", "q1", { ts: at(HOUR + 31_000) }),
      tool("npm test", 1000, { id: "q1" }),
      // A question waits for its answer before it "runs" (duration_ms 0).
      attempt("AskUserQuestion", "u1", { ts: at(HOUR + 20 * 60_000), tool: "AskUserQuestion" }),
      tool("AskUserQuestion", 0, { id: "u1", tool: "AskUserQuestion" }),
    ]);

    expect(summary.toolMs).toBe(3000);
    expect(summary.calls).toBe(3);
    expect(summary.humanWait).toMatchObject({ calls: 2, ms: 20 * 60_000 + 298_000, promptCalls: 2, longCalls: 0 });
    expect(summary.humanWait.longest[0]).toMatchObject({ key: "AskUserQuestion", ms: 20 * 60_000, reason: "prompt" });
    expect(summary.humanWait.longest[1]).toMatchObject({ key: "cargo test", ms: 298_000, reason: "prompt" });
  });

  it("lists human-wait calls in the text report and keeps them out of the brief", () => {
    writeRows([tool(NAV, 8 * HOUR + 45 * 60_000), ...[50_000, 60_000, 70_000].map((ms) => tool("npm run verify", ms))]);

    const text = formatReport(buildReport({}, ctx()));
    expect(text).toContain("Tool time: 3m00s over 3 main-thread calls");
    expect(text).toContain(
      "Human wait: 8h45m in 1 call, not in tool time or the step ranking (0 waited on a prompt before the run, 1 ran over 30 min).",
    );
    expect(text).toContain("Human-wait calls (not in tool time):");
    expect(text).toMatch(/8h45m {2}mcp__Claude_Browser__navigate {2}over 30 min/);
    expect(text).not.toMatch(/Top steps by total time:\n {2}mcp__Claude_Browser__navigate/);
    expect(buildBrief({}, ctx())).toContain("Slowest single step: npm run verify 1m10s.");
  });

  it("leaves a long call (LONG_CALL_MS or more) out of the status line tool time", () => {
    writeRows([tool("npm run verify", 5000), tool(NAV, 31 * 60_000)]);
    expect(sessionStats("s1", { dir, nowMs: NOW })).toEqual({ toolMs: 5000, slowKey: "npm run verify", slowMs: 5000 });
  });
});

describe("report", () => {
  it("keeps historical ambiguous wrapper keys separate instead of inventing leaf attribution", () => {
    writeRows([tool("heavy-run npm", 400), tool("npm run verify", 100)]);
    const path = join(dir, "2026-10.jsonl");
    const before = readFileSync(path, "utf8");
    const report = buildReport({ all: true, days: "7" }, ctx());
    expect(report.keys.find((row: { key: string }) => row.key === "heavy-run npm")?.sumMs).toBe(400);
    expect(report.keys.find((row: { key: string }) => row.key === "npm run verify")?.sumMs).toBe(100);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("filters by project and window and compares with the previous window", () => {
    writeRows([
      tool("npm run verify", 120_000, { ts: at(9 * DAY) }),
      tool("npm run verify", 60_000, { ts: at(2 * DAY) }),
      tool("npm run verify", 120_000, { ts: at(DAY) }),
      tool("bats <path>", 30_000),
      tool("make check", 999_000, { project: "beta" }),
      tool("too old", 1, { ts: at(20 * DAY) }),
    ]);

    const report = buildReport({ days: "7" }, ctx());

    expect(report.scope).toMatchObject({ project: "alpha", days: 7 });
    expect(report.toolMs).toBe(210_000);
    expect(report.calls).toBe(3);
    expect(report.previous).toEqual({ toolMs: 120_000, calls: 1, toolMsChangePct: 75, callsChangePct: 200 });
    expect(report.topKeys[0]).toMatchObject({
      key: "npm run verify",
      sumMs: 180_000,
      previousSumMs: 120_000,
      sumChangePct: 50,
    });
    expect(report.topKeys[1]).toMatchObject({ key: "bats <path>", sumChangePct: null });

    const all = buildReport({ all: true, days: "7" }, ctx());
    expect(all.scope.project).toBe("all");
    expect(all.toolMs).toBe(1_209_000);
  });

  it("reports one session, and resolves latest to the newest row in scope", () => {
    writeRows([
      tool("npm run verify", 1000, { sid: "old", ts: at(3 * HOUR) }),
      tool("git push", 2000, { sid: "new", ts: at(2 * HOUR) }),
      tool("make check", 3000, { sid: "other-project", project: "beta", ts: at(HOUR) }),
    ]);

    const latest = buildReport({ session: "latest" }, ctx());
    expect(latest.scope.session).toBe("new");
    expect(latest.keys.map((k: { key: string }) => k.key)).toEqual(["git push"]);
    expect(latest.previous).toBeUndefined();

    expect(buildReport({ session: "old" }, ctx()).toolMs).toBe(1000);
  });

  it("names the session scope, not a day window, when latest finds no rows", () => {
    writeRows([tool("make check", 3000, { sid: "other-project", project: "beta", ts: at(HOUR) })]);

    const empty = buildReport({ session: "latest" }, ctx());
    expect(empty.scope.session).toBeNull();
    const text = formatReport(empty);
    expect(text).not.toContain("null");
    expect(text.split("\n")[0]).toBe("Agent time — alpha, session latest (none found)");
    expect(text).toContain("No tool rows yet.");
  });

  it("prints valid JSON from the CLI and survives a torn line", () => {
    writeRows([tool("npm run verify", 5000)]);
    appendFileSync(join(dir, "2026-10.jsonl"), '{"project":"alpha","ts":"2026-');

    const result = spawnSync("node", [HELPER, "report", "--all", "--days", "3650", "--json"], {
      encoding: "utf8",
      env: { ...process.env, XDG_STATE_HOME: join(base, "state") },
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ calls: 1, toolMs: 5000 });
  });
});

describe("brief", () => {
  function briefWithGuard() {
    const home = join(base, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    appendFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "detached-start-needs-watch" }] }] } }),
    );
    return buildBrief({}, { ...ctx(), home });
  }

  it("includes guidance when every recorded call succeeded", () => {
    writeRows([tool("rg <pattern>", 1000)]);
    const brief = briefWithGuard();
    expect(brief).toContain("Top steps:");
    expect(brief).toContain("Shell preflight:");
    expect(brief).not.toContain("Blocked calls:");
  });

  it("keeps the speedup line beside shell guidance in the short brief", () => {
    writeRows([tool("npm run verify", 20_000), tool("npm run verify", 20_000), tool("npm run verify", 20_000)]);
    const lines = briefWithGuard().split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[3]).toContain("Shell preflight:");
    expect(lines[4]).toContain("Speedup candidate:");
  });

  it("is empty without data and stays within the line budget with data", () => {
    expect(buildBrief({}, ctx())).toBe("");

    writeRows([
      ...[50_000, 60_000, 70_000].map((ms) => tool("npm run verify", ms)),
      tool("bats <path>", 200_000),
      tool("git push", 4000),
    ]);
    const brief = buildBrief({}, ctx());
    const lines = brief.split("\n");

    expect(lines.length).toBeLessThanOrEqual(5);
    expect(lines[0]).toContain("alpha");
    expect(lines[1]).toBe(
      "Top steps: bats <path> 3m20s (1x, p50 3m20s) · npm run verify 3m00s (3x, p50 1m00s) · git push 4s (1x, p50 4s).",
    );
    expect(brief).toContain("Slowest single step: bats <path> 3m20s.");
    expect(brief).toContain("Speedup candidate: npm run verify ran 3x at p50 1m00s");
  });
});

describe("turn", () => {
  it("counts only rows after the last turn row of the session", () => {
    writeRows([
      tool("before", 999_000),
      { project: "alpha", ts: at(HOUR), sid: "s1", ev: "turn" },
      tool("npm run verify", 200_000),
      tool("git push", 150_000),
      tool("other session", 1, { sid: "s2" }),
      tool("ls <path>", 10),
    ]);

    const turn = buildTurn("s1", { dir, nowMs: NOW });

    expect(turn.toolMs).toBe(350_010);
    expect(turn.calls).toBe(3);
    expect(turn.slowest.map((s: { key: string }) => s.key)).toEqual(["npm run verify", "git push", "ls <path>"]);
    expect(turn).toMatchObject({ attempts: 0, blocked: 0, blockedKeys: [] });
  });

  it("lists this turn's blocked calls only", () => {
    writeRows([
      attempt("before", "x0"),
      { project: "alpha", ts: at(HOUR), sid: "s1", ev: "turn" },
      attempt("cd <path>", "x1"),
      attempt("cd <path>", "x2"),
      attempt("npm test", "x3"),
      tool("npm test", 100, { id: "x3" }),
    ]);

    const turn = buildTurn("s1", { dir, nowMs: NOW });

    expect(turn).toMatchObject({ attempts: 3, blocked: 2, blockedKeys: [{ key: "cd <path>", count: 2 }] });
  });

  it("counts only refused main-chat calls, never one that can still run (issue 2802)", () => {
    const now = { ts: at(1000) };
    const helper = { ...now, agent: "general-purpose" };
    writeRows([
      ...["r1", "r2", "r3"].map((id) => attempt("npm test", id, helper)),
      attempt("node agent-perf.mjs", "m1", now),
      ...["d1", "d2", "d3"].flatMap((id) => [
        attempt("git push", id, now),
        { ...attempt("git push", id, now), ev: "denied" as const },
      ]),
    ]);

    const turn = buildTurn("s1", { dir, nowMs: NOW });
    expect(turn).toMatchObject({ attempts: 4, blocked: 3, blockedKeys: [{ key: "git push", count: 3 }] });

    // At Stop the main chat has no running call, so an unfinished one was refused.
    expect(buildTurn("s1", { dir, nowMs: NOW, stopped: true }).blocked).toBe(4);

    const report = buildReport({ session: "s1" }, ctx());
    expect(report).toMatchObject({ blocked: 4, subagentBlocked: 3 });
    expect(formatReport(report)).toContain("Subagent calls that never ran or still run: 3.");
  });
});

describe("statusline", () => {
  it("does not replay a retired usage-tip cache while preserving the normal status line", () => {
    const tipDir = join(base, "retired-tip-cache");
    mkdirSync(tipDir);
    const log = join(tipDir, "log.jsonl");
    const seeded = `${JSON.stringify({ ts: "2026-10-25T10:00:00Z", session: "retirement-session", tip: "synthetic-retired-tip", event: "shown", text: "SYNTHETIC_RETIRED_CACHED_NOTICE" })}\n`;
    writeFileSync(log, seeded);
    const input = {
      session_id: "retirement-session",
      model: { display_name: "Fixture Model" },
      cost: { total_duration_ms: 60_000, total_api_duration_ms: 20_000 },
    };
    const output = spawnSync("node", [HELPER, "statusline"], {
      input: JSON.stringify(input),
      env: { ...process.env, USAGE_TIPS_DIR: tipDir, XDG_STATE_HOME: join(base, "state") },
      encoding: "utf8",
    });
    expect(output.error).toBeUndefined();
    expect(output.status).toBe(0);
    expect(output.stdout).toBe(`${formatStatusline(input, { toolMs: 0, slowKey: null, slowMs: 0 })}\n`);
    expect(output.stdout).not.toContain("SYNTHETIC_RETIRED_CACHED_NOTICE");
    expect(readFileSync(log, "utf8")).toBe(seeded);
  });

  it("formats model, wall time, api and tool time, slowest step, and context", () => {
    const line = formatStatusline(
      {
        model: { display_name: "Opus 5.5" },
        cost: { total_duration_ms: 42 * 60_000, total_api_duration_ms: 18 * 60_000 },
        context_window: { used_percentage: 38.4 },
      },
      { toolMs: 15 * 60_000, slowKey: "npm run verify", slowMs: 372_000 },
    );

    expect(line).toBe("Opus 5.5 · 42m (api 18m · tools 15m) · slowest: npm run verify 6m12s · ctx 38%");
    expect(formatStatusline({}, { toolMs: 0, slowKey: null, slowMs: 0 })).toBe("");
  });

  it("reads new rows incrementally and waits for a half-written row", () => {
    writeRows([tool("npm run verify", 5000)]);
    expect(sessionStats("s1", { dir, nowMs: NOW })).toEqual({ toolMs: 5000, slowKey: "npm run verify", slowMs: 5000 });

    writeRows([tool("bats <path>", 9000)]);
    const half = JSON.stringify(tool("git push", 1000));
    appendFileSync(join(dir, "2026-10.jsonl"), half.slice(0, 20));
    expect(sessionStats("s1", { dir, nowMs: NOW })).toEqual({ toolMs: 14_000, slowKey: "bats <path>", slowMs: 9000 });

    appendFileSync(join(dir, "2026-10.jsonl"), `${half.slice(20)}\n`);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(15_000);
  });

  it("decodes only the selected session row from a mixed log segment", () => {
    const selected = JSON.stringify(tool("résumé", 5000));
    const other = JSON.stringify(tool("rg <arg>", 6000, { sid: "other" }));
    const log = `${other}\n${selected}\n${other}\n`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "2026-10.jsonl"), log);

    const decoder = vi.spyOn(Buffer.prototype, "toString");
    try {
      expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(5000);
      const decodedSpans = decoder.mock.calls.flatMap(([, start, end], index) => {
        const buffer = decoder.mock.contexts[index];
        if (!Buffer.isBuffer(buffer) || buffer.byteLength !== Buffer.byteLength(log)) return [];
        const first = typeof start === "number" ? start : 0;
        const last = typeof end === "number" ? end : buffer.byteLength;
        return [last - first];
      });
      expect(decodedSpans).toEqual([Buffer.byteLength(selected)]);
    } finally {
      decoder.mockRestore();
    }
  });

  it("keeps the byte offset after a malformed row and reads the next append once", () => {
    writeRows([tool("résumé", 5000)]);
    appendFileSync(join(dir, "2026-10.jsonl"), Buffer.from([0x80, 0x0a]));
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(5000);

    writeRows([tool("rg <arg>", 1000)]);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(6000);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(6000);
  });

  it.each([false, true])("rebuilds a legacy decoded offset once with append before upgrade: %s", (appended) => {
    const log = join(dir, "2026-10.jsonl");
    writeRows([tool("résumé", 5000)]);
    appendFileSync(log, Buffer.from([0x80, 0x0a]));
    const cacheDir = join(dir, ".cache");
    mkdirSync(cacheDir);
    const legacyCache = {
      files: { "2026-10.jsonl": statSync(log).size + 2 },
      toolMs: 5000,
      slowKey: "résumé",
      slowMs: 5000,
    };
    writeFileSync(join(cacheDir, "statusline-s1.json"), JSON.stringify(legacyCache));
    if (appended) writeRows([tool("rg <arg>", 1000)]);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(appended ? 6000 : 5000);

    if (!appended) writeRows([tool("rg <arg>", 1000)]);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(6000);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(6000);
  });

  it("leaves the cache file alone when no new rows arrived", () => {
    writeRows([tool("npm run verify", 5000)]);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(5000);
    const cacheFile = join(dir, ".cache", "statusline-s1.json");
    const past = new Date("2026-01-01T00:00:00Z");
    utimesSync(cacheFile, past, past);

    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(5000);
    expect(statSync(cacheFile).mtimeMs).toBe(past.getTime());

    writeRows([tool("rg <arg>", 1000)]);
    expect(sessionStats("s1", { dir, nowMs: NOW }).toolMs).toBe(6000);
    expect(statSync(cacheFile).mtimeMs).toBeGreaterThan(past.getTime());
  });

  it("stays fast with 200k rows on disk", () => {
    mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 200_000; i++) {
      lines.push(JSON.stringify(tool(i % 7 === 0 ? "npm run verify" : "rg <arg>", i % 1000, { sid: `s${i % 50}` })));
    }
    writeFileSync(join(dir, "2026-10.jsonl"), `${lines.join("\n")}\n`);

    const coldStart = performance.now();
    const cold = sessionStats("s7", { dir, nowMs: NOW });
    const coldMs = performance.now() - coldStart;
    const warm: number[] = [];
    for (let i = 0; i < 50; i++) {
      const start = performance.now();
      sessionStats("s7", { dir, nowMs: NOW });
      warm.push(performance.now() - start);
    }
    warm.sort((a, b) => a - b);

    expect(cold.toolMs).toBeGreaterThan(0);
    // Generous bounds keep this stable under a loaded test run; the PR measures the CLI p95.
    expect(coldMs).toBeLessThan(500);
    expect(warm[47]).toBeLessThan(50);
  });
});

describe("helpers", () => {
  it("formats durations", () => {
    expect([450, 12_400, 372_000, 42 * 60_000, 3 * HOUR + 120_000].map(formatMs)).toEqual([
      "450ms",
      "12s",
      "6m12s",
      "42m",
      "3h02m",
    ]);
  });

  it("maps a linked worktree to its main repo name", () => {
    const root = base;
    mkdirSync(join(root, "main-repo", ".git"), { recursive: true });
    mkdirSync(join(root, "wt", "feature", "src"), { recursive: true });
    writeFileSync(join(root, "wt", "feature", ".git"), `gitdir: ${root}/main-repo/.git/worktrees/feature\n`);

    expect(projectForDir(join(root, "wt", "feature", "src"))).toBe("main-repo");
    expect(projectForDir(join(root, "main-repo"))).toBe("main-repo");
  });
});

const hasJq = spawnSync("jq", ["--version"]).status === 0;

describe.skipIf(!hasJq)("perf-record step keys (privacy)", () => {
  function record(payload: object): Row {
    const state = join(base, "hook-state");
    const result = spawnSync("/bin/bash", [HOOK], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, XDG_STATE_HOME: state },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    const month = new Date().toISOString().slice(0, 7);
    const lines = readFileSync(join(state, "agentbrew", "perf", `${month}.jsonl`), "utf8")
      .trim()
      .split("\n");
    return JSON.parse(lines[lines.length - 1]);
  }

  const bash = (command: string) => ({
    hook_event_name: "PostToolUse",
    session_id: "s1",
    cwd: "/nowhere/alpha",
    tool_name: "Bash",
    tool_input: { command },
    duration_ms: 7,
  });

  it("lifecycle regression: expires only old session caches on the first monthly write", () => {
    const cache = join(base, "hook-state", "agentbrew", "perf", ".cache");
    mkdirSync(cache, { recursive: true });
    const stale = join(cache, "statusline-stale.json");
    const other = join(cache, "other.json");
    const fresh = join(cache, "statusline-fresh.json");
    for (const file of [stale, other, fresh]) writeFileSync(file, "{}");
    for (const file of [stale, other]) utimesSync(file, 1, 1);

    record(bash("pwd"));

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  it.each([
    ["npm run verify", "npm run verify"],
    ["heavy-run npm run verify", "npm run verify"],
    ["heavy-run npm run verify:changed", "npm run verify:changed"],
    ["heavy-run make check", "make check"],
    ["heavy-run --status", "heavy-run --status"],
    ["heavy-run --help", "heavy-run --help"],
    ["nice -n 15 /fixture/private/heavy-run bash scripts/run-hook-fixtures.sh", "bash run-hook-fixtures.sh"],
    ["not-heavy-run npm run verify", "not-heavy-run <arg>"],
    ["cd /a/b && FOO=1 env -u X nice -n 5 npm run test:all -- --x", "npm run test:all"],
    ["timeout 60 bats tests/a.bats", "bats <path>"],
    ["git push origin feat/x", "git push"],
    ["bash scripts/run-hook-fixtures.sh", "bash run-hook-fixtures.sh"],
    ["echo 'quoted words'", "echo <arg>"],
    ["", "Bash"],
    // Compound commands key the dominant command, not the cheap prefix.
    ["pgrep -lf foo ; make check", "make check"],
    ["git status && npm run verify", "npm run verify"],
    ["ps aux | grep node", "ps aux"],
    ["git add a.ts && git commit -m 'x; y'", "git commit"],
    ["npm run build 2>&1 | tail -5", "npm run build"],
    // Subshells, quoted command words, and loops name a real command.
    ["$(npm bin)/vitest run", "vitest run"],
    ['"$HOME/x.sh" arg', "x.sh <arg>"],
    ["until [ -f done ]; do sleep 1; done", "until sleep 1"],
    ["for f in a b; do npm test; done", "for npm test"],
    ["$(git rev-parse --show-toplevel)", "git rev-parse"],
  ])("keys %j as %j", (command, key) => {
    expect(record(bash(command)).key).toBe(key);
  });

  it("does not store a wrapped command's arguments or private prefix path", () => {
    const token = "gho_FAKEexampleTOKEN1234567890abcd";
    const row = record(
      bash(
        `SECRET=${token} env -u UNUSED /fixture/private/heavy-run npm run verify --token=${token} /fixture/private/payload.txt`,
      ),
    );
    expect(row.key).toBe("npm run verify");
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("/fixture/private");
    expect(serialized).not.toContain("payload.txt");
  });

  it("never writes a token-like argument, a path, or the prompt", () => {
    const token = "ghp_FAKEexampleTOKEN1234567890abcd";
    const row = record(bash(`GH_TOKEN=${token} gh api -H "Authorization: token ${token}" /user`));
    const deploy = record(bash(`deploy ${token}`));
    const edit = record({
      hook_event_name: "PostToolUse",
      session_id: "s1",
      cwd: "/nowhere/alpha",
      tool_name: "Write",
      tool_input: { file_path: "/srv/team-x/private/plan.md", content: token },
      duration_ms: 3,
    });
    const turn = record({ hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "/x", prompt: token });
    const tried = record({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      cwd: "/nowhere/alpha",
      tool_name: "Bash",
      tool_input: { command: `cd /srv/team-x && TOKEN=${token} ./deploy.sh ${token}`, description: "plan.md" },
      tool_use_id: "toolu_01abc",
    });

    expect(row.key).toBe("gh api");
    expect(deploy.key).toBe("deploy <redacted>");
    expect(edit.key).toBe("Write:md");
    expect(turn).toEqual({ project: "x", ts: expect.any(String), sid: "s1", ev: "turn" });
    expect(tried).toEqual({
      sleepLoop: "not-observed-v1",
      shellMode: "unknown",
      project: "alpha",
      ts: expect.any(String),
      sid: "s1",
      ev: "attempt",
      tool: "Bash",
      key: "deploy.sh <redacted>",
      id: "toolu_01abc",
      agent: null,
    });
    const log = readFileSync(
      join(base, "hook-state", "agentbrew", "perf", `${new Date().toISOString().slice(0, 7)}.jsonl`),
      "utf8",
    );
    expect(log).not.toContain(token);
    expect(log).not.toContain("/srv/team-x");
    expect(log).not.toContain("plan.md");
  });
});

describe("blocked-pct bet measure", () => {
  function guardEnv(hooks: unknown, scriptBody = "exit 2\n") {
    const home = join(base, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, "guard.sh"), scriptBody);
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks }));
    return { HOME: home } as NodeJS.ProcessEnv;
  }
  const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "bash ~/guard.sh" }] }] };

  function run(opts: Record<string, unknown>, env: NodeJS.ProcessEnv) {
    const out: string[] = [];
    const err: string[] = [];
    const code = blockedPctCommand(
      opts,
      (l: string) => out.push(l),
      (l: string) => err.push(l),
      ctx(),
      env,
    );
    return { code, out, err };
  }

  it("computes blocked ÷ (ran + blocked) main-thread calls in one project, one decimal on the last line", () => {
    const rows: Row[] = [];
    for (let i = 0; i < 7; i++) rows.push(tool("npm test", 10, { id: `ok${i}` }));
    rows.push(attempt("npx vitest", "b1"), attempt("git push", "b2"));
    // Another project must not count.
    rows.push(tool("npm test", 10, { project: "beta" }), attempt("x", "b3", { project: "beta" }));
    writeRows(rows);
    const env = guardEnv(hooks);
    const res = run({ project: "alpha", days: "7", blockedPct: true, guardsHash: guardsHash(env) }, env);
    expect(res.code).toBe(0);
    expect(res.out.at(-1)).toBe("22.2");
    expect(res.out[0]).toBe("blocked 2 of 9 calls");
    expect(res.out.join("\n")).not.toMatch(/npx|git push|\//);
  });

  it("refuses with no number when a guard script or entry changes", () => {
    writeRows([tool("npm test", 10, { id: "a" })]);
    const env = guardEnv(hooks);
    const frozen = guardsHash(env);
    guardEnv(hooks, "exit 0\n");
    const res = run({ project: "alpha", blockedPct: true, guardsHash: frozen }, env);
    expect(res.code).toBe(3);
    expect(res.out).toEqual([]);
    expect(res.err[0]).toMatch(/Refused/);
    guardEnv({ PreToolUse: [] });
    expect(guardsHash(env)).not.toBe(frozen);
  });

  it("hashes in a stable order and needs a fixed scope", () => {
    const two = [
      { matcher: "Bash", hooks: [{ command: "a.sh" }] },
      { matcher: "Edit", hooks: [{ command: "b.sh" }] },
    ];
    const env = guardEnv({ PreToolUse: two });
    const h = guardsHash(env);
    guardEnv({ PreToolUse: [...two].reverse() });
    expect(guardsHash(env)).toBe(h);
    expect(run({ all: true, blockedPct: true, guardsHash: h }, env).code).toBe(2);
    expect(run({ project: "alpha", blockedPct: true }, env).code).toBe(2);
    expect(blockedPct({ calls: 0, blocked: 0 })).toBeNull();
  });

  it("counts main-thread attempts only, stays in 0..100, and skips calls still running", () => {
    writeRows([
      tool("npm test", 10, { id: "m1" }),
      tool("npm test", 10, { id: "m2" }),
      attempt("x", "s1", { agent: "helper" }),
      attempt("x", "s2", { agent: "helper" }),
    ]);
    const env = guardEnv(hooks);
    const h = guardsHash(env);
    expect(run({ project: "alpha", blockedPct: true, guardsHash: h }, env).out.at(-1)).toBe("0.0");
    writeRows([attempt("x", "b1"), attempt("x", "b2"), attempt("x", "b3")]);
    expect(run({ project: "alpha", blockedPct: true, guardsHash: h }, env).out.at(-1)).toBe("60.0");
    writeRows([attempt("x", "fresh", { ts: new Date(NOW - 1000).toISOString() })]);
    expect(run({ project: "alpha", blockedPct: true, guardsHash: h }, env).out.at(-1)).toBe("60.0");
    for (let ran = 0; ran < 5; ran++)
      for (let b = 0; b < 5; b++) {
        const pct = blockedPct({ calls: ran, blocked: b });
        if (ran + b > 0) expect(pct).toBeGreaterThanOrEqual(0);
        if (ran + b > 0) expect(pct).toBeLessThanOrEqual(100);
      }
    expect(blockedPct({ calls: 0, blocked: 3 })).toBe(100);
  });

  it("counts a completion row with a null ms as ran", () => {
    writeRows([
      tool("npm test", 10, { id: "r1" }),
      attempt("x", "n1"),
      { ...tool("x", 0, { id: "n1" }), ms: null } as unknown as Row,
    ]);
    const env = guardEnv(hooks);
    expect(run({ project: "alpha", blockedPct: true, guardsHash: guardsHash(env) }, env).out.at(-1)).toBe("0.0");
  });

  it("changes the hash when a switch, allow rule, timeout, or quoted script changes", () => {
    const home = join(base, "home");
    const set = (s: unknown) => writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(s));
    const env = guardEnv(hooks);
    const seen = new Set([guardsHash(env)]);
    const variants: unknown[] = [
      { hooks, disableAllHooks: true },
      { hooks, permissions: { defaultMode: "bypassPermissions" } },
      { hooks, permissions: { allow: ["Bash(*)"] } },
      { hooks, permissions: { deny: ["Bash(rm:*)"] } },
      { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "bash ~/guard.sh", timeout: 1 }] }] },
    ];
    for (const v of variants) {
      set((v as { hooks?: unknown }).hooks ? v : { hooks: v });
      const h = guardsHash(env);
      expect(seen.has(h)).toBe(false);
      seen.add(h);
    }
    const quoted = { PreToolUse: [{ matcher: "Bash", hooks: [{ command: 'bash "$HOME/guard"' }] }] };
    writeFileSync(join(home, "guard"), "exit 2\n");
    set({ hooks: quoted });
    const before = guardsHash(env);
    writeFileSync(join(home, "guard"), "exit 0\n");
    expect(guardsHash(env)).not.toBe(before);
    writeFileSync(join(home, ".claude", "settings.json"), "{ torn");
    expect(guardsHash(env)).not.toBe(guardsHash({ HOME: join(base, "nohome") } as NodeJS.ProcessEnv));
  });

  it("counts a background launch as ran, a duplicate completion once, and pins the in-flight boundary", () => {
    writeRows([attempt("x", "bg1", { bg: true }), attempt("x", "b1")]);
    const env = guardEnv(hooks);
    const h = guardsHash(env);
    let res = run({ project: "alpha", blockedPct: true, guardsHash: h }, env);
    expect(res.out).toEqual(["blocked 1 of 2 calls", "50.0"]);
    writeRows([tool("x", 10, { id: "d1" }), tool("x", 10, { id: "d1" })]);
    res = run({ project: "alpha", blockedPct: true, guardsHash: h }, env);
    expect(res.out[0]).toBe("blocked 1 of 3 calls");
    writeRows([
      attempt("x", "edge", { ts: new Date(NOW - 600_000).toISOString() }),
      attempt("x", "inside", { ts: new Date(NOW - 599_999).toISOString() }),
    ]);
    res = run({ project: "alpha", blockedPct: true, guardsHash: h }, env);
    expect(res.out[0]).toBe("blocked 2 of 4 calls");
  });

  it("changes the hash on any hook field: async, if, type, prompt, url", () => {
    const home = join(base, "home");
    const env = guardEnv(hooks);
    const seen = new Set([guardsHash(env)]);
    const base0 = { command: "bash ~/guard.sh" };
    for (const extra of [
      { async: true },
      { if: "Bash(git *)" },
      { if: "Bash(rm *)" },
      { type: "agent" },
      { prompt: "p" },
      { url: "https://hook.example.com" },
    ]) {
      writeFileSync(
        join(home, ".claude", "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ ...base0, ...extra }] }] } }),
      );
      const h = guardsHash(env);
      expect(seen.has(h)).toBe(false);
      seen.add(h);
    }
  });

  it("refuses a bad --days, --session, and an empty scope", () => {
    const env = guardEnv(hooks);
    const h = guardsHash(env);
    for (const days of ["abc", "-3", "0", "1e3", "7.0", "100000000"]) {
      const res = run({ project: "alpha", days, blockedPct: true, guardsHash: h }, env);
      expect(res.code).toBe(2);
      expect(res.out).toEqual([]);
    }
    expect(run({ project: "alpha", session: "x", blockedPct: true, guardsHash: h }, env).code).toBe(2);
    expect(run({ project: "alpha", blockedPct: true, guardsHash: h }, env).code).toBe(4);
  });
});

describe("blocked-pct gaps (issue 1512)", () => {
  function guardEnv(command = "bash ~/guard.sh", scriptBody = "exit 2\n") {
    const home = join(base, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, "guard.sh"), scriptBody);
    const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ command }] }] };
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks }));
    return { HOME: home } as NodeJS.ProcessEnv;
  }

  function measure(project: string) {
    const env = guardEnv();
    const out: string[] = [];
    blockedPctCommand(
      { project, blockedPct: true, guardsHash: guardsHash(env) },
      (line: string) => out.push(line),
      () => {},
      ctx(),
      env,
    );
    return out;
  }

  const cli = (args: string[]) =>
    spawnSync("node", [HELPER, ...args], {
      encoding: "utf8",
      env: { ...process.env, XDG_STATE_HOME: join(base, "state") },
    });

  it.each([
    "bash ~/guard.sh; exit 0",
    "(bash ~/guard.sh)",
    "bash ~/guard.sh>/dev/null",
    "echo `bash ~/guard.sh`",
  ])("hashes a script with attached shell punctuation: %s", (command) => {
    const before = guardsHash(guardEnv(command));
    expect(guardsHash(guardEnv(command, "exit 0\n"))).not.toBe(before);
  });

  it("counts a fresh denied call as blocked", () => {
    const fresh = { ts: at(5 * 60_000) };
    writeRows(
      [1, 2, 3, 4, 5].flatMap((i): Row[] => [
        tool("npm test", 10, { ...fresh, id: `ran${i}` }),
        attempt("git push", `no${i}`, fresh),
        { ...attempt("git push", `no${i}`, fresh), ev: "denied" },
      ]),
    );

    expect(measure("alpha")).toEqual(["blocked 5 of 10 calls", "50.0"]);
  });

  it.each([
    "bash ~/guard.sh >>~/guard.log",
    "bash ~/guard.sh >> ~/guard.log",
    "bash ~/guard.sh > $HOME/guard.log",
    'bash ~/guard.sh >"$HOME/guard.log"',
    "bash ~/guard.sh 2>~/guard.log",
    "bash ~/guard.sh 2> ~/guard.log",
    "bash ~/guard.sh &>~/guard.log",
    "bash ~/guard.sh>>~/guard.log",
    "sh -c 'bash ~/guard.sh >> ~/guard.log'",
    "wc -l < ~/guard.log; bash ~/guard.sh",
  ])("keeps the guard hash when a redirection file grows: %s", (command) => {
    const env = guardEnv(command);
    const log = join(env.HOME as string, "guard.log");
    writeFileSync(log, "one\n");
    const before = guardsHash(env);
    appendFileSync(log, "two\n");

    expect(guardsHash(env)).toBe(before);
    expect(guardsHash(guardEnv(command, "exit 0\n"))).not.toBe(before);
  });

  it.each(["bash < ~/guard.sh", 'echo "->" ~/guard.sh'])("still hashes the script in: %s", (command) => {
    const before = guardsHash(guardEnv(command));
    expect(guardsHash(guardEnv(command, "exit 0\n"))).not.toBe(before);
  });

  it("counts a denied call as ran once its completion arrives", () => {
    const fresh = { ts: at(5 * 60_000) };
    const denied: Row[] = [attempt("git push", "d1", fresh), { ...attempt("git push", "d1", fresh), ev: "denied" }];
    writeRows(denied);
    expect(measure("alpha")).toEqual(["blocked 1 of 1 calls", "100.0"]);

    writeRows([tool("git push", 10, { ...fresh, id: "d1" })]);
    expect(measure("alpha")).toEqual(["blocked 0 of 1 calls", "0.0"]);
    expect(buildReport({ all: true }, ctx())).toMatchObject({ mainRanCalls: 1, blocked: 0 });
  });

  it("exits 2 when --days has no value", () => {
    for (const args of [
      ["report", "--all", "--days", "--json"],
      ["report", "--all", "--days"],
    ]) {
      const result = cli(args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("--days needs a value");
    }
  });

  it("counts a call that completes in another project once, in the project of its attempt", () => {
    writeRows([
      attempt("cd <path>", "x1"),
      tool("cd <path>", 800, { id: "x1", project: "beta" }),
      attempt("Edit:ts", "x2"),
      tool("npm test", 10, { id: "y1", project: "beta" }),
    ]);

    expect(measure("alpha")).toEqual(["blocked 1 of 2 calls", "50.0"]);
    expect(measure("beta")).toEqual(["blocked 0 of 1 calls", "0.0"]);
    expect(buildReport({ all: true }, ctx())).toMatchObject({ mainRanCalls: 2, blocked: 1 });
  });

  it("documents that a completion row with no id can never count as blocked", () => {
    const doc = readFileSync(join(REPO_ROOT, "docs", "agent-perf.md"), "utf8");
    expect(doc).toContain(
      "A completion row with no `id` counts as a call that ran, but it can never count as blocked.",
    );
  });

  it("exits 2 with usage when no command is given, and 0 for help", () => {
    const bare = cli([]);
    expect(bare.status).toBe(2);
    expect(bare.stderr).toContain("Usage:");
    expect(cli(["help"]).status).toBe(0);
    expect(cli(["--help"]).status).toBe(0);
  });
});

describe("refused calls against the session viewer (#3163)", () => {
  const hasSqlite = spawnSync("sqlite3", ["-version"]).status === 0;

  /** A viewer database: one call per id, with its result event when there is one. */
  function viewer(results: Record<string, { status: string; content: string } | null>, home = base): string {
    const db = join(home, ".agentsview", "sessions.db");
    mkdirSync(join(home, ".agentsview"), { recursive: true });
    const quote = (text: string) => `'${text.replaceAll("'", "''")}'`;
    const inserts = Object.entries(results).map(([id, result], i) => {
      const call = `insert into messages values (${i}, ${i});
        insert into tool_calls values ('s1', ${quote(id)}, ${i}, 0, '', ${result ? result.content.length : "null"});`;
      if (!result) return call;
      return `${call}
        insert into tool_result_events values ('s1', ${i}, 0, ${quote(result.status)}, ${quote(result.content)});`;
    });
    const made = spawnSync("sqlite3", [db], {
      input: `create table messages(id, ordinal);
        create table tool_calls(session_id, tool_use_id, message_id, call_index, result_content, result_content_length);
        create table tool_result_events(session_id, tool_call_message_ordinal, call_index, status, content);
        ${inserts.join("\n")}`,
      encoding: "utf8",
    });
    expect(made.status, made.stderr).toBe(0);
    return db;
  }

  const hookError = { status: "errored", content: "PreToolUse:Bash hook error: [guard]: no" };
  const output = { status: "", content: "done" };
  const exit = { status: "errored", content: "Exit code 1" };
  const findIn = (db: string) => ({ findRan: (calls: string[]) => ranInViewer(calls, db) });

  it.skipIf(!hasSqlite)("counts a refusal or a missing result, and calls the rest unknown", () => {
    const db = viewer({ refused: hookError, finished: output, failed: exit, open: null, denied: output });
    const rows = [
      attempt("git push", "refused"),
      attempt("gh pr view", "finished"),
      attempt("npm test", "failed"),
      attempt("sleep <n>", "open"),
      attempt("rm <path>", "denied"),
      { ...attempt("rm <path>", "denied"), ev: "denied" as const },
      attempt("cd <path>", "absent"),
    ];

    const summary = summarize(rows, rows, findIn(db));

    expect(summary).toMatchObject({ attempts: 6, blocked: 4, unknown: 2 });
    expect(summary.blockedKeys.map((k: { key: string }) => k.key).sort()).toEqual([
      "cd <path>",
      "git push",
      "rm <path>",
      "sleep <n>",
    ]);
  });

  it.skipIf(!hasSqlite)("counts a refusal that quotes a command over 400 characters", () => {
    const content = `Permission to use Bash with command ${"echo x && ".repeat(50)}true has been denied.`;
    const db = viewer({ long: { status: "errored", content } });
    expect(ranInViewer(["s1\u0000long"], db)).toEqual(new Set());
  });

  it("drops no call when the viewer cannot be read", () => {
    const rows = [attempt("git push", "a1")];
    const summary = summarize(rows, rows, findIn(join(base, "none.db")));
    expect(summary).toMatchObject({ blocked: 1, unknown: null });
    expect(formatReport({ scope: { project: "all", days: 7 }, ...summary })).toContain("viewer was not read");
  });

  it("leaves unknown out when nobody asked the viewer", () => {
    expect(summarize([attempt("git push", "a1")])).not.toHaveProperty("unknown");
  });

  it("pairs a call whose end row landed in the next month's log", () => {
    writeRows([attempt("npm test", "a1", { ts: "2026-09-30T23:59:50Z" })], "2026-09");
    writeRows([tool("npm test", 20_000, { id: "a1", ts: "2026-10-01T00:00:10Z" })], "2026-10");
    const report = buildReport({ all: true, days: 30 }, ctx());
    expect(report).toMatchObject({ attempts: 1, blocked: 0 });
  });

  it.skipIf(!hasSqlite)("the report command skips a call that still runs and prints the unknown share", () => {
    const home = join(base, "home");
    viewer({ finished: output, refused: hookError }, home);
    const now = (ago: number) => new Date(Date.now() - ago).toISOString();
    const rows = [
      attempt("gh pr view", "finished", { ts: now(HOUR) }),
      attempt("git push", "refused", { ts: now(HOUR) }),
      attempt("npm test", "running", { ts: now(1000) }),
    ];
    dir = join(home, "state", "agentbrew", "perf");
    writeRows(rows, now(HOUR).slice(0, 7));
    writeRows([], now(1000).slice(0, 7));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [HELPER, "report", "--all", ...args], {
        encoding: "utf8",
        env: { ...process.env, HOME: home, XDG_STATE_HOME: join(home, "state") },
      }).stdout;

    expect(JSON.parse(run("--json"))).toMatchObject({ attempts: 3, blocked: 1, unknown: 1 });
    expect(run()).toContain("Unknown: 1 calls (50% of 2 with no end row)");
  });
});

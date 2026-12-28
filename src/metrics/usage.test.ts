import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectHookStats, collectUsageMetrics, renderUsageShare, renderUsageText, shareStepKey } from "./usage.js";

const NOW = Date.parse("2026-10-16T12:00:00.000Z");
const roots: string[] = [];
const { beforeList } = vi.hoisted(() => ({ beforeList: vi.fn() }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
      beforeList();
      return fs.readdirSync(...args);
    },
  };
});

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "agentbrew-metrics-"));
  roots.push(home);
  const perf = join(home, ".local", "state", "agentbrew", "perf");
  mkdirSync(perf, { recursive: true });
  const row = (key: string, ms: number, ok = true) =>
    JSON.stringify({
      project: "secret-project",
      ts: "2026-10-15T10:00:00.000Z",
      sid: "s1",
      tool: "Bash",
      ms,
      ok,
      key,
      id: key + ms,
      agent: null,
    });
  writeFileSync(
    join(perf, "2026-10.jsonl"),
    [row("npm run verify", 120_000), row("python3 night_lanes.py", 30_000, false), row("cat <arg>", 2_000)].join("\n"),
  );
  const cache = join(home, ".cache", "agentbrew");
  mkdirSync(cache, { recursive: true });
  const decision = (hookId: string, decision: string, ts = "2026-10-15T10:00:00.000Z", sessionId = "sess-1") =>
    JSON.stringify({ timestamp: ts, hookId, decision, reason: "private reason text", sessionId });
  writeFileSync(
    join(cache, "hook-decisions.jsonl"),
    [
      decision("verify-before-completion", "block"),
      decision("verify-before-completion", "allow"),
      decision("private-org-hook", "block"),
      decision("verify-before-completion", "block", "2026-01-01T00:00:00.000Z"),
      // Fixture-run rows carry no sessionId; metrics must skip them.
      decision("selectors-pure", "block", "2026-10-15T10:00:00.000Z", ""),
    ].join("\n"),
  );
  // A numbered archive counts too; its rows still pass the window filter.
  writeFileSync(join(cache, "hook-decisions.2026-10-15.1.jsonl"), decision("rotated-hook", "warn"));
  writeFileSync(
    join(cache, "mcp-health.json"),
    JSON.stringify({
      servers: [
        { name: "playwright", status: "ok" },
        { name: "corp-internal-mcp", status: "fail" },
      ],
    }),
  );
  return home;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("agentbrew metrics", () => {
  it("reads both live files once when rotation replaces the log before listing", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-rotation-"));
    roots.push(dir);
    const log = join(dir, "hook-decisions.jsonl");
    const row = (decision: string) =>
      JSON.stringify({ timestamp: new Date(NOW).toISOString(), hookId: "hook", decision, sessionId: "s" });
    writeFileSync(log, row("block"));
    beforeList.mockImplementationOnce(() => {
      renameSync(log, join(dir, "hook-decisions.2026-10-16.1.jsonl"));
      writeFileSync(log, row("warn"));
    });
    expect(collectHookStats(log, NOW - 1000)).toMatchObject({ decisions: 2, blocks: 1, warns: 1 });
  });

  it("counts only hook decisions that carry a session id", async () => {
    const metrics = await collectUsageMetrics({
      home: fakeHome(),
      env: {},
      nowMs: NOW,
      days: 7,
      version: "9.9.9",
      perfScript: join(import.meta.dirname, "..", "..", "templates", "scripts", "agent-perf.mjs"),
    });
    expect(metrics.hooks.top.map((s) => s.hookId)).not.toContain("selectors-pure");
  });

  it("streams in-window rows from both ends of a large numbered part", () => {
    const home = mkdtempSync(join(tmpdir(), "usage-large-part-"));
    roots.push(home);
    const log = join(home, "hook-decisions.jsonl");
    const part = join(home, "hook-decisions.2026-10-16.1.jsonl");
    const row = (timestamp: string) =>
      JSON.stringify({ timestamp, hookId: "blocker", decision: "block", sessionId: "s" });
    const inside = row(new Date(NOW).toISOString());
    writeFileSync(part, `${inside}\n`);
    // Old rows push the first in-window row outside the old 32 MiB tail.
    const old = `${row("2026-09-15T10:00:00Z")}\n`;
    const padding = old.padStart(256 * 1024);
    for (let chunk = 0; chunk < 132; chunk++) appendFileSync(part, padding);
    appendFileSync(part, `${inside}\n`);
    expect(collectHookStats(log, NOW - 1000)).toMatchObject({ available: true, decisions: 2, blocks: 2 });
  });

  it("counts the hooks that the native runner stopped as late", () => {
    const home = mkdtempSync(join(tmpdir(), "usage-late-"));
    roots.push(home);
    const log = join(home, "hook-decisions.jsonl");
    const row = (reason: string) =>
      JSON.stringify({
        timestamp: new Date(NOW).toISOString(),
        hookId: "no-git-add-all",
        decision: "block",
        reason,
        sessionId: "s-1",
      });
    writeFileSync(log, `${row("late: no answer in 50 s (limit 60 s)")}\n${row("git add -A")}\n`);
    expect(collectHookStats(log, NOW - 1000)).toMatchObject({ decisions: 2, blocks: 2, late: 1 });
  });

  it("collects agent time, hook decisions in the window, and MCP health from local logs", async () => {
    const metrics = await collectUsageMetrics({
      home: fakeHome(),
      env: {},
      nowMs: NOW,
      days: 7,
      version: "9.9.9",
      perfScript: join(import.meta.dirname, "..", "..", "templates", "scripts", "agent-perf.mjs"),
    });
    expect(metrics.agentTime).toMatchObject({ available: true, toolMs: 152_000, calls: 3, failures: 1 });
    expect(metrics.hooks).toMatchObject({ available: true, decisions: 4, blocks: 2, warns: 1 });
    expect(metrics.mcp).toEqual({ available: true, ok: 1, failing: 1, failingNames: ["corp-internal-mcp"] });
    expect(renderUsageText(metrics)).toContain("nothing is uploaded");
  });

  it("share snapshot carries aggregates only: no project, script, reason, overlay hook, or MCP names", async () => {
    const metrics = await collectUsageMetrics({
      home: fakeHome(),
      env: {},
      nowMs: NOW,
      perfScript: join(import.meta.dirname, "..", "..", "templates", "scripts", "agent-perf.mjs"),
    });
    const share = renderUsageShare(metrics, new Set(["verify-before-completion"]));
    expect(share).toContain("`npm run verify`");
    expect(share).toContain("`verify-before-completion`");
    expect(share).toContain("(other hooks)");
    for (const secret of [
      "secret-project",
      "night_lanes",
      "private reason",
      "private-org-hook",
      "corp-internal-mcp",
      "s1",
    ]) {
      expect(share).not.toContain(secret);
    }
  });

  it("prints the estimated time saved from the event log, for the window only", async () => {
    const home = fakeHome();
    const logs = join(home, ".local", "share", "agentbrew", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      join(logs, "events.jsonl"),
      [
        { ts: "2026-10-15T10:00:00.000Z", event: "sync", ok: true, agents: 4, secondsSaved: 12 },
        { ts: "2026-10-15T11:00:00.000Z", event: "repair", ok: true, repaired: 2, secondsSaved: 120 },
        { ts: "2026-09-01T10:00:00.000Z", event: "repair", ok: true, repaired: 9, secondsSaved: 540 },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const metrics = await collectUsageMetrics({ home, env: {}, nowMs: NOW, days: 30, perfScript: "missing.mjs" });
    expect(metrics.gains).toEqual({ available: true, secondsSaved: 132 });
    expect(renderUsageText(metrics)).toContain(
      "Estimated time saved, last 30 days: 2 min (sync: 3 s per agent; repair: 5 s per fixed item)",
    );
  });

  it("reports missing data instead of failing on a fresh machine", async () => {
    const home = mkdtempSync(join(tmpdir(), "agentbrew-metrics-empty-"));
    roots.push(home);
    const metrics = await collectUsageMetrics({ home, env: {}, nowMs: NOW, perfScript: join(home, "missing.mjs") });
    expect(metrics.agentTime.available).toBe(false);
    expect(metrics.hooks.available).toBe(false);
    expect(renderUsageText(metrics)).toContain("no data yet");
    expect(metrics.gains).toEqual({ available: false, secondsSaved: 0 });
    expect(renderUsageText(metrics)).toContain("Estimated time saved: no data yet");
    expect(renderUsageShare(metrics, undefined)).toContain("No data.");
  });

  it("keeps only plain command words in shared step keys", () => {
    expect(shareStepKey("npm run verify")).toBe("npm run verify");
    expect(shareStepKey("python3 night_lanes.py")).toBe("python3 <arg>");
    expect(shareStepKey("<path> -m")).toBe("<path> <arg>");
    expect(shareStepKey("echo zzword")).toBe("echo <arg>");
    expect(shareStepKey("heavy-run npm run lint:changed")).toBe("heavy-run npm run lint:changed");
    expect(shareStepKey("agent:zzword")).toBe("<arg>");
  });

  it("shares a program name only when it is on the public list", () => {
    expect(shareStepKey("zzword")).toBe("<arg>");
    expect(shareStepKey("zzword --help")).toBe("<arg> --help");
    expect(shareStepKey("heavy-run zzword-deploy")).toBe("heavy-run <arg>");
    expect(shareStepKey("until zzword <arg>")).toBe("until <arg> <arg>");
    for (const program of ["git", "gh", "npm", "node", "cargo", "rg", "bash", "curl", "jq", "sleep"]) {
      expect(shareStepKey(program)).toBe(program);
    }
  });
});

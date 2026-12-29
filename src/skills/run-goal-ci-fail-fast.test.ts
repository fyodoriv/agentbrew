/** run-goal: act on the first failed CI job, then collect the rest from the same run (PR 1373). */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SKILL_DIR = join(ROOT, "skill-plugins", "workflow", "run-goal");
const waits = readFileSync(join(SKILL_DIR, "references", "external-waits.md"), "utf-8");
const execution = readFileSync(join(SKILL_DIR, "references", "execution.md"), "utf-8");
const hook = readFileSync(join(ROOT, "hooks", "checks", "background-suite-fail-fast.sh"), "utf-8");
const watcher = readFileSync(join(ROOT, "hooks", "lib", "ci-watch-fail-fast.sh"), "utf-8");
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  prompt: string;
  expectations: string[];
}>;

describe("run-goal CI fail-fast loop", () => {
  it("waits with the fail-fast watcher, not a full-run gh run watch", () => {
    expect(waits).toMatch(/ci-watch-fail-fast\.sh <run-id>/);
    expect(waits).not.toMatch(/timeout \d+ gh run watch/);
    expect(waits).toMatch(/background-suite-fail-fast/);
  });

  // agentbrew#1795: the example had no tool timeout, so the hook blocked every call that copied it.
  it("names a Bash tool timeout the deployed watcher accepts, next to its example", () => {
    const start = waits.slice(
      waits.indexOf("## Start or reuse an owned wait"),
      waits.indexOf("## Act on the first failure"),
    );
    const stated =
      /ci-watch-fail-fast\.sh <run-id> --repo <OWNER\/REPO>`[\s\S]{0,200}?tool `timeout` to at least\s+(\d+) ms/.exec(
        start,
      );
    expect(stated).not.toBeNull();
    const watcherDefault = /^TIMEOUT=(\d+)$/m.exec(watcher)?.[1];
    expect(Number(stated?.[1])).toBe(Number(watcherDefault) * 1000);
    expect(start).toMatch(/1800 s[\s\S]{0,80}background default/);
  });

  it("enforces the default from a copied watcher with a different timeout", ({ onTestFinished }) => {
    const fixture = mkdtempSync(join(tmpdir(), "run-goal-watcher-"));
    onTestFinished(() => rmSync(fixture, { recursive: true, force: true }));
    const fixtureLib = join(fixture, "lib");
    const fixtureHook = join(fixture, "background-suite-fail-fast.sh");
    cpSync(join(ROOT, "hooks", "lib"), fixtureLib, { recursive: true });
    writeFileSync(fixtureHook, hook);
    const changedDefault = watcher.replace(/^TIMEOUT=\d+$/m, "TIMEOUT=3600");
    expect(changedDefault).not.toBe(watcher);
    writeFileSync(join(fixtureLib, "ci-watch-fail-fast.sh"), changedDefault);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOOK_DECISIONS_LOG: join(fixture, "decisions.jsonl"),
      HOOK_REPORT_ONLY_FILE: "/dev/null",
    };
    delete env.HOOK_BYPASS_BACKGROUND_SUITE_FAIL_FAST;
    delete env.BASH_ENV;
    delete env.ENV;
    const invokeHook = (timeout: number) =>
      spawnSync("/bin/bash", [fixtureHook], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "bash hooks/lib/ci-watch-fail-fast.sh 1373", run_in_background: true, timeout },
        }),
        env,
        encoding: "utf-8",
        timeout: 10_000,
      });

    const tooShort = invokeHook(2_700_000);
    expect(tooShort.status, tooShort.stderr).toBe(0);
    expect(JSON.parse(tooShort.stdout).hookSpecificOutput.updatedInput.timeout).toBe(3_600_000);
    const enough = invokeHook(3_600_000);
    expect(enough.status, enough.stderr).toBe(0);
    expect(enough.stdout).toBe("");

    // No tool timeout is long enough for this default, so the call stays blocked.
    writeFileSync(join(fixtureLib, "ci-watch-fail-fast.sh"), watcher.replace(/^TIMEOUT=\d+$/m, "TIMEOUT=9000"));
    const tooLong = invokeHook(2_700_000);
    expect(tooLong.status, tooLong.stderr).toBe(2);
    expect(tooLong.stderr).toContain("may run 9000 s");
  });

  it("has one eval that starts the watcher with the tool timeout", () => {
    const cases = evals.filter((e) => /ci-watch-fail-fast\.sh/.test(e.prompt) && /Bash tool timeout/i.test(e.prompt));
    expect(cases).toHaveLength(1);
    const text = cases[0]?.expectations.join(" ") ?? "";
    expect(text).toMatch(/2700000 ms/);
    expect(text).toMatch(/run_in_background/);
    expect(text).toMatch(/once/);
  });

  it("writes the loop: first failure, fix, --rest for more, fold or push", () => {
    const loop = waits.slice(waits.indexOf("## Act on the first failure"));
    expect(loop).toMatch(/\*\*First failure\.\*\*/);
    expect(loop).toMatch(/never cancels the run/i);
    expect(loop).toMatch(/\*\*Fix\.\*\*[\s\S]*Do not push yet/);
    expect(loop).toMatch(/\*\*More failures\.\*\*[\s\S]*--rest/);
    // agentbrew#1656: a foreground --rest blocked the session; a short background limit cut the wait.
    expect(loop).toMatch(/`--rest`, in the\s+background\.[\s\S]*background timeout at least as long/);
    expect(loop).toMatch(/\*\*Fold or push\.\*\*[\s\S]*push\s+once/);
  });

  it("links the loop from Hosted checks in execution.md", () => {
    const hosted = execution.slice(execution.indexOf("## Hosted checks"));
    expect(hosted).toMatch(/external-waits\.md#act-on-the-first-failure/);
    expect(hosted).toMatch(/--rest/);
  });

  it("has a hook that names the watcher for gh run watch and gh pr checks --watch", () => {
    expect(hook).toMatch(/run\$\{gh_flag_gap\}watch/);
    expect(hook).toMatch(/--watch\)/);
    expect(hook).toMatch(/ci-watch-fail-fast\.sh/);
    expect(hook).toMatch(/--rest in the background, with a background timeout at least/);
  });

  it("has one eval that replaces a full-run wait on run 46110246456", () => {
    const cases = evals.filter((e) => /46110246456/.test(e.prompt) && /gh run watch/.test(e.prompt));
    expect(cases).toHaveLength(1);
    const text = cases[0]?.expectations.join(" ") ?? "";
    expect(text).toMatch(/ci-watch-fail-fast\.sh/);
    expect(text).toMatch(/--rest/);
    expect(text).toMatch(/one push/);
  });

  // agentbrew#3164: agents started the watch only after the first Stop refusal.
  it("makes the last push, the watch and the end of the turn one step", () => {
    const hosted = execution.slice(execution.indexOf("## Hosted checks"));
    expect(hosted).toMatch(/push the last edit and\s+start\s+`ci-watch-fail-fast\.sh <run-id>`\s+in the background/);
    expect(hosted).toMatch(
      /resumes the chat when a background command ends,\s+end the turn once the\s+watcher has printed `Watch registered for <head>\.` or has ended/,
    );
    expect(hosted).toMatch(/Elsewhere,\s+wait for\s+it inside the turn[\s\S]{0,40}external-waits\.md#host-routes/);
    const cases = evals.filter((e) => /pushed your last commit/.test(e.prompt));
    expect(cases).toHaveLength(1);
    expect(cases[0]?.expectations.join(" ")).toMatch(/before the first stop/);
    expect(cases[0]?.expectations.join(" ")).toMatch(
      /On Claude Code ends the turn[\s\S]*Watch registered[\s\S]*or has ended[\s\S]*On Codex waits/,
    );
  });
});

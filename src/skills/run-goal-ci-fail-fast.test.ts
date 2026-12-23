/** run-goal: act on the first failed CI job, then collect the rest from the same run (PR 1373). */
import { readFileSync } from "node:fs";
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
  it.each([
    { name: "deployed watcher", doc: waits, source: watcher },
    {
      name: "watcher with a different default",
      doc: waits.replaceAll("2700000 ms", "3600000 ms"),
      source: watcher.replace(/^TIMEOUT=2700$/m, "TIMEOUT=3600"),
    },
  ])("names a Bash tool timeout the $name accepts, next to its example", ({ doc, source }) => {
    const start = doc.slice(
      doc.indexOf("## Start or reuse an owned wait"),
      doc.indexOf("## Act on the first failure"),
    );
    const stated =
      /ci-watch-fail-fast\.sh <run-id> --repo <OWNER\/REPO>`[\s\S]{0,200}?tool `timeout` to at least\s+(\d+) ms/.exec(
        start,
      );
    expect(stated).not.toBeNull();
    const watcherDefault = /^TIMEOUT=(\d+)$/m.exec(source)?.[1];
    expect(Number(stated?.[1])).toBe(Number(watcherDefault) * 1000);
    expect(start).toMatch(/1800 s[\s\S]{0,80}background default/);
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
    expect(hook).toMatch(/run\[\[:space:\]\]\+watch/);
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
});

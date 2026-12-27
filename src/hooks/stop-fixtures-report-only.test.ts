// A Stop hook in its report-only week exits 0 where its fixture expects a block,
// so a fixture run directly must not read the real HOME's report-only file
// (agentbrew#2763).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";

const hooks = resolve(import.meta.dirname, "../../hooks");
const FIXTURE_RUN_TIMEOUT_MS = 300_000;

// These set a scratch HOME for every case, so no report-only file is visible.
const scratchHome = new Set(["owner-review-pr-needs-ask", "perf-task-review", "retry-failed-before-stop"]);

const manifest = yaml.load(readFileSync(join(hooks, "manifest.yaml"), "utf8")) as {
  hooks: { id: string; event: string; verdict: string; script: string }[];
};
const stopFixtures = manifest.hooks
  .filter((hook) => hook.event === "Stop" && hook.verdict === "block")
  .map((hook) => ({ id: hook.id, path: join(hooks, hook.script.replace(/\.sh$/, ".test.sh")) }))
  .filter((fixture) => existsSync(fixture.path) && !scratchHome.has(fixture.id));

describe("Stop hook fixtures in a report-only week", () => {
  it.each(stopFixtures)("$id pins an empty report-only file", ({ path }) => {
    expect(readFileSync(path, "utf8")).toMatch(/HOOK_REPORT_ONLY_FILE="?\/dev\/null/);
  });

  it(
    "verify-before-completion passes when run directly",
    () => {
      const home = mkdtempSync(join(tmpdir(), "agentbrew-report-only-"));
      try {
        mkdirSync(join(home, ".config", "agentbrew"), { recursive: true });
        writeFileSync(
          join(home, ".config", "agentbrew", "hook-report-only.tsv"),
          "hook\tsince\tuntil\nverify-before-completion\t2000-01-01\t2999-12-31\n",
        );
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
        delete env.HOOK_REPORT_ONLY_FILE;

        const result = spawnSync("bash", [join(hooks, "checks", "verify-before-completion.test.sh")], {
          env,
          encoding: "utf8",
        });

        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    FIXTURE_RUN_TIMEOUT_MS,
  );
});

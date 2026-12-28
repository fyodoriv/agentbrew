import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { repairSavedStepKeys, safeStepKey } from "./step-key.js";

const HOOK = join(import.meta.dirname, "..", "..", "hooks", "checks", "perf-record.sh");
const hasJq = spawnSync("jq", ["--version"]).status === 0;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratchState(): string {
  const root = mkdtempSync(join(tmpdir(), "agentbrew-step-key-"));
  roots.push(root);
  mkdirSync(join(root, "agentbrew", "perf", ".cache"), { recursive: true });
  return root;
}

// "zzword" stands for free text.
const SAVED: [string, string][] = [
  ["echo zzword", "echo <arg>"],
  ["curl -uzzword:zzpass", "curl <arg>"],
  ["git zzword", "git <arg>"],
  ["grep --zzword=", "grep <arg>"],
  ["npm run test:zzword", "npm run <arg>"],
  ["heavy-run echo zzword", "heavy-run echo <arg>"],
  ["until zzword zzword", "until zzword <arg>"],
  ["heavy-run npm run lint:changed", "heavy-run npm run lint:changed"],
  ["compound npx biome", "compound npx biome"],
  ["until sleep 1", "until sleep 1"],
  ["for npm test", "for npm test"],
  ["gh pr", "gh pr"],
  ["git commit", "git commit"],
  ["heavy-run --status", "heavy-run --status"],
  ["bash run-hook-fixtures.sh", "bash run-hook-fixtures.sh"],
  ["Bash", "Bash"],
];

describe("safeStepKey", () => {
  it.each(SAVED)("turns %j into %j, once and for all", (saved, safe) => {
    expect(safeStepKey(saved)).toBe(safe);
    expect(safeStepKey(safe)).toBe(safe);
  });

  it
    .skipIf(!hasJq)
    .each([
      "echo zzword",
      "git commit -m zzword",
      "npm run test:zzword",
      "npm run verify:changed",
      "gh run watch 7",
      "uv run pytest tests",
      "rg --files src",
      "node scripts/agent-perf.mjs report",
      "heavy-run npm run lint:changed",
      "sleep 30",
      "not-heavy-run npm run verify",
    ])("agrees with the hook on %j", (command) => {
    const state = scratchState();
    spawnSync("/bin/bash", [HOOK], {
      input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command } }),
      env: { ...process.env, XDG_STATE_HOME: state },
    });
    const file = join(state, "agentbrew", "perf", `${new Date().toISOString().slice(0, 7)}.jsonl`);
    const { key } = JSON.parse(readFileSync(file, "utf8")) as { key: string };
    expect(safeStepKey(key)).toBe(key);
    expect(key).not.toContain("zz");
  });
});

describe("repairSavedStepKeys", () => {
  const row = (tool: string, key: string) => JSON.stringify({ project: "p", tool, ms: 5, ok: true, key, id: "t1" });

  it("repairs Bash keys once, keeps every other field and line, and drops the statusline cache", () => {
    const state = scratchState();
    const perf = join(state, "agentbrew", "perf");
    const file = join(perf, "2026-01.jsonl");
    const turn = JSON.stringify({ project: "p", ev: "turn" });
    writeFileSync(file, `${row("Bash", "echo zzword")}\n${turn}\nnot json\n${row("Skill", "skill:zz")}\n`);
    writeFileSync(join(perf, ".cache", "statusline-s1.json"), "{}");

    expect(repairSavedStepKeys({ XDG_STATE_HOME: state })).toBe(1);

    expect(readFileSync(file, "utf8")).toBe(
      `${row("Bash", "echo <arg>")}\n${turn}\nnot json\n${row("Skill", "skill:zz")}\n`,
    );
    expect(existsSync(join(perf, ".cache", "statusline-s1.json"))).toBe(false);
    expect(existsSync(join(perf, ".step-keys.lock"))).toBe(false);
    expect(repairSavedStepKeys({ XDG_STATE_HOME: state })).toBe(0);
  });

  it("leaves the log alone while another run holds the lock", () => {
    const state = scratchState();
    const perf = join(state, "agentbrew", "perf");
    const file = join(perf, "2026-01.jsonl");
    writeFileSync(file, `${row("Bash", "echo zzword")}\n`);
    writeFileSync(join(perf, ".step-keys.lock"), "1\n");

    expect(repairSavedStepKeys({ XDG_STATE_HOME: state })).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(`${row("Bash", "echo zzword")}\n`);
  });
});

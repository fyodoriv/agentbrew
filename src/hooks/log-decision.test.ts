import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const LIB = join(import.meta.dirname, "..", "..", "hooks", "lib", "log-decision.sh");
const roots: string[] = [];

function run(env: Record<string, string>, input = "", lib = LIB): void {
  execFileSync("bash", ["-c", `source "${lib}"; INPUT="$1"; log_decision demo-hook block "why"`, "_", input], {
    env: { PATH: process.env.PATH ?? "", ...env },
  });
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "log-decision-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("hooks/lib/log-decision.sh", () => {
  it("writes to HOOK_DECISIONS_LOG instead of HOME when set", () => {
    const home = tempDir();
    const log = join(tempDir(), "decisions.jsonl");
    run({ HOME: home, HOOK_DECISIONS_LOG: log });
    expect(existsSync(join(home, ".cache", "agentbrew", "hook-decisions.jsonl"))).toBe(false);
    expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({ hookId: "demo-hook", decision: "block" });
  });

  it("writes no row for a source checkout run with no HOOK_DECISIONS_LOG", () => {
    const home = tempDir();
    run({ HOME: home }, JSON.stringify({ session_id: "s1" }));
    expect(existsSync(join(home, ".cache"))).toBe(false);
  });

  it("writes to HOME from a deployed tree, which has no checks folder", () => {
    const home = tempDir();
    const lib = join(tempDir(), "lib");
    cpSync(dirname(LIB), lib, { recursive: true });
    run({ HOME: home }, JSON.stringify({ session_id: "s1" }), join(lib, "log-decision.sh"));
    expect(readFileSync(join(home, ".cache", "agentbrew", "hook-decisions.jsonl"), "utf8")).toContain('"s1"');
  });

  it("tags the row with session_id from the hook INPUT", () => {
    const log = join(tempDir(), "decisions.jsonl");
    run({ HOME: tempDir(), HOOK_DECISIONS_LOG: log }, JSON.stringify({ session_id: "abc-123", tool_name: "Edit" }));
    expect(JSON.parse(readFileSync(log, "utf8")).sessionId).toBe("abc-123");
  });

  it("still returns 0 and writes a row when date fails (a failed fork under load)", () => {
    const bin = tempDir();
    writeFileSync(join(bin, "date"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const log = join(tempDir(), "decisions.jsonl");
    const out = spawnSync("bash", ["-c", `set -e; source "${LIB}"; log_decision demo-hook block "why"; echo after`], {
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: tempDir(), HOOK_DECISIONS_LOG: log },
      encoding: "utf8",
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe("after\n");
    expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({ hookId: "demo-hook", decision: "block" });
  });

  it("omits sessionId when the input has none (fixture runs)", () => {
    const log = join(tempDir(), "decisions.jsonl");
    run({ HOME: tempDir(), HOOK_DECISIONS_LOG: log }, JSON.stringify({ tool_name: "Edit" }));
    expect(JSON.parse(readFileSync(log, "utf8"))).not.toHaveProperty("sessionId");
  });
});

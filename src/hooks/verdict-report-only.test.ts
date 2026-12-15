import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const LIB = join(import.meta.dirname, "..", "..", "hooks", "lib", "verdict.sh");
const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "verdict-report-only-"));
  roots.push(dir);
  return dir;
}

function utcDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/** Runs verdict_block for demo-hook; `weeks` is the report-only file content, or undefined for no file. */
function block(weeks: string | undefined, env: Record<string, string> = {}) {
  const dir = tempDir();
  const log = join(dir, "decisions.jsonl");
  const file = join(dir, "hook-report-only.tsv");
  if (weeks !== undefined) writeFileSync(file, weeks);
  const run = spawnSync("bash", ["-c", `source "${LIB}"; INPUT='{"session_id":"s1"}'; verdict_block demo-hook "why"`], {
    env: { PATH: process.env.PATH ?? "", HOME: dir, HOOK_DECISIONS_LOG: log, HOOK_REPORT_ONLY_FILE: file, ...env },
    encoding: "utf8",
  });
  const row = JSON.parse(readFileSync(log, "utf8").trim()) as { decision: string; sessionId?: string };
  return { status: run.status, stderr: run.stderr, row };
}

const HEADER = "hook\tsince\tuntil\n";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("hooks/lib/verdict.sh report-only week", () => {
  it("blocks when there is no report-only file", () => {
    const out = block(undefined);
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("[hook demo-hook] why");
    expect(out.row.decision).toBe("block");
  });

  it("logs would-block and lets the call run inside the hook's week", () => {
    const out = block(`${HEADER}demo-hook\t${utcDay(-1)}\t${utcDay(1)}\n`);
    expect(out.status).toBe(0);
    expect(out.stderr).toBe("");
    expect(out.row).toMatchObject({ decision: "would-block", sessionId: "s1" });
  });

  it("includes the first and the last day of the week", () => {
    expect(block(`${HEADER}demo-hook\t${utcDay(0)}\t${utcDay(0)}\n`).row.decision).toBe("would-block");
  });

  it.each([
    ["the week has ended", `${HEADER}demo-hook\t${utcDay(-9)}\t${utcDay(-2)}\n`],
    ["the week has not started", `${HEADER}demo-hook\t${utcDay(2)}\t${utcDay(9)}\n`],
    ["the row is for another hook", `${HEADER}other-hook\t${utcDay(-1)}\t${utcDay(1)}\n`],
    ["the header is missing", `demo-hook\t${utcDay(-1)}\t${utcDay(1)}\n`],
    ["the row has no end day", `${HEADER}demo-hook\t${utcDay(-1)}\n`],
    ["a day is not a date", `${HEADER}demo-hook\t0000\tzzzz\n`],
    ["the file is empty", ""],
  ])("blocks when %s", (_name, weeks) => {
    const out = block(weeks);
    expect(out.status).toBe(2);
    expect(out.row.decision).toBe("block");
  });

  it("blocks when HOOK_REPORT_ONLY_FILE is /dev/null (fixture runs)", () => {
    const out = block(`${HEADER}demo-hook\t${utcDay(-1)}\t${utcDay(1)}\n`, { HOOK_REPORT_ONLY_FILE: "/dev/null" });
    expect(out.status).toBe(2);
  });
});

/** run-goal: an Orca goal retro reports each agent's quota use (#1624). */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const read = (name: string) => readFileSync(join(SKILL_DIR, "references", name), "utf-8");
const workers = read("orca-workers.md");
const cases = readdirSync(join(SKILL_DIR, "evals", "cases")).map(
  (file) => JSON.parse(readFileSync(join(SKILL_DIR, "evals", "cases", file), "utf-8")) as { prompt: string },
);

describe("run-goal Orca quota use (#1624)", () => {
  it("prints used percent and reset time for each agent from a fake Orca", () => {
    const block = /```sh\n(# orca-usage:[\s\S]*?)\n```/.exec(workers)?.[1] ?? "";
    const dir = mkdtempSync(join(tmpdir(), "orca-usage-"));
    try {
      const orca = join(dir, "orca");
      const limits = {
        claude: {
          status: "ok",
          session: null,
          weekly: { usedPercent: 41, resetsAt: 1830000000000 },
          fableWeekly: { usedPercent: 63, resetsAt: 1830000000000 },
        },
        codex: { status: "error", monthly: { usedPercent: 7, resetsAt: null } },
        gemini: { status: "ok" },
      };
      writeFileSync(orca, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify({ result: { rateLimits: limits } })}\nJSON\n`);
      chmodSync(orca, 0o755);
      const out = execFileSync("bash", ["-c", block], { env: { ...process.env, orca }, encoding: "utf-8" });
      expect(out.trim().split("\n")).toEqual([
        "claude weekly: used=41% resets=2027-12-28T13:20:00Z status=ok",
        "claude fableWeekly: used=63% resets=2027-12-28T13:20:00Z status=ok",
        "codex monthly: used=7% resets=unknown status=error",
        "kimi: unreadable (absent)",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks the retro for before, after, reset and the handoff command", () => {
    expect(workers).toMatch(/\| Used before \| Used after \| Resets \| Handoff command \|/);
    expect(read("retro.md")).toMatch(/orca-workers\.md#usage-in-the-retro/);
  });

  it("has an eval for the retro of a limited agent", () => {
    expect(cases.some((c) => /Codex hit its usage limit/.test(c.prompt))).toBe(true);
  });
});

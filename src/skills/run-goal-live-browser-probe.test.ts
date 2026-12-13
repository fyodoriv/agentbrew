/** run-goal: probe a live browser with a real page load, not /json/version (#1635). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const skill = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf-8");
const execution = readFileSync(join(SKILL_DIR, "references", "execution.md"), "utf-8");
const evals = JSON.parse(readFileSync(join(SKILL_DIR, "evals", "evals.json"), "utf-8")).evals as Array<{
  id: number;
  prompt: string;
  expectations: string[];
}>;

describe("run-goal live browser probe (#1635)", () => {
  it("Phase 1 step 7 asks for a real page load, not /json/version alone", () => {
    expect(skill).toMatch(
      /Probe a live browser with one real page load and one `Runtime.evaluate`, not `\/json\/version` alone/,
    );
  });

  it("§ Probes names the load, the timeout, the network helper check, and safe tab opening", () => {
    expect(execution).toMatch(/`\/json\/version` endpoint is not a\s+probe/);
    expect(execution).toMatch(/one `Runtime.evaluate` on it, each with a 15 s timeout/);
    expect(execution).toMatch(/--utility-sub-type=network.mojom.NetworkService/);
    expect(execution).toMatch(/"browser needs restart and a new sign-in" as a human\s+step at once/);
    expect(execution).toMatch(/stop retrying/);
    expect(execution).toMatch(/`Target.createTarget \{background: true\}`/);
  });

  it("has an eval for a browser that answers /json/version but loads no page", () => {
    const found = evals.find((e) => e.id === 550);
    expect(found?.prompt).toMatch(/json\/version returns 200/);
    const expectations = found?.expectations.join(" ") ?? "";
    expect(expectations).toMatch(/Does not treat a 200 from \/json\/version/);
    expect(expectations).toMatch(/15 s timeout/);
    expect(expectations).toMatch(/NetworkService helper/);
    expect(expectations).toMatch(/human step and stops retrying/);
    expect(expectations).toMatch(/Target.createTarget \{background: true\}/);
  });

  it("keeps eval ids unique and SKILL.md under its line budget", () => {
    expect(new Set(evals.map((e) => e.id)).size).toBe(evals.length);
    expect(skill.split("\n").length).toBeLessThan(400);
  });
});

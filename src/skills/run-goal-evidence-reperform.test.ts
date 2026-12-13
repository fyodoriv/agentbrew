import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const judges = readFileSync(join(root, "references", "goal-judges.md"), "utf8");
const evals = JSON.parse(readFileSync(join(root, "evals", "evals.json"), "utf8")).evals as Array<{
  id: number;
  prompt: string;
  expectations: string[];
}>;

describe("run-goal evidence a judge can re-perform", () => {
  const step = judges.split("Make each proof one a judge can re-perform:")[1]?.split("The judge set,")[0] ?? "";

  it("puts the gate sha and exit code into each gate log", () => {
    expect(step).toMatch(/`git rev-parse HEAD` and the exit code into each gate log/);
    expect(judges).toMatch(/`judge-evidence\.md` with the command, `git rev-parse HEAD`, exit\s+code/);
  });

  it("pastes the failing lines for a fix-red criterion", () => {
    expect(step).toMatch(/"fix red X" criterion, paste the failing lines/);
  });

  it("runs each read-back with a wrong-input control in the same run", () => {
    expect(step).toMatch(/read-back script with a wrong-input control in the same run/);
  });

  it("reads the heavy-run queue status when a gate log stays empty", () => {
    expect(step).toMatch(/background gate log stays empty, read `heavy-run --status` first/);
  });

  it("has an eval that covers every evidence line", () => {
    const fixture = evals.find(({ id }) => id === 503);
    const expectations = fixture?.expectations.join(" ") ?? "";
    expect(fixture?.prompt).toMatch(/gate log has stayed empty/);
    expect(expectations).toMatch(/heavy-run --status/);
    expect(expectations).toMatch(/git rev-parse HEAD and the exit code/);
    expect(expectations).toMatch(/failing red CI lines/);
    expect(expectations).toMatch(/wrong-input control/);
  });
});

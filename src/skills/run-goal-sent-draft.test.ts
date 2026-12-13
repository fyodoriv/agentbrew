import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const waits = readFileSync(join(root, "references", "external-waits.md"), "utf8");
const contract = readFileSync(join(root, "references", "goal-contract.md"), "utf8");
const section = waits.split("## Drafts the operator may send\n")[1]?.split("\n## ")[0] ?? "";
const evals = JSON.parse(readFileSync(join(root, "evals", "evals.json"), "utf8")).evals as Array<{
  id: number;
  expected_output: string;
  expectations: string[];
}>;

describe("run-goal: a draft the operator may send", () => {
  it("accepts a sent draft and keeps needed watchers", () => {
    expect(section).toMatch(/saved, or sent by the operator \(reply\s+ts as evidence\)/);
    expect(section).toMatch(/Never stop a watcher that a done-when needs/);
    expect(section).toMatch(/Report the watcher's state instead/);
    expect(section).toMatch(/next judged\s+draft is the reply to that answer/);
  });

  it("is linked from the contract rules", () => {
    expect(contract).toContain("external-waits.md#drafts-the-operator-may-send");
    expect(contract).toMatch(/saved, or sent\s+by the operator/);
  });

  it("has an eval for it", () => {
    const scenario = evals.find(({ id }) => id === 506);
    const text = [scenario?.expected_output, ...(scenario?.expectations ?? [])].join(" ");
    expect(text).toMatch(/Does not stop the watcher/);
    expect(text).toMatch(/reply ts as evidence/);
    expect(text).toMatch(/next judged draft/);
  });
});

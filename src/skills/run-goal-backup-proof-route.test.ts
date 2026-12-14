import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(resolve(import.meta.dirname, "..", ".."), "skill-plugins", "workflow", "run-goal");
const contract = readFileSync(join(root, "references", "goal-contract.md"), "utf8");
const template = contract.split("```markdown\n")[1]?.split("\n```")[0] ?? "";
const evals = JSON.parse(readFileSync(join(root, "evals", "evals.json"), "utf8")).evals as Array<{
  id: number;
  expected_output: string;
  expectations: string[];
}>;

describe("run-goal: a backup route for a live-proof criterion (#1720)", () => {
  it("has a backup-route line in the contract template", () => {
    expect(template).toMatch(/\*\*Backup proof route\*\*/);
    expect(template).toMatch(/second route[^*]*or the\s+owner to ask/);
  });

  it("has a rule that a live-proof criterion names its backup route", () => {
    expect(contract).toMatch(/A live-proof criterion names a backup route\./);
    expect(contract).toMatch(/page stays blank/);
  });

  it("has an eval for it", () => {
    const scenario = evals.find(({ id }) => id === 552);
    const text = [scenario?.expected_output, ...(scenario?.expectations ?? [])].join(" ");
    expect(text).toMatch(/Backup proof route/);
    expect(text).toMatch(/owner to ask/);
    expect(text).toMatch(/before the first change/);
  });
});

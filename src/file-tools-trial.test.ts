import { execFileSync, spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("plans a balanced capped pilot without starting an agent", () => {
  const plan = JSON.parse(execFileSync(process.execPath, ["scripts/file-tools/trial.mjs"], { encoding: "utf8" }));
  expect(plan).toHaveLength(40);
  for (const task of new Set(plan.map((item: { task: string }) => item.task))) {
    const arms = plan
      .filter((item: { task: string }) => item.task === task)
      .map((item: { tools: string }) => item.tools);
    expect(arms.sort()).toEqual(["Bash", "Bash,Read", "Bash,Read,Edit,Write", "default"]);
  }
});
it("checks dates, metrics, scoring and restarts with synthetic responses", () => {
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", "scripts/file-tools/trial.test.mjs", "scripts/file-tools/replay.test.mjs"],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(result.stdout).toContain("fail 0");
});

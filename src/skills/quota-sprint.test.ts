import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("checkpoints quota sprint workers and resumes only confirmed unfinished work", () => {
  const output = execFileSync("bash", ["skill-plugins/workflow/quota-sprint/tests/sprint.sh"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(output).toContain("PASS weekly reset");
}, 35_000);

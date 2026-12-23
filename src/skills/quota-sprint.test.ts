import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const sprintFixtureTimeoutMs = 30_000;
const sprintTestTimeoutMs = sprintFixtureTimeoutMs + 5_000;

it(
  "checkpoints quota sprint workers and resumes only confirmed unfinished work",
  () => {
    const output = execFileSync("bash", ["skill-plugins/workflow/quota-sprint/tests/sprint.sh"], {
      encoding: "utf8",
      timeout: sprintFixtureTimeoutMs,
    });
    expect(output).toContain("PASS weekly reset");
  },
  sprintTestTimeoutMs,
);

it(
  "reaps only eligible sprint worktrees",
  () => {
    const output = execFileSync("bash", ["skill-plugins/workflow/quota-sprint/tests/reap.sh", "selection"], {
      encoding: "utf8",
      timeout: sprintFixtureTimeoutMs,
    });
    expect(output).toContain("PASS safe removal");
  },
  sprintTestTimeoutMs,
);

it(
  "continues reaping other sprint worktrees after an unknown state or removal failure",
  () => {
    const output = execFileSync("bash", ["skill-plugins/workflow/quota-sprint/tests/reap.sh", "continuation"], {
      encoding: "utf8",
      timeout: sprintFixtureTimeoutMs,
    });
    expect(output).toContain("PASS master default and continuation after unknown state or failed removal");
    expect(output).toContain("PASS keeping ahead commits");
  },
  sprintTestTimeoutMs,
);

it("limits continuous worker admission by subscription, machine and backlog capacity", () => {
  execFileSync("python3", ["-B", "skill-plugins/workflow/quota-sprint/tests/automatic.py"], {
    timeout: sprintFixtureTimeoutMs,
  });
});

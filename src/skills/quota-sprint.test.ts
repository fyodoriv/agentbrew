import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const sprintFixtureTimeoutMs = 30_000;
const sprintTestTimeoutMs = sprintFixtureTimeoutMs + 5_000;
// Each reaper half starts hundreds of short processes, so no single step dominates.
// A busy Mac took 3 s to 65 s for one half (#2359). The limit only catches hangs.
const reapFixtureTimeoutMs = 150_000;
const reapTestTimeoutMs = reapFixtureTimeoutMs + 5_000;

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
      timeout: reapFixtureTimeoutMs,
    });
    expect(output).toContain("PASS safe removal");
  },
  reapTestTimeoutMs,
);

it(
  "continues reaping other sprint worktrees after an unknown state or removal failure",
  () => {
    const output = execFileSync("bash", ["skill-plugins/workflow/quota-sprint/tests/reap.sh", "continuation"], {
      encoding: "utf8",
      timeout: reapFixtureTimeoutMs,
    });
    expect(output).toContain("PASS master default and continuation after unknown state or failed removal");
    expect(output).toContain("PASS keeping ahead commits");
  },
  reapTestTimeoutMs,
);

it("limits continuous worker admission by subscription, machine and backlog capacity", () => {
  execFileSync("python3", ["-B", "skill-plugins/workflow/quota-sprint/tests/automatic.py"], {
    timeout: sprintFixtureTimeoutMs,
  });
});

it("stops worker starts at the weekly limit lines outside a sprint", () => {
  execFileSync("python3", ["-B", "skill-plugins/workflow/quota-sprint/tests/stop_lines.py"], {
    timeout: sprintFixtureTimeoutMs,
  });
});

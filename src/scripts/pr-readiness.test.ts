import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("waits for a stable checked head within the time cap", () => {
  expect(() =>
    execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", "scripts", "-p", "test_pr_readiness.py"], {
      stdio: "pipe",
    }),
  ).not.toThrow();
});

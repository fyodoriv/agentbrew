import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { rebuildCli } from "./cli-build-health.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawnSync: vi.fn(() => ({ status: 0 })),
}));

it("keeps npm build output off the status JSON stream", () => {
  expect(rebuildCli(process.cwd())).toBe(true);
  expect(spawnSync).toHaveBeenCalledWith(
    "npm",
    ["run", "build"],
    expect.objectContaining({ stdio: ["inherit", 2, "inherit"] }),
  );
});

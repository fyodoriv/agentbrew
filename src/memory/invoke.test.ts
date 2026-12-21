import { describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => {
    throw new Error("not found");
  }),
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));

import { MEMORY_PYTHON_VERSION } from "./constants.js";
import { invokeMemory, invokeMemoryMaintenance } from "./invoke.js";

describe("invokeMemoryMaintenance", () => {
  it("falls back to check-db when maintain is unavailable", () => {
    spawnSync
      .mockReturnValueOnce({
        status: 2,
        stdout: "",
        stderr: "Error: No such command 'maintain'.",
      })
      .mockReturnValueOnce({
        status: 0,
        stdout: "schema ok",
        stderr: "",
      });

    const result = invokeMemoryMaintenance({ uvxBin: "/opt/homebrew/bin/uvx" });
    expect(result.ok).toBe(true);
    expect(result.command).toBe("check-db");
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });
});

describe("invokeMemory", () => {
  it("pins Python and the ONNX-compatible tokenizer for the memory CLI", () => {
    spawnSync.mockReset().mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
    invokeMemory(["check-db"], { uvxBin: "/opt/homebrew/bin/uvx" });
    const args = spawnSync.mock.calls[0]?.[1] as string[];
    expect(args.slice(0, 2)).toEqual(["--python", MEMORY_PYTHON_VERSION]);
    expect(args.slice(args.indexOf("memory") - 2, args.indexOf("memory"))).toEqual(["--with", "tokenizers==0.23.3"]);
    expect(args.at(-1)).toBe("check-db");
  });
});

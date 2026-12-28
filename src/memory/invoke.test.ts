import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => {
    throw new Error("not found");
  }),
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));

import { MEMORY_PINNED_SPEC, MEMORY_PYTHON_VERSION } from "./constants.js";
import { memoryPlistPath } from "./db-guard.js";
import { fillMemoryUvCache, invokeMemory, invokeMemoryMaintenance } from "./invoke.js";

const uvCacheOfCall = () => (spawnSync.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env.UV_CACHE_DIR;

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

describe("a `memory` program on PATH (#3063)", () => {
  it("is not used in place of the pinned service", () => {
    vi.stubEnv("AGENTBREW_MEMORY_BIN", "");
    vi.mocked(execFileSync).mockReturnValueOnce("/fixture/bin/memory\n");
    spawnSync.mockReset().mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
    invokeMemory(["check-db"], { uvxBin: "/opt/homebrew/bin/uvx" });
    expect(spawnSync.mock.calls[0]?.[0]).toBe("/opt/homebrew/bin/uvx");
    vi.mocked(execFileSync).mockReset();
    vi.unstubAllEnvs();
  });
});

describe("uv cache of the memory CLI", () => {
  const run = () => {
    spawnSync.mockReset().mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
    invokeMemory(["check-db"], { uvxBin: "/opt/homebrew/bin/uvx", env: {} });
  };

  it("follows the daemon only after the daemon moved", () => {
    run();
    expect(uvCacheOfCall()).toBeUndefined();

    mkdirSync(dirname(memoryPlistPath()), { recursive: true });
    writeFileSync(
      memoryPlistPath(),
      `<key>ProgramArguments</key><array><string>--from</string><string>${MEMORY_PINNED_SPEC}</string></array>` +
        "<key>UV_CACHE_DIR</key><string>/fixture/uv-cache</string>",
    );
    try {
      run();
      expect(uvCacheOfCall()).toBe("/fixture/uv-cache");
    } finally {
      rmSync(memoryPlistPath(), { force: true });
    }
  });
});

describe("fillMemoryUvCache", () => {
  it("downloads into the given cache with a limit under the watcher's 30 s", () => {
    spawnSync.mockReset().mockReturnValueOnce({ status: 0 });
    expect(fillMemoryUvCache("/opt/homebrew/bin/uvx", "/fixture/uv-cache")).toBe(true);
    expect(uvCacheOfCall()).toBe("/fixture/uv-cache");
    expect((spawnSync.mock.calls[0]?.[2] as { timeout: number }).timeout).toBeLessThan(30_000);
  });

  it.each([1, null])("reports a failed or timed out download (status %s)", (status) => {
    spawnSync.mockReset().mockReturnValueOnce({ status });
    expect(fillMemoryUvCache("/opt/homebrew/bin/uvx", "/fixture/uv-cache")).toBe(false);
  });
});

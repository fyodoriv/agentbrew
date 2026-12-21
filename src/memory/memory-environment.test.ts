import { afterEach, describe, expect, it, vi } from "vitest";

const spawnSync = vi.fn();

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => {
    throw new Error("not found");
  }),
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));

import { invokeMemory } from "./invoke.js";
import {
  launchdMemoryEnvironmentBlock,
  MEMORY_FOREIGN_ENV_NAMES,
  memoryChildEnvironment,
} from "./memory-environment.js";
import { defaultMemoryDbPath, resolveMemoryDbPath } from "./paths.js";

afterEach(() => {
  vi.unstubAllEnvs();
  spawnSync.mockReset();
});

/** A launchd reader that has set exactly the given names (value is a synthetic fixture). */
const launchdWith =
  (set: Record<string, string> = {}) =>
  (name: string) =>
    set[name] ?? "";

describe("launchdMemoryEnvironmentBlock (#2465)", () => {
  it("passes when the caller's shell sets a listed name and launchd sets none", () => {
    for (const name of MEMORY_FOREIGN_ENV_NAMES) vi.stubEnv(name, "/fixture/caller-shell");

    expect(launchdMemoryEnvironmentBlock(launchdWith())).toBeUndefined();
  });

  it("blocks when launchd sets a listed name, naming the variable and the command to clear it", () => {
    const reason = launchdMemoryEnvironmentBlock(launchdWith({ VIRTUAL_ENV: "/fixture/secret-venv" }));

    expect(reason).toBe("launchd sets VIRTUAL_ENV; clear it with `launchctl unsetenv VIRTUAL_ENV`");
    expect(reason).not.toContain("/fixture/secret-venv");
  });

  it("blocks on every listed name", () => {
    for (const name of MEMORY_FOREIGN_ENV_NAMES) {
      expect(launchdMemoryEnvironmentBlock(launchdWith({ [name]: "x" }))).toContain(`launchctl unsetenv ${name}`);
    }
  });

  it("blocks and names the variable when launchctl gives no answer", () => {
    expect(launchdMemoryEnvironmentBlock(() => undefined)).toBe(
      `launchctl getenv ${MEMORY_FOREIGN_ENV_NAMES[0]} gave no answer; run \`launchctl getenv ${MEMORY_FOREIGN_ENV_NAMES[0]}\` to check`,
    );
  });

  it("never says launchd sets a variable that only the caller's shell sets", () => {
    vi.stubEnv("PYTHONPATH", "/fixture/caller-shell");

    expect(launchdMemoryEnvironmentBlock(launchdWith()) ?? "").not.toContain("launchd sets");
  });
});

describe("memory child environment (#2465)", () => {
  it("removes every listed name and keeps the rest", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/fixture/bin", HOME: "/fixture/home" };
    for (const name of MEMORY_FOREIGN_ENV_NAMES) env[name] = "/fixture/caller-shell";

    expect(memoryChildEnvironment(env)).toEqual({ PATH: "/fixture/bin", HOME: "/fixture/home" });
    expect(env.VIRTUAL_ENV).toBe("/fixture/caller-shell");
  });

  it("starts the memory CLI without the caller's Python and database variables", () => {
    spawnSync.mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
    vi.stubEnv("VIRTUAL_ENV", "/fixture/caller-venv");
    vi.stubEnv("PYTHONPATH", "/fixture/caller-py");
    vi.stubEnv("MCP_MEMORY_SQLITE_PATH", "/fixture/caller.db");

    invokeMemory(["check-db"], { memoryBin: "/fixture/memory" });

    const env = (spawnSync.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env;
    for (const name of MEMORY_FOREIGN_ENV_NAMES) expect(env).not.toHaveProperty(name);
    expect(env.PATH).toBe(process.env.PATH);
  });

  it("starts the uvx fallback without the listed names, also from an explicit env option", () => {
    spawnSync.mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });

    invokeMemory(["check-db"], { uvxBin: "/fixture/uvx", env: { PATH: "/fixture/bin", VIRTUAL_ENV: "/fixture/v" } });

    expect((spawnSync.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env).toEqual({ PATH: "/fixture/bin" });
  });

  it("resolves the database path without the caller's MCP_MEMORY_SQLITE_PATH", () => {
    expect(resolveMemoryDbPath({ MCP_MEMORY_SQLITE_PATH: "/fixture/caller.db" })).toBe(defaultMemoryDbPath());
  });
});

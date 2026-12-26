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

  it("starts the memory CLI with the managed database and without the caller's overrides", () => {
    spawnSync.mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
    for (const name of MEMORY_FOREIGN_ENV_NAMES) vi.stubEnv(name, "/fixture/caller-shell");

    invokeMemory(["check-db"], { memoryBin: "/fixture/memory" });

    const env = (spawnSync.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env;
    const { MCP_MEMORY_SQLITE_PATH, MCP_MEMORY_STORAGE_BACKEND, ...rest } = env;
    expect(MCP_MEMORY_SQLITE_PATH).toBe(defaultMemoryDbPath());
    expect(MCP_MEMORY_STORAGE_BACKEND).toBe("sqlite_vec");
    for (const name of MEMORY_FOREIGN_ENV_NAMES) expect(rest).not.toHaveProperty(name);
    expect(rest.PATH).toBe(process.env.PATH);
  });

  it("starts the uvx fallback with the managed database and without explicit env overrides", () => {
    spawnSync.mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });

    const callerEnv: NodeJS.ProcessEnv = { PATH: "/fixture/bin" };
    for (const name of MEMORY_FOREIGN_ENV_NAMES) callerEnv[name] = "/fixture/caller-option";
    invokeMemory(["check-db"], { uvxBin: "/fixture/uvx", env: callerEnv });

    expect((spawnSync.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv }).env).toEqual({
      PATH: "/fixture/bin",
      MCP_MEMORY_SQLITE_PATH: defaultMemoryDbPath(),
      MCP_MEMORY_STORAGE_BACKEND: "sqlite_vec",
    });
  });

  it("resolves the database path without the caller's MCP_MEMORY_SQLITE_PATH", () => {
    expect(resolveMemoryDbPath({ MCP_MEMORY_SQLITE_PATH: "/fixture/caller.db" })).toBe(defaultMemoryDbPath());
  });
});

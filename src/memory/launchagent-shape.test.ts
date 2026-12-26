import { describe, expect, it } from "vitest";
import { LAUNCHAGENT_LANG } from "../sync/scheduler-paths.js";
import { MEMORY_PINNED_SPEC, MEMORY_UVX_ARGS, memoryDaemonEnvironment } from "./constants.js";
import { classifyMemoryDaemonPlist, MEMORY_AGENT_LABEL, type MemoryDaemonPlist } from "./launchagent.js";

// Pure shape tests on fixture objects. They run on every platform, unlike the
// macOS-only install tests in launchagent-upgrade-guard.test.ts.

const HOME = "/fixture/home";
const LOG_DIR = `${HOME}/logs`;
const UVX = "/fixture/bin/uvx";
const SERVER_ARGS = ["server", "--streamable-http", "--sse-host", "127.0.0.1", "--sse-port", "18765"];

function plist(overrides: Partial<MemoryDaemonPlist> = {}): MemoryDaemonPlist {
  return {
    Label: MEMORY_AGENT_LABEL,
    ProgramArguments: [UVX, ...MEMORY_UVX_ARGS, ...SERVER_ARGS],
    RunAtLoad: true,
    KeepAlive: true,
    ThrottleInterval: 10,
    WorkingDirectory: HOME,
    EnvironmentVariables: { HOME, PATH: "/fixture/bin", LANG: LAUNCHAGENT_LANG, ...memoryDaemonEnvironment(HOME) },
    StandardOutPath: `${LOG_DIR}/mcp-memory.out.log`,
    StandardErrorPath: `${LOG_DIR}/mcp-memory.err.log`,
    ...overrides,
  };
}

const withArgs = (args: string[]) => plist({ ProgramArguments: [UVX, ...args] });
const withoutTokenizers = () => MEMORY_UVX_ARGS.filter((_, i, all) => all[i] !== "--with" && all[i - 1] !== "--with");
const withoutEnvKey = (key: string) => {
  const { [key]: _removed, ...rest } = plist().EnvironmentVariables as Record<string, string>;
  return plist({ EnvironmentVariables: rest });
};
const shape = (candidate: MemoryDaemonPlist | undefined) => classifyMemoryDaemonPlist(candidate, HOME, UVX, LOG_DIR);

describe("classifyMemoryDaemonPlist", () => {
  it("accepts the current spec", () => {
    expect(shape(plist())).toBe("current");
  });

  it("accepts the pre-#2401 plist: no tokenizers pin and no MCP_BOOTSTRAP_MAX_TOKENS", () => {
    const { MCP_BOOTSTRAP_MAX_TOKENS: _bootstrap, ...older } = plist().EnvironmentVariables as Record<string, string>;
    const old = plist({
      ProgramArguments: [UVX, ...withoutTokenizers(), ...SERVER_ARGS],
      EnvironmentVariables: older,
    });
    expect(shape(old)).toBe("older");
  });

  it("accepts a plist that only lacks an MCP environment key", () => {
    expect(shape(withoutEnvKey("MCP_BOOTSTRAP_MAX_TOKENS"))).toBe("older");
  });

  it("pins embeddings to the CPU and upgrades a plist without that pin (#2671)", () => {
    expect(plist().EnvironmentVariables).toHaveProperty("MCP_MEMORY_ONNX_PROVIDERS", "CPUExecutionProvider");
    expect(shape(withoutEnvKey("MCP_MEMORY_ONNX_PROVIDERS"))).toBe("older");
  });

  it("advertises the full tool list and upgrades a plist without a profile", () => {
    expect(plist().EnvironmentVariables).toHaveProperty("MCP_MEMORY_TOOL_PROFILE", "full");
    expect(shape(withoutEnvKey("MCP_MEMORY_TOOL_PROFILE"))).toBe("older");
  });

  it("upgrades a plist whose job still uses the shared uv cache", () => {
    expect(shape(withoutEnvKey("UV_CACHE_DIR"))).toBe("older");
  });

  it("blocks a plist that lacks a key agentbrew did not add later", () => {
    for (const key of ["MCP_MEMORY_STORAGE_BACKEND", "MCP_EMBEDDING_MODEL", "MCP_BACKUP_ENABLED"]) {
      expect(shape(withoutEnvKey(key))).toEqual({ foreign: `environment ${key} is missing` });
    }
  });

  it("accepts a plist that only lacks the tokenizers pin", () => {
    expect(shape(withArgs([...withoutTokenizers(), ...SERVER_ARGS]))).toBe("older");
  });

  const withPin = (args: readonly string[], pin: string) =>
    withArgs([...args, ...SERVER_ARGS].map((arg) => (arg === MEMORY_PINNED_SPEC ? pin : arg)));

  it("accepts a pin agentbrew shipped before, with and without the tokenizers pin (#2494)", () => {
    const pin = "mcp-memory-service[sqlite]==11.7.0";
    expect(shape(withPin(MEMORY_UVX_ARGS, pin))).toBe("older");
    expect(shape(withPin(withoutTokenizers(), pin))).toBe("older");
  });

  it.each([
    "mcp-memory-service[sqlite]==0.0.1",
    "mcp-memory-service[sqlite]==99.0.0",
    "unknown-package",
  ])("blocks a pin agentbrew never shipped: %s", (pin) => {
    expect(shape(withPin(MEMORY_UVX_ARGS, pin))).toEqual({ foreign: "the package pin is not one agentbrew shipped" });
  });

  it("blocks a plist with no package pin", () => {
    const args = [...MEMORY_UVX_ARGS, ...SERVER_ARGS].filter((arg) => arg !== "--from" && arg !== MEMORY_PINNED_SPEC);
    expect(shape(withArgs(args))).toMatchObject({ foreign: expect.any(String) });
  });

  it("blocks an extra unknown argument", () => {
    expect(shape(withArgs([...MEMORY_UVX_ARGS, ...SERVER_ARGS, "--unknown"]))).toMatchObject({
      foreign: expect.any(String),
    });
    expect(shape(withArgs(["--with", "other-package", ...MEMORY_UVX_ARGS, ...SERVER_ARGS]))).toMatchObject({
      foreign: expect.any(String),
    });
  });

  it("blocks a different program", () => {
    const other = plist({ ProgramArguments: ["/fixture/bin/other", ...MEMORY_UVX_ARGS, ...SERVER_ARGS] });
    expect(shape(other)).toEqual({ foreign: "the launcher program differs" });
    expect(classifyMemoryDaemonPlist(plist(), HOME, "/fixture/bin/node", LOG_DIR)).toEqual({
      foreign: "the launcher program differs",
    });
  });

  it("blocks reordered arguments", () => {
    const [python, version, ...rest] = [...MEMORY_UVX_ARGS];
    expect(shape(withArgs([...rest, python as string, version as string, ...SERVER_ARGS]))).toMatchObject({
      foreign: expect.any(String),
    });
    expect(shape(withArgs([...SERVER_ARGS, ...MEMORY_UVX_ARGS]))).toMatchObject({ foreign: expect.any(String) });
  });

  it("blocks a flag whose value was dropped", () => {
    const args = [...MEMORY_UVX_ARGS, ...SERVER_ARGS].filter((arg) => arg !== "tokenizers==0.23.3");
    expect(shape(withArgs(args))).toMatchObject({ foreign: expect.any(String) });
  });

  it("blocks a different label, log path or working directory", () => {
    const reason = "the label, log paths, working directory or launch settings differ";
    expect(shape(plist({ Label: "com.example.other" }))).toEqual({ foreign: reason });
    expect(shape(plist({ StandardOutPath: "/fixture/elsewhere/out.log" }))).toEqual({ foreign: reason });
    expect(shape(plist({ WorkingDirectory: "/fixture/elsewhere" }))).toEqual({ foreign: reason });
  });

  it("blocks an unknown or different environment key without printing a value", () => {
    const env = plist().EnvironmentVariables as Record<string, string>;
    const unknown = shape(plist({ EnvironmentVariables: { ...env, MCP_SECRET_KEY: "fixture-secret-value" } }));
    expect(unknown).toEqual({ foreign: "environment MCP_SECRET_KEY is not set by agentbrew" });
    const different = shape(plist({ EnvironmentVariables: { ...env, MCP_BACKUP_INTERVAL: "fixture-secret-value" } }));
    expect(different).toEqual({ foreign: "environment MCP_BACKUP_INTERVAL differs from the value agentbrew sets" });
    expect(JSON.stringify([unknown, different])).not.toContain("fixture-secret-value");
  });

  it("blocks a plist that lacks HOME or extra top-level keys, or cannot be read", () => {
    expect(shape(withoutEnvKey("HOME"))).toMatchObject({ foreign: expect.any(String) });
    expect(shape(plist({ Extra: true }))).toEqual({ foreign: "the plist has different top-level keys" });
    expect(shape(undefined)).toEqual({ foreign: "the plist cannot be read" });
  });
});

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStatePath, invalidateState } from "../state.js";
import { registerConfigCommand } from "./cli-config.js";
import { buildTestProgram } from "./test-program.js";

vi.mock("../paths.js", async (original) => ({
  ...(await original<typeof import("../paths.js")>()),
  PUBLISH_CONFIG_PATH: `${process.env.HOME}/publish.conf`,
}));

// Real settings and state modules on the scratch HOME from vitest.isolated-home.ts.
async function run(...args: string[]): Promise<{ out: string; err: string; exitCode: number }> {
  let out = "";
  let err = "";
  vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out += `${parts.join(" ")}\n`;
  });
  vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    err += `${parts.join(" ")}\n`;
  });
  process.exitCode = undefined;
  await buildTestProgram(registerConfigCommand).parseAsync(["node", "agentbrew", ...args]);
  const exitCode = Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  vi.restoreAllMocks();
  return { out, err, exitCode };
}

describe("agentbrew config", () => {
  beforeEach(() => {
    rmSync(dirname(getStatePath()), { recursive: true, force: true });
    invalidateState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports an unreadable machine policy in one line", async () => {
    const file = `${process.env.HOME}/publish.conf`;
    mkdirSync(file);
    try {
      const { out, err, exitCode } = await run("config");
      expect(exitCode).toBe(1);
      expect(out).toBe("");
      expect(err.trim().split("\n")).toHaveLength(1);
      expect(err).toContain(file);
    } finally {
      rmSync(file, { recursive: true });
    }
  });

  it("shows every setting with its value, source, and allowed values", async () => {
    const { out, err, exitCode } = await run("config");
    expect(exitCode).toBe(0);
    expect(err).toBe("");
    expect(out).toMatch(/claudePermissions\s+manage \(default\)\s+manage \| keep/);
    expect(out).toMatch(/skillInstallMode\s+auto \(default\)\s+auto \| delegate \| native/);
    expect(out).toContain("agentbrew config set <key> <value>");
  });

  it.each([
    ["stuckWorkingMinutes: null\n", "stuckWorkingMinutes", 15],
    ["'stuckBackgroundMinutes': null\n", "stuckBackgroundMinutes", 180],
    ['"stuckWorkingMinutes": null\n', "stuckWorkingMinutes", 15],
  ])("warns only for the explicit null in %j", async (state, key, fallback) => {
    mkdirSync(dirname(getStatePath()), { recursive: true });
    writeFileSync(getStatePath(), state);
    const { err, exitCode } = await run("config");
    expect(exitCode).toBe(0);
    expect(err.trim()).toBe(`${key} must be 5 to 720 minutes. Using the default of ${fallback} minutes.`);
  });

  it("reports malformed YAML without printing its content", async () => {
    mkdirSync(dirname(getStatePath()), { recursive: true });
    writeFileSync(getStatePath(), "agents: [ # fixture-content-marker\n");
    const { err, exitCode } = await run("config");
    expect(exitCode).toBe(1);
    expect(err).toContain("state.yaml");
    expect(err).not.toContain("fixture-content-marker");
  });

  it("set validates, saves, and the next show reports the state.yaml source", async () => {
    const set = await run("config", "set", "skillInstallMode", "native");
    expect(set.exitCode).toBe(0);
    expect(set.out).toContain("skillInstallMode = native");

    const { out } = await run("config", "--json");
    const parsed = JSON.parse(out) as { settings: Array<{ key: string; value: string; source: string }> };
    expect(parsed.settings.find((s) => s.key === "skillInstallMode")).toMatchObject({
      value: "native",
      source: "state.yaml",
    });
  });

  it.each([
    ["stuckWorkingMinutes", "15"],
    ["stuckBackgroundMinutes", "180"],
  ])("uses the default for a missing or invalid %s", async (key, fallback) => {
    for (const args of [[], ["0"], ["721"], ["9".repeat(400)], ["text"]]) {
      const result = await run("config", "set", key, ...args);
      expect(result.exitCode).toBe(0);
      expect(result.err.trim().split("\n")).toEqual([
        `${key} must be 5 to 720 minutes. Using the default of ${fallback} minutes.`,
      ]);
      expect(result.out).toContain(`${key} = ${fallback}`);
    }
  });

  it("set refuses a bad value with exit 1 and the allowed list", async () => {
    const { err, out, exitCode } = await run("config", "set", "claudePermissions", "never");
    expect(exitCode).toBe(1);
    expect(err).toContain("Invalid value for claudePermissions: never");
    expect(out).toContain("Allowed values: manage, keep");
  });

  it("rejects an unknown config subcommand", async () => {
    const { err, exitCode } = await run("config", "get");
    expect(exitCode).toBe(1);
    expect(err).toContain("Unknown config command: get");
  });
});

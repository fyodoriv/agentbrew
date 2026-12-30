import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autoRepairOptedOut, listSettings, SETTINGS, setSetting } from "./settings.js";
import { defaultState, getStatePath, invalidateState } from "./state.js";
import type { AgentBrewState } from "./types.js";

vi.mock("./paths.js", async (original) => ({
  ...(await original<typeof import("./paths.js")>()),
  PUBLISH_CONFIG_PATH: `${process.env.HOME}/publish.conf`,
}));

// Real state.yaml round trips in the scratch HOME from vitest.isolated-home.ts.
function readStateFile(): Record<string, unknown> {
  return yaml.load(readFileSync(getStatePath(), "utf-8")) as Record<string, unknown>;
}

describe("settings table", () => {
  beforeEach(() => {
    rmSync(dirname(getStatePath()), { recursive: true, force: true });
    invalidateState();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it.each(["stuckWorkingMinutes", "stuckBackgroundMinutes"])("leaves room for another scan with %s", (key) => {
    const setting = SETTINGS.find((entry) => entry.key === key);
    for (const value of ["5", "720"]) expect(setting?.accepts?.(value)).toBe(true);
    for (const value of ["0", "4", "721", "9".repeat(400), "text", ""]) {
      expect(setting?.accepts?.(value)).toBe(false);
      const row = listSettings({ ...defaultState(), [key]: value }).find((entry) => entry.key === key);
      expect(row).toMatchObject({ value: setting?.default, source: "default" });
    }
    expect(vi.mocked(console.error).mock.calls).toEqual(
      Array.from({ length: 6 }, () => [
        `${key} must be 5 to 720 minutes. Using the default of ${setting?.default} minutes.`,
      ]),
    );
  });

  it("has a default inside the allowed values for every key", () => {
    for (const setting of SETTINGS) {
      expect(setting.accepts?.(setting.default) ?? setting.allowed.includes(setting.default), setting.key).toBe(true);
    }
  });

  it("keeps the quota-sprint fallback file equal to the defaults here", () => {
    const fallback = JSON.parse(
      readFileSync("skill-plugins/workflow/quota-sprint/scripts/model-defaults.json", "utf-8"),
    ) as Record<string, string>;
    const defaults = Object.fromEntries(SETTINGS.map((s) => [s.key, s.default]));
    for (const [key, value] of Object.entries(fallback)) expect(value, key).toBe(defaults[key]);
    expect(Object.keys(fallback)).toEqual([
      "plannerModel",
      "plannerEffort",
      "implementerModel",
      "implementerEffort",
      "implementerAgents",
    ]);
  });

  it("saves a custom model id and agent list", () => {
    expect(setSetting("implementerModel", "vendor/model-9[1m]").ok).toBe(true);
    expect(setSetting("implementerAgents", "codex,claude").ok).toBe(true);
    const rows = listSettings().filter((r) => r.source === "state.yaml");
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ["implementerModel", "vendor/model-9[1m]"],
      ["implementerAgents", "codex,claude"],
    ]);
  });

  it.each([
    ["plannerModel", "-x"],
    ["implementerModel", ""],
    ["implementerModel", "model\n"],
    ["implementerModel", "a".repeat(81)],
    ["implementerEffort", "ultra"],
    ["implementerAgents", ""],
    ["implementerAgents", "claude,claude"],
    ["implementerAgents", "claude,nobody"],
    ["implementerAgents", "claude, kimi"],
  ])("refuses %s=%j and writes nothing", (key, value) => {
    expect(setSetting(key, value).ok).toBe(false);
    expect(listSettings().every((r) => r.source === "default")).toBe(true);
  });

  it("shows defaults with source 'default' when state.yaml is missing", () => {
    const rows = listSettings();
    expect(rows.map((r) => [r.key, r.value, r.source])).toEqual([
      ["scheduledRepairQueue", "direct", "default"],
      ["claudePermissions", "manage", "default"],
      ["skillInstallMode", "auto", "default"],
      ["workMachinePickup", "off", "default"],
      ["workMachinePickupWorkers", "2", "default"],
      ["autoRepair", "on", "default"],
      ["builtinCommands", "on", "default"],
      ["agentBoard", "on", "default"],
      ["agentBoardPrivateDirs", "none", "default"],
      ["hookDispatcher", "on", "default"],
      ["stuckWorkingMinutes", "15", "default"],
      ["stuckBackgroundMinutes", "180", "default"],
      ["stuckQueuedMinutes", "60", "default"],
      ["stuckMaxAgeDays", "7", "default"],
      ["plannerModel", "claude-opus-5-6", "default"],
      ["plannerEffort", "xhigh", "default"],
      ["implementerModel", "claude-sonnet-5-6", "default"],
      ["implementerEffort", "medium", "default"],
      ["implementerAgents", "claude,kimi,codex", "default"],
      ["issueOnly", "none", "default"],
      ["askFirst", "none", "default"],
    ]);
  });

  it("shows machine restrictions without grants and refuses agent changes", () => {
    const file = `${process.env.HOME}/publish.conf`;
    writeFileSync(file, "  issueOnly=locked,git.example.com  \n   \naskFirst=team/app\napprove=sample:team/app");
    const rows = listSettings().filter((row) => row.source === "publish.conf");
    rmSync(file);
    expect(rows.map((r) => [r.key, r.value, r.source])).toEqual([
      ["issueOnly", "locked,git.example.com", "publish.conf"],
      ["askFirst", "team/app", "publish.conf"],
    ]);
    for (const key of ["issueOnly", "askFirst", "approve"]) expect(setSetting(key, "none").ok).toBe(false);
  });

  it.each([
    ["On", "on"],
    ["TRUE", "on"],
    ["YeS", "on"],
    [true, "on"],
    ["OFF", "off"],
    ["fAlSe", "off"],
    ["No", "off"],
    [false, "off"],
    [null, undefined],
    ["", undefined],
    ["  ", undefined],
  ] as const)("reads saved autoRepair %j for both setup and config", (value, expected) => {
    mkdirSync(dirname(getStatePath()), { recursive: true });
    writeFileSync(getStatePath(), yaml.dump({ ...defaultState(), autoRepair: value }));
    expect(autoRepairOptedOut()).toBe(expected === "off");
    expect(listSettings().find((row) => row.key === "autoRepair")).toMatchObject({
      value: expected ?? "on",
      source: expected ? "state.yaml" : "default",
    });
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("Unknown autoRepair"));
    expect(readStateFile().autoRepair).toBe(value);
  });

  it("warns once for unknown autoRepair across repeated setup and config reads", () => {
    mkdirSync(dirname(getStatePath()), { recursive: true });
    writeFileSync(getStatePath(), yaml.dump({ ...defaultState(), autoRepair: "unexpected" }));
    expect(autoRepairOptedOut()).toBe(true);
    invalidateState();
    expect(listSettings().find((row) => row.key === "autoRepair")).toMatchObject({
      value: "off",
      source: "state.yaml",
    });
    expect(autoRepairOptedOut()).toBe(true);
    const warnings = vi
      .mocked(console.error)
      .mock.calls.filter(([line]) => String(line).includes("Unknown autoRepair"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toContain("agentbrew config set autoRepair off");
    expect(warnings[0][0]).not.toContain("unexpected");
    expect(readStateFile().autoRepair).toBe("unexpected");
  });

  it("persists a no to the repair job, so every later run honors it", () => {
    expect(autoRepairOptedOut()).toBe(false);
    expect(setSetting("autoRepair", "off").ok).toBe(true);
    invalidateState();
    expect(autoRepairOptedOut()).toBe(true);
  });

  it("treats AGENTBREW_NO_AUTO_SYNC=1 as a no for one run, even when state.yaml says on", () => {
    const on: AgentBrewState = { agents: [], catalogVersion: "x", autoRepair: "on" };
    expect(autoRepairOptedOut(on)).toBe(false);
    vi.stubEnv("AGENTBREW_NO_AUTO_SYNC", "1");
    expect(autoRepairOptedOut(on)).toBe(true);
    vi.unstubAllEnvs();
  });

  it("round-trips one value through state.yaml and keeps the other keys", () => {
    mkdirSync(dirname(getStatePath()), { recursive: true });
    writeFileSync(
      getStatePath(),
      yaml.dump({ schemaVersion: 1, agents: [{ name: "claude-code" }], catalogVersion: "x" }),
    );
    invalidateState();

    const result = setSetting("skillInstallMode", "native");

    expect(result.ok).toBe(true);
    const onDisk = readStateFile();
    expect(onDisk.skillInstallMode).toBe("native");
    expect(onDisk.agents).toEqual([{ name: "claude-code" }]);
    invalidateState();
    const row = listSettings().find((r) => r.key === "skillInstallMode");
    expect(row).toMatchObject({ value: "native", source: "state.yaml" });
  });

  it("creates a default state.yaml when none exists, so init keeps the choice later", () => {
    const result = setSetting("claudePermissions", "keep");
    expect(result.ok).toBe(true);
    expect(readStateFile()).toMatchObject({ claudePermissions: "keep", agents: [] });
  });

  it("refuses an unknown key and names the real keys", () => {
    const result = setSetting("claudePermission", "keep");
    expect(result).toMatchObject({ ok: false, error: "Unknown setting: claudePermission" });
    expect(result.ok ? "" : result.hint).toContain("claudePermissions, skillInstallMode, workMachinePickup");
  });

  it("refuses a value outside the allowed list and writes nothing", () => {
    const result = setSetting("claudePermissions", "off");
    expect(result).toMatchObject({ ok: false, error: "Invalid value for claudePermissions: off" });
    expect(result.ok ? "" : result.hint).toContain("manage, keep");
    expect(() => readFileSync(getStatePath())).toThrow();
  });

  it("refuses to save over a state.yaml it cannot read", () => {
    mkdirSync(dirname(getStatePath()), { recursive: true });
    writeFileSync(getStatePath(), "agents: [unclosed\n");
    invalidateState();

    const result = setSetting("claudePermissions", "keep");

    expect(result.ok).toBe(false);
    expect(readFileSync(getStatePath(), "utf-8")).toBe("agents: [unclosed\n");
  });
});

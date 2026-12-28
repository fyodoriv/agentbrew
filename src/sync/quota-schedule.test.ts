import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const launchctl = vi.hoisted(() => vi.fn((..._args: unknown[]) => ""));
const probe = vi.hoisted(() => vi.fn());
const targetsHome = vi.hoisted(() => vi.fn(() => true));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) };
});

vi.mock("../core/launchctl.js", () => ({
  launchdTargetsThisHome: targetsHome,
  probeLaunchctl: probe,
  runLaunchctl: launchctl,
}));

import { checkLaunchAgentPathDrift } from "../drift-checks/launchagent-path.js";
import { cleanupLegacyAgents, installLaunchAgent, repairAgentbrewLaunchAgentPaths } from "./launchagent.js";
import { LEGACY_QUOTA_PLIST, quotaSchedule } from "./quota-schedule.js";

const originalPlatform = process.platform;
const state = "/example/private-sprint";

function backupRoot(): string {
  return join(homedir(), ".local", "state", "agentbrew", "backups");
}

function launchAgentsDir(): string {
  return join(homedir(), "Library", "LaunchAgents");
}

function quotaPlistPath(): string {
  return join(launchAgentsDir(), LEGACY_QUOTA_PLIST);
}

function legacyQuotaPlist(owner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>com.agentbrew.quota-sprint</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>${homedir()}/.config/agentbrew/installed-skills/quota-sprint/scripts/sprint.sh</string><string>pace</string><string>--scheduled</string></array>
<key>StartInterval</key><integer>60</integer>
<key>EnvironmentVariables</key><dict>
<key>SPRINT_DIR</key><string>${owner}</string>
<key>PATH</key><string>/usr/bin:/bin</string>
</dict>
</dict></plist>
`;
}

function writePlist(name: string, content: string): string {
  mkdirSync(launchAgentsDir(), { recursive: true });
  const path = join(launchAgentsDir(), name);
  writeFileSync(path, content);
  return path;
}

function mutatingLaunchctlCalls(): unknown[][] {
  return launchctl.mock.calls.filter((call) => {
    const verb = (call[0] as string[])[0];
    return !["print", "print-disabled", "list"].includes(verb);
  });
}

beforeEach(() => {
  vi.mocked(writeFileSync).mockReset();
  rmSync(launchAgentsDir(), { recursive: true, force: true });
  rmSync(backupRoot(), { recursive: true, force: true });
  launchctl.mockClear();
  probe.mockReset();
  targetsHome.mockReset().mockReturnValue(true);
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform });
  vi.restoreAllMocks();
});

describe("quotaSchedule", () => {
  it("refuses new quota timers before calling launchctl", () => {
    expect(() => quotaSchedule("on", state)).toThrow("foreground");
    expect(probe).not.toHaveBeenCalled();
    expect(launchctl).not.toHaveBeenCalled();
    expect(existsSync(quotaPlistPath())).toBe(false);
  });

  it("accepts only off with an absolute sprint directory", () => {
    for (const [mode, dir] of [
      ["inspect", state],
      ["bogus", state],
      ["off", "relative/dir"],
    ]) {
      expect(() => quotaSchedule(mode, dir)).toThrow("Expected off and an absolute sprint directory");
    }
    expect(probe).not.toHaveBeenCalled();
    expect(launchctl).not.toHaveBeenCalled();
  });

  it("refuses to touch launchd when HOME is not the signed-in user's home", () => {
    targetsHome.mockReturnValue(false);
    expect(() => quotaSchedule("off", state)).toThrow("signed-in Mac user's home");
    expect(probe).not.toHaveBeenCalled();
    expect(launchctl).not.toHaveBeenCalled();
  });

  it("refuses to remove a schedule owned by another sprint directory", () => {
    const path = writePlist(LEGACY_QUOTA_PLIST, legacyQuotaPlist("/other/sprint"));
    probe.mockReturnValue({ status: 113, stdout: "" });

    expect(() => quotaSchedule("off", state)).toThrow("different sprint directory");
    expect(readFileSync(path, "utf8")).toBe(legacyQuotaPlist("/other/sprint"));
    expect(mutatingLaunchctlCalls()).toEqual([]);
  });

  it("refuses to boot out a loaded job that has no ownership plist", () => {
    probe.mockReturnValue({ status: 0, stdout: "state = running" });

    expect(() => quotaSchedule("off", state)).toThrow("no ownership plist");
    expect(mutatingLaunchctlCalls()).toEqual([]);
  });

  it("boots out a loaded owned schedule and removes its plist", () => {
    const path = writePlist(LEGACY_QUOTA_PLIST, legacyQuotaPlist(state));
    const before = readFileSync(path);
    probe.mockReturnValueOnce({ status: 0, stdout: "state = running" }).mockReturnValue({ status: 113, stdout: "" });
    vi.mocked(console.log).mockRestore();
    const receipt = vi.spyOn(console, "log");

    quotaSchedule("off", state);

    const service = `gui/${process.getuid?.()}/com.agentbrew.quota-sprint`;
    expect(probe).toHaveBeenCalledWith(["print", service], 10_000);
    expect(launchctl).toHaveBeenCalledWith(["bootout", service], { timeout: 10_000 });
    expect(existsSync(path)).toBe(false);
    const [stamp] = readdirSync(backupRoot());
    const backup = join(backupRoot(), stamp, LEGACY_QUOTA_PLIST);
    expect(readFileSync(backup)).toEqual(before);
    expect(statSync(join(backupRoot(), stamp)).mode & 0o777).toBe(0o700);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(receipt).toHaveBeenCalledWith(`Removed legacy quota plist. Backup: ${backup}`);
  });

  it("keeps the owned plist and loaded job when the backup fails", () => {
    const path = writePlist(LEGACY_QUOTA_PLIST, legacyQuotaPlist(state));
    probe.mockReturnValue({ status: 0, stdout: "state = running" });
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error("disk full during backup");
    });

    expect(() => quotaSchedule("off", state)).toThrow("disk full during backup");
    expect(readFileSync(path, "utf8")).toBe(legacyQuotaPlist(state));
    expect(mutatingLaunchctlCalls()).toEqual([]);
  });

  it("does nothing when the legacy plist and job are absent", () => {
    probe.mockReturnValue({ status: 113, stdout: "" });

    quotaSchedule("off", state);

    expect(existsSync(backupRoot())).toBe(false);
    expect(mutatingLaunchctlCalls()).toEqual([]);
    expect(console.log).not.toHaveBeenCalled();
  });

  it("removes an unloaded owned plist without calling bootout", () => {
    const dir = "/example/private & sprint";
    const path = writePlist(LEGACY_QUOTA_PLIST, legacyQuotaPlist("/example/private &amp; sprint"));
    probe.mockReturnValue({ status: 113, stdout: "" });

    quotaSchedule("off", dir);

    expect(mutatingLaunchctlCalls()).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });
});

describe("routine scheduler install, sync and repair", () => {
  it("preserves a retired timer across repeated on attempts and repair", async () => {
    const original = legacyQuotaPlist(state);
    const path = writePlist(LEGACY_QUOTA_PLIST, original);

    expect(() => quotaSchedule("on", state)).toThrow("foreground");
    await expect(repairAgentbrewLaunchAgentPaths()).resolves.toEqual({ repaired: 0, failed: [] });
    expect(() => quotaSchedule("on", state)).toThrow("foreground");

    expect(readFileSync(path, "utf8")).toBe(original);
    expect(mutatingLaunchctlCalls()).toEqual([]);
  });

  it("reports no drift and performs no repair or reload for a stale retired quota plist", async () => {
    const path = writePlist(LEGACY_QUOTA_PLIST, legacyQuotaPlist(state));
    const before = readFileSync(path, "utf8");

    expect(checkLaunchAgentPathDrift()).toEqual([]);
    await expect(repairAgentbrewLaunchAgentPaths()).resolves.toEqual({ repaired: 0, failed: [] });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(mutatingLaunchctlCalls()).toEqual([]);
  });

  it("repairs other agentbrew jobs during sync without touching the retired quota plist", async () => {
    const quotaPath = writePlist(LEGACY_QUOTA_PLIST, legacyQuotaPlist(state));
    const maintainPath = writePlist(
      "com.agentbrew.mcp-memory-maintain.plist",
      `<plist><dict><key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin</string></dict></dict></plist>`,
    );

    const drift = checkLaunchAgentPathDrift();
    expect(drift.length).toBeGreaterThan(0);
    expect(drift.every((item) => item.detail.includes("mcp-memory-maintain.plist"))).toBe(true);
    await expect(repairAgentbrewLaunchAgentPaths()).resolves.toEqual({ repaired: 1, failed: [] });

    expect(readFileSync(quotaPath, "utf8")).toBe(legacyQuotaPlist(state));
    expect(readFileSync(maintainPath, "utf8")).toContain("<key>LANG</key>");
    const reloaded = mutatingLaunchctlCalls().map((call) => (call[0] as string[]).slice(0, 2));
    expect(reloaded).toEqual([
      ["unload", maintainPath],
      ["load", maintainPath],
    ]);
  });

  it("installs only the check job and never writes or loads the quota timer", async () => {
    await installLaunchAgent();

    const written = readdirSync(launchAgentsDir()).sort();
    expect(written).toEqual(["com.agentbrew.check.plist"]);
    const loaded = mutatingLaunchctlCalls()
      .map((call) => call[0] as string[])
      .filter((args) => args[0] === "load");
    expect(loaded).toEqual([["load", join(launchAgentsDir(), "com.agentbrew.check.plist")]]);
  });

  it("leaves the retired quota plist for schedule off during legacy cleanup", () => {
    const quotaPath = writePlist(LEGACY_QUOTA_PLIST, legacyQuotaPlist(state));
    writePlist("com.agentbrew.watch.plist", "<plist/>");
    writePlist("com.agentbrew.drift.plist", "<plist/>");

    expect(cleanupLegacyAgents()).toBe(2);
    expect(existsSync(quotaPath)).toBe(true);
    expect(readdirSync(launchAgentsDir())).toEqual([LEGACY_QUOTA_PLIST]);
  });
});

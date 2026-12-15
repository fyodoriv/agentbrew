import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferToOllamaApp, ollamaAppOwnsStartup, retireAgentbrewOllamaPlist } from "./ollama-app-owner.js";

const PLIST =
  '<?xml version="1.0"?>\n<plist><dict><key>Label</key><string>com.agentbrew.ollama</string></dict></plist>\n';

let dir: string;
let plistPath: string;
let backupDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ollama-app-owner-"));
  plistPath = join(dir, "LaunchAgents", "com.agentbrew.ollama.plist");
  backupDir = join(dir, "backups", "launchagents");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function writePlist(): void {
  mkdirSync(join(dir, "LaunchAgents"), { recursive: true });
  writeFileSync(plistPath, PLIST);
}

describe("ollamaAppOwnsStartup", () => {
  it("finds the app login item in launchctl list output", () => {
    const list = "PID\tStatus\tLabel\n812\t0\tcom.ollama.ollama\n-\t1\tcom.agentbrew.ollama\n";
    expect(ollamaAppOwnsStartup(list)).toBe(true);
  });

  it("ignores Macs without the app and look-alike labels", () => {
    expect(ollamaAppOwnsStartup("PID\tStatus\tLabel\n-\t1\tcom.agentbrew.ollama\n")).toBe(false);
    expect(ollamaAppOwnsStartup("-\t0\tcom.ollama.ollama.helper\n")).toBe(false);
    expect(ollamaAppOwnsStartup("")).toBe(false);
  });
});

describe("retireAgentbrewOllamaPlist", () => {
  it("does nothing when no agentbrew launcher exists", () => {
    const unload = vi.fn();
    expect(retireAgentbrewOllamaPlist({ plistPath, backupDir, unload })).toEqual({ status: "absent" });
    expect(unload).not.toHaveBeenCalled();
    expect(existsSync(backupDir)).toBe(false);
  });

  it("backs up byte for byte, unloads, and removes the launcher", () => {
    writePlist();
    const unload = vi.fn();
    const result = retireAgentbrewOllamaPlist({ plistPath, backupDir, unload, stamp: "t1" });
    expect(result).toEqual({ status: "retired", backupPath: join(backupDir, "com.agentbrew.ollama.t1.plist") });
    expect(unload).toHaveBeenCalledWith(plistPath);
    expect(existsSync(plistPath)).toBe(false);
    expect(readFileSync(join(backupDir, "com.agentbrew.ollama.t1.plist"), "utf-8")).toBe(PLIST);
    expect(readdirSync(backupDir)).toEqual(["com.agentbrew.ollama.t1.plist"]);
  });

  it("keeps the launcher when the restore rehearsal does not match", () => {
    writePlist();
    const unload = vi.fn();
    const corruptCopy = (_from: string, to: string) => writeFileSync(to, "corrupt");
    const result = retireAgentbrewOllamaPlist({ plistPath, backupDir, unload, copy: corruptCopy, stamp: "t2" });
    expect(result.status).toBe("restore-mismatch");
    expect(unload).not.toHaveBeenCalled();
    expect(readFileSync(plistPath, "utf-8")).toBe(PLIST);
  });
});

describe("deferToOllamaApp", () => {
  const base = () => ({
    plistPath,
    backupDir,
    unload: vi.fn(),
    load: vi.fn(),
    sleep: vi.fn(),
    attempts: 3,
  });

  it("changes nothing on a dry run", () => {
    writePlist();
    const options = { ...base(), dryRun: true, isRunning: vi.fn(() => true) };
    expect(deferToOllamaApp(options)).toBe("dry-run");
    expect(readFileSync(plistPath, "utf-8")).toBe(PLIST);
    expect(options.unload).not.toHaveBeenCalled();
    expect(existsSync(backupDir)).toBe(false);
  });

  it("retires the launcher and confirms the app serves the API", () => {
    writePlist();
    const options = { ...base(), dryRun: false, isRunning: vi.fn(() => true) };
    expect(deferToOllamaApp(options)).toBe("running");
    expect(existsSync(plistPath)).toBe(false);
    expect(options.load).not.toHaveBeenCalled();
  });

  it("restores the old launcher from backup when the app does not answer", () => {
    writePlist();
    const options = { ...base(), dryRun: false, isRunning: vi.fn(() => false) };
    expect(deferToOllamaApp(options)).toBe("restored");
    expect(options.isRunning).toHaveBeenCalledTimes(3);
    expect(options.sleep).toHaveBeenCalledTimes(2);
    expect(readFileSync(plistPath, "utf-8")).toBe(PLIST);
    expect(options.load).toHaveBeenCalledWith(plistPath);
  });

  it("supports a Mac with the app and no old launcher", () => {
    const options = { ...base(), dryRun: false, isRunning: vi.fn(() => true) };
    expect(deferToOllamaApp(options)).toBe("running");
    expect(options.unload).not.toHaveBeenCalled();
    expect(existsSync(plistPath)).toBe(false);
  });
});

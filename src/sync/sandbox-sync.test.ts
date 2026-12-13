import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Manifest } from "../manifest.js";
import { orcaSocketDir, planSandboxSockets, syncSandboxSockets } from "./sandbox-sync.js";

const DIR = "/h/Library/Application Support/orca";
let dir: string;
let settingsPath: string;

function writeSettings(value: object): void {
  writeFileSync(settingsPath, `${JSON.stringify(value, null, 2)}\n`);
}

function readSettings(): Record<string, any> {
  return JSON.parse(readFileSync(settingsPath, "utf-8"));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sandbox-sync-"));
  settingsPath = join(dir, "settings.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("orcaSocketDir", () => {
  it("is null off macOS, where the sandbox cannot allow a socket by path", () => {
    expect(orcaSocketDir("linux")).toBeNull();
  });

  it("is null on macOS when Orca is not installed", () => {
    expect(orcaSocketDir("darwin")).toBeNull();
  });

  it("is the absolute Orca app-support folder on macOS when it exists", () => {
    const orca = join(homedir(), "Library", "Application Support", "orca");
    mkdirSync(orca, { recursive: true });
    try {
      expect(orcaSocketDir("darwin")).toBe(orca);
    } finally {
      rmSync(join(homedir(), "Library"), { recursive: true, force: true });
    }
  });
});

describe("planSandboxSockets", () => {
  it.each([
    ["no sandbox key", undefined, [], "added"],
    ["sandbox without network", { enabled: true }, [], "added"],
    ["other sockets only", { network: { allowUnixSockets: ["/var/run/docker.sock"] } }, [], "added"],
    ["already listed", { network: { allowUnixSockets: [DIR] } }, [DIR], "unchanged"],
    ["listed by the user", { network: { allowUnixSockets: [DIR] } }, [], "unchanged"],
    ["every socket allowed", { network: { allowAllUnixSockets: true } }, [], "unchanged"],
    ["removed by the user after we added it", { network: { allowUnixSockets: [] } }, [DIR], "kept-user"],
    ["sandbox is not an object", "on", [], "skipped"],
    ["network is not an object", { network: [] }, [], "skipped"],
    ["sockets is not a list", { network: { allowUnixSockets: DIR } }, [], "skipped"],
  ])("%s → %s", (_label, sandbox, managed, action) => {
    expect(planSandboxSockets(sandbox, managed as string[], DIR)).toBe(action);
  });
});

describe("syncSandboxSockets", () => {
  it("adds the Orca folder, keeps other keys and sockets, and records ownership", () => {
    writeSettings({
      model: "opus",
      sandbox: { enabled: true, network: { allowUnixSockets: ["/var/run/docker.sock"] } },
    });
    const manifest: Manifest = { hashes: {} };

    expect(syncSandboxSockets({ settingsPath, manifest, dryRun: false, dir: DIR })).toBe("added");

    const settings = readSettings();
    expect(settings.model).toBe("opus");
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.network.allowUnixSockets).toEqual(["/var/run/docker.sock", DIR]);
    expect(manifest.managedSandboxSockets).toEqual([DIR]);
  });

  it("creates the settings file when it is absent", () => {
    const manifest: Manifest = { hashes: {} };

    expect(syncSandboxSockets({ settingsPath, manifest, dryRun: false, dir: DIR })).toBe("added");
    expect(readSettings()).toEqual({ sandbox: { network: { allowUnixSockets: [DIR] } } });
  });

  it("is idempotent", () => {
    const manifest: Manifest = { hashes: {} };
    syncSandboxSockets({ settingsPath, manifest, dryRun: false, dir: DIR });
    const first = readFileSync(settingsPath, "utf-8");

    expect(syncSandboxSockets({ settingsPath, manifest, dryRun: false, dir: DIR })).toBe("unchanged");
    expect(readFileSync(settingsPath, "utf-8")).toBe(first);
  });

  it("never adds the folder back after the user removed it", () => {
    writeSettings({ sandbox: { network: { allowUnixSockets: [] } } });
    const manifest: Manifest = { hashes: {}, managedSandboxSockets: [DIR] };

    expect(syncSandboxSockets({ settingsPath, manifest, dryRun: false, dir: DIR })).toBe("kept-user");
    expect(readSettings().sandbox.network.allowUnixSockets).toEqual([]);
  });

  it("writes nothing on a dry run", () => {
    writeSettings({ model: "opus" });
    const before = readFileSync(settingsPath, "utf-8");
    const manifest: Manifest = { hashes: {} };

    expect(syncSandboxSockets({ settingsPath, manifest, dryRun: true, dir: DIR })).toBe("added");
    expect(readFileSync(settingsPath, "utf-8")).toBe(before);
    expect(manifest.managedSandboxSockets).toBeUndefined();
  });

  it("does nothing when Orca is absent", () => {
    expect(syncSandboxSockets({ settingsPath, manifest: { hashes: {} }, dryRun: false, dir: null })).toBeNull();
    expect(() => readFileSync(settingsPath)).toThrow();
  });

  it("never rewrites a settings file it cannot parse", () => {
    writeFileSync(settingsPath, "{ not json");

    expect(syncSandboxSockets({ settingsPath, manifest: { hashes: {} }, dryRun: false, dir: DIR })).toBeNull();
    expect(readFileSync(settingsPath, "utf-8")).toBe("{ not json");
  });
});

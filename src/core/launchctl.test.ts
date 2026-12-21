import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeLaunchctl } from "../test-utils/fake-launchctl.js";
import { launchdTargetsThisHome, ProbeTimeoutError, probeLaunchctl, runLaunchctl } from "./launchctl.js";

let fake: ReturnType<typeof installFakeLaunchctl>;

beforeEach(() => {
  fake = installFakeLaunchctl();
});

afterEach(() => {
  fake.restore();
  vi.unstubAllEnvs();
});

describe("launchctl guard", () => {
  it("never changes launchd when HOME is not the user's home folder", () => {
    expect(launchdTargetsThisHome()).toBe(false);

    for (const verb of ["load", "unload", "bootstrap", "bootout", "enable", "disable", "kickstart"]) {
      expect(runLaunchctl([verb, "/nonexistent/scratch.plist"])).toBe("");
    }

    expect(fake.calls()).toEqual([]);
  });

  it("still runs read-only queries under a scratch HOME", () => {
    expect(() => runLaunchctl(["print", "gui/0/none"])).toThrow();
    expect(fake.calls()).toEqual([["print", "gui/0/none"]]);
  });

  it("allows a read-only launchd environment probe", () => {
    expect(probeLaunchctl(["getenv", "MCP_MEMORY_SQLITE_PATH"], 5_000)).toEqual({ status: 0, stdout: "" });
    expect(fake.calls()).toEqual([["getenv", "MCP_MEMORY_SQLITE_PATH"]]);
  });

  it("changes launchd when HOME is the user's home folder, with or without a trailing slash", () => {
    vi.stubEnv("HOME", `${userInfo().homedir}/`);
    expect(launchdTargetsThisHome()).toBe(true);
    runLaunchctl(["load", "/nonexistent/real plist.plist"]);
    expect(fake.calls()).toEqual([["load", "/nonexistent/real plist.plist"]]);
  });
});

/** A fake launchctl first on PATH that sleeps 2 s on the first call, or on every call. */
function installSlowLaunchctl(always: boolean): () => void {
  const dir = mkdtempSync(join(tmpdir(), "slow-launchctl-"));
  const marker = join(dir, "first-call-done");
  const script = join(dir, "launchctl");
  const slow = always ? "exec sleep 2" : `[ -f '${marker}' ] || { : > '${marker}'; exec sleep 2; }`;
  writeFileSync(script, `#!/bin/sh\n${slow}\nprintf 'job\\n'\nexit 0\n`);
  chmodSync(script, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${previousPath ?? ""}`;
  return () => {
    process.env.PATH = previousPath;
  };
}

describe("launchctl probe timeout", () => {
  it("retries a timed-out probe once with a longer limit", () => {
    const restore = installSlowLaunchctl(false);
    try {
      expect(probeLaunchctl(["print", "gui/0/slow"], 300)).toEqual({ status: 0, stdout: "job\n" });
    } finally {
      restore();
    }
  });

  it("names the timeout when the retry times out too", () => {
    const restore = installSlowLaunchctl(true);
    try {
      expect(() => probeLaunchctl(["print", "gui/0/slow"], 100)).toThrow(ProbeTimeoutError);
      expect(() => probeLaunchctl(["print", "gui/0/slow"], 100)).toThrow("launchctl timed out after 0.3 s");
    } finally {
      restore();
    }
  });
});

describe("launchctl call sites", () => {
  it("each guarded shell spawn checks the HOME guard first", () => {
    const text = readFileSync(join(import.meta.dirname, "..", "sync", "launchagent.ts"), "utf-8");
    const reload = text.slice(text.indexOf("function reloadAfterExit("));
    expect(reload.slice(0, reload.indexOf("spawn("))).toContain("if (!launchdTargetsThisHome()) return;");
  });
});

import { spawn } from "node:child_process";
import { lstatSync, lutimesSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Set `once` to remove the lock just before it is read. */
const vanish = vi.hoisted(() => ({ once: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readlinkSync: (path: string) => {
      if (vanish.once) {
        vanish.once = false;
        actual.rmSync(path);
      }
      return actual.readlinkSync(path);
    },
  };
});

import { MEMORY_PINNED_SPEC } from "./constants.js";
import {
  acquireMemoryDbLock,
  clearMemoryUpgrade,
  memoryDbBlockReason,
  memoryPlistPath,
  memoryUpgradeRecorded,
  memoryUpgradeStartAuthorized,
  recordMemoryUpgrade,
} from "./db-guard.js";
import { invokeMemory, invokeMemoryMaintenance } from "./invoke.js";
import { createFetchMemoryMcpClient } from "./mcp-client.js";
import { defaultMemoryDbPath, memoryDbLockPath } from "./paths.js";

// A binary that always exits 0, so a result that is not blocked means it ran.
const RUNS = { memoryBin: "true" };

function installJobWithPin(pin: string): void {
  mkdirSync(dirname(memoryPlistPath()), { recursive: true });
  writeFileSync(
    memoryPlistPath(),
    `<key>ProgramArguments</key><array><string>--from</string><string>${pin}</string></array>`,
  );
}

function holdLock(pid: number): void {
  mkdirSync(dirname(memoryDbLockPath()), { recursive: true });
  symlinkSync(String(pid), memoryDbLockPath());
}

afterEach(() => {
  rmSync(memoryPlistPath(), { force: true });
  rmSync(memoryDbLockPath(), { force: true });
  clearMemoryUpgrade();
});

describe("database guard (#2494)", () => {
  it.each(["recorded", "pending"])("accepts a %s receipt after the device number changes", (kind) => {
    const db = defaultMemoryDbPath();
    const pending = kind === "pending";
    const path = `${db}.agentbrew-upgrade.json${pending ? ".pending" : ""}`;
    mkdirSync(dirname(db), { recursive: true });
    try {
      writeFileSync(db, "synthetic store");
      if (pending) holdLock(process.pid);
      const { dev, ino, birthtimeNs } = lstatSync(db, { bigint: true });
      const store = `${dev + 1n}:${ino}:${birthtimeNs}`;
      writeFileSync(path, JSON.stringify({ store, pin: MEMORY_PINNED_SPEC, pid: pending ? process.pid : undefined }));
      expect(pending ? memoryUpgradeStartAuthorized(homedir()) : memoryUpgradeRecorded()).toBe(true);
    } finally {
      rmSync(path, { force: true });
      rmSync(db, { force: true });
    }
  });

  it("runs a command without a job or with the expected pin", () => {
    expect(invokeMemory(["check-db"], RUNS).ok).toBe(true);
    installJobWithPin(MEMORY_PINNED_SPEC);
    expect(invokeMemory(["check-db"], RUNS).ok).toBe(true);
  });

  it.each([false, true])("blocks an existing unmarked database with plist present: %s", (installed) => {
    const db = defaultMemoryDbPath();
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, "synthetic store");
    try {
      if (installed) installJobWithPin(MEMORY_PINNED_SPEC);
      expect(invokeMemory(["check-db"], RUNS)).toMatchObject({
        blocked: true,
        stderr: "Run `agentbrew memory upgrade` before opening this existing store with memory service 14.x.",
      });
    } finally {
      rmSync(db, { force: true });
    }
  });

  it("does not reuse the marker when a different database takes the same path", () => {
    const db = defaultMemoryDbPath();
    mkdirSync(dirname(db), { recursive: true });
    try {
      writeFileSync(db, "synthetic approved store");
      recordMemoryUpgrade(homedir());
      expect(invokeMemory(["check-db"], RUNS).ok).toBe(true);
      renameSync(db, `${db}.original`);
      writeFileSync(db, "synthetic replacement store");
      expect(invokeMemory(["check-db"], RUNS).blocked).toBe(true);
    } finally {
      rmSync(db, { force: true });
      rmSync(`${db}.original`, { force: true });
    }
  });

  it("refuses loopback HTTP calls to an unmarked store with a current plist", async () => {
    installJobWithPin(MEMORY_PINNED_SPEC);
    const db = defaultMemoryDbPath();
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, "synthetic store");
    try {
      const fetchImpl = vi.fn<typeof fetch>();
      const client = createFetchMemoryMcpClient({ fetchImpl });
      await expect(client.callRenamedTool("memory_commit_session", {})).rejects.toThrow("agentbrew memory upgrade");
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      rmSync(db, { force: true });
    }
  });

  it.each(["maintain", "check-db", "dashboard"])("does not run %s when the job has another pin", (command) => {
    installJobWithPin("mcp-memory-service[sqlite]==11.7.0");
    const result = invokeMemory([command], RUNS);
    expect(result).toMatchObject({ ok: false, blocked: true, stdout: "" });
    expect(result.stderr).toContain("agentbrew memory upgrade");
  });

  it("keeps maintenance blocked without a check-db fallback", () => {
    installJobWithPin("mcp-memory-service[sqlite]==11.7.0");
    expect(invokeMemoryMaintenance(RUNS)).toMatchObject({ blocked: true, command: "maintain" });
    expect(memoryDbBlockReason()).toContain("agentbrew memory upgrade");
  });

  it("does not run while another live process holds the lock", () => {
    holdLock(process.ppid);
    expect(invokeMemory(["check-db"], RUNS)).toMatchObject({ ok: false, blocked: true });
    expect(acquireMemoryDbLock()).toBeUndefined();
  });

  it("uses the same store lock with a different XDG_STATE_HOME", () => {
    const original = memoryDbLockPath();
    holdLock(process.ppid);
    try {
      vi.stubEnv("XDG_STATE_HOME", join(homedir(), "another-state-directory"));
      expect(memoryDbLockPath()).toBe(original);
      expect(invokeMemory(["check-db"], RUNS).blocked).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(original, { force: true });
    }
  });

  it("#3132 resumes recovery after the previous waiter died", () => {
    holdLock(2 ** 30);
    const recovery = `${memoryDbLockPath()}.recovery`;
    mkdirSync(recovery);
    const old = new Date(Date.now() - 3_600_000);
    lutimesSync(recovery, old, old);
    const release = acquireMemoryDbLock();
    expect(release).toBeDefined();
    release?.();
    expect(lstatSync(recovery, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("#3132 respects a live recovery waiter and replaces a dead one", () => {
    holdLock(2 ** 30);
    const recovery = `${memoryDbLockPath()}.recovery`;
    symlinkSync(String(process.ppid), recovery);
    expect(acquireMemoryDbLock()).toBeUndefined();
    rmSync(recovery);
    symlinkSync(String(2 ** 30), recovery);
    const release = acquireMemoryDbLock();
    expect(release).toBeDefined();
    release?.();
    expect(lstatSync(recovery, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("takes a lock that vanishes while it is read", () => {
    holdLock(process.ppid);
    vanish.once = true;
    const release = acquireMemoryDbLock();
    expect(release).toBeDefined();
    release?.();
  });

  it("replaces the lock of a dead process and lets its own holder enter again", () => {
    holdLock(2 ** 30);
    const release = acquireMemoryDbLock();
    expect(release).toBeDefined();
    expect(invokeMemory(["check-db"], RUNS).ok).toBe(true);
    release?.();
  });
});

describe("a reused process number (#3062)", () => {
  it("does not keep a lock that is older than the process with its number", () => {
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      holdLock(other.pid as number);
      expect(acquireMemoryDbLock()).toBeUndefined();
      const beforeThePowerLoss = new Date(Date.now() - 3_600_000);
      lutimesSync(memoryDbLockPath(), beforeThePowerLoss, beforeThePowerLoss);
      const release = acquireMemoryDbLock();
      expect(release).toBeDefined();
      release?.();
    } finally {
      other.kill();
    }
  });

  it("takes an old lock with its own number as a new lock, not as one it holds", () => {
    holdLock(process.pid);
    const beforeTheRestart = new Date(Date.now() - 3_600_000);
    lutimesSync(memoryDbLockPath(), beforeTheRestart, beforeTheRestart);
    const release = acquireMemoryDbLock();
    expect(lstatSync(memoryDbLockPath()).mtimeMs).toBeGreaterThan(beforeTheRestart.getTime());
    release?.();
    expect(lstatSync(memoryDbLockPath(), { throwIfNoEntry: false })).toBeUndefined();
  });
});

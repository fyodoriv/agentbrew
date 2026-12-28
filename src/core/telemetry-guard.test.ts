import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireLock } from "./telemetry.js";

/** Runs right after a takeover guard is moved away, the moment in which it does not exist. */
const moved = vi.hoisted(() => ({ guard: undefined as (() => void) | undefined }));

const faults = vi.hoisted(() => ({
  afterLink: undefined as (() => void) | undefined,
  denied: undefined as string | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: (from: string, to: string) => {
      fs.linkSync(from, to);
      faults.afterLink?.();
    },
    rmSync: (file: string, options?: import("node:fs").RmOptions) => {
      if (file === faults.denied) throw Object.assign(new Error("guard removal denied"), { code: "EPERM" });
      fs.rmSync(file, options);
    },
    renameSync: (from: string, to: string) => {
      fs.renameSync(from, to);
      if (from.endsWith(".steal")) moved.guard?.();
    },
  };
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ab-tel-guard-"));
});

afterEach(() => {
  moved.guard = undefined;
  faults.afterLink = undefined;
  faults.denied = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("telemetry takeover guard", () => {
  function abandoned() {
    const lock = join(dir, "telemetry.json.lock");
    const guard = `${lock}.steal`;
    const old = new Date(Date.now() - 10 * 60_000);
    for (const path of [lock, guard]) {
      writeFileSync(path, `1 ${"c".repeat(32)}`);
      utimesSync(path, old, old);
    }
    return { lock, guard };
  }

  it("leaves no orphan lock when stale guard cleanup fails", () => {
    const { lock, guard } = abandoned();
    faults.denied = guard;
    const release = acquireLock(lock);
    release?.();
    faults.denied = undefined;
    const next = acquireLock(lock);
    expect(next?.holds()).toBe(true);
    next?.();
  });

  it("preserves a guard claimed while the winner was paused", () => {
    const { lock, guard } = abandoned();
    const newer = `3 ${"e".repeat(32)}`;
    faults.afterLink = () => {
      // Another takeover completed and a later claimant reused the lower guard.
      rmSync(lock);
      writeFileSync(lock, `2 ${"d".repeat(32)}`);
      rmSync(guard, { force: true });
      writeFileSync(guard, newer);
    };
    acquireLock(lock)?.();
    expect(existsSync(guard) && readFileSync(guard, "utf-8")).toBe(newer);
  });

  it("never lets a second takeover start beside a live one", () => {
    const lock = join(dir, "telemetry.json.lock");
    const guard = `${lock}.steal`;
    const old = new Date(Date.now() - 10 * 60_000);
    const dead = `1 ${"c".repeat(32)}`;
    for (const [file, token] of [
      [lock, dead],
      [guard, `2 ${"d".repeat(32)}`],
    ]) {
      writeFileSync(file, token);
      utimesSync(file, old, old);
    }
    // A second takeover tries while the guard of the live one is moved away.
    let beside: unknown;
    moved.guard = () => {
      moved.guard = undefined;
      beside = acquireLock(lock);
    };
    // This process saw a stale guard. Before it acts, another process replaces it for its own takeover.
    const late = acquireLock(lock, undefined, () => {
      rmSync(guard);
      writeFileSync(guard, `3 ${"e".repeat(32)}`);
    });

    expect(late).toBeUndefined();
    expect(beside).toBeUndefined();
    // The live takeover still owns the dead lock: nobody else replaced it.
    expect(readFileSync(lock, "utf-8")).toBe(dead);
  });
});

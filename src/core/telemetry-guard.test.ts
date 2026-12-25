import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireLock } from "./telemetry.js";

/** Runs right after a takeover guard is moved away, the moment in which it does not exist. */
const moved = vi.hoisted(() => ({ guard: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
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
  rmSync(dir, { recursive: true, force: true });
});

describe("telemetry takeover guard", () => {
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

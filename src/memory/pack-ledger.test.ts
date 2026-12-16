import fs, { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listInstalledPackLedgers,
  type PackInstallLedger,
  PackLedgerParseError,
  readPackLedger,
  writePackLedger,
} from "./pack-ledger.js";
import { memoryPackLedgerPath, memoryPacksLedgerDir } from "./paths.js";

function ledger(packId: string, memoryId: string): PackInstallLedger {
  return {
    packId,
    version: "1.0.0",
    fingerprint: "fp",
    packPath: "/packs/demo",
    installedAt: "2026-12-16T00:00:00.000Z",
    records: { r1: { memoryId, revision: 1, sourceFingerprint: "s", contentFingerprint: "c" } },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pack ledger", () => {
  it("raises an error that names the file when the ledger is truncated", () => {
    mkdirSync(memoryPacksLedgerDir(), { recursive: true });
    const path = memoryPackLedgerPath("torn");
    writeFileSync(path, JSON.stringify(ledger("torn", "m-1"), null, 2).slice(0, 40), "utf-8");

    expect(() => readPackLedger("torn")).toThrow(PackLedgerParseError);
    expect(() => readPackLedger("torn")).toThrow(path);
    expect(() => listInstalledPackLedgers()).toThrow(path);
  });

  it("returns undefined only when no ledger file exists", () => {
    expect(readPackLedger("missing")).toBeUndefined();
  });

  it("keeps the old ledger intact when a write fails midway", () => {
    writePackLedger(ledger("demo", "m-old"));
    const before = readFileSync(memoryPackLedgerPath("demo"), "utf-8");

    const realWriteSync = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: string) => {
      realWriteSync(fd, data.slice(0, Math.floor(data.length / 2)));
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }) as unknown as typeof fs.writeSync);

    expect(() => writePackLedger(ledger("demo", "m-new"))).toThrow(/ENOSPC/);
    vi.restoreAllMocks();

    expect(readFileSync(memoryPackLedgerPath("demo"), "utf-8")).toBe(before);
    expect(readPackLedger("demo")?.records.r1?.memoryId).toBe("m-old");
    expect(readdirSync(memoryPacksLedgerDir()).filter((f) => f.startsWith("demo"))).toEqual(["demo.json"]);
  });

  it("round-trips a written ledger", () => {
    writePackLedger(ledger("round", "m-1"));
    expect(readPackLedger("round")).toEqual(ledger("round", "m-1"));
  });
});

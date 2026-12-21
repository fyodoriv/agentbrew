import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { syncTranscriptRetention, TRANSCRIPT_RETENTION_DAYS } from "./transcript-retention-sync.js";

describe("syncTranscriptRetention (#2089)", () => {
  let dir: string;
  let settingsPath: string;
  const read = () => JSON.parse(readFileSync(settingsPath, "utf-8"));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "retention-"));
    settingsPath = join(dir, "settings.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("sets cleanupPeriodDays when absent and keeps the other settings", () => {
    writeFileSync(settingsPath, '{\n  "model": "opus"\n}\n');

    expect(syncTranscriptRetention({ settingsPath, dryRun: false })).toEqual({
      action: "installed",
      days: TRANSCRIPT_RETENTION_DAYS,
    });
    expect(read()).toEqual({ model: "opus", cleanupPeriodDays: TRANSCRIPT_RETENTION_DAYS });
    expect(syncTranscriptRetention({ settingsPath, dryRun: false })?.action).toBe("unchanged");
  });

  it("keeps transcripts from the 2026-11-09 baseline week readable on 2027-02-08", () => {
    const ageDays = (Date.parse("2027-02-08") - Date.parse("2026-11-09")) / 86_400_000;
    expect(TRANSCRIPT_RETENTION_DAYS).toBeGreaterThan(ageDays);
  });

  it.each([7, 30, 0, 1000])("never changes an existing value (%i)", (days) => {
    writeFileSync(settingsPath, JSON.stringify({ cleanupPeriodDays: days }));

    expect(syncTranscriptRetention({ settingsPath, dryRun: false })).toEqual({ action: "unchanged", days });
    expect(read().cleanupPeriodDays).toBe(days);
  });

  it("writes nothing on a dry run", () => {
    writeFileSync(settingsPath, "{}");

    expect(syncTranscriptRetention({ settingsPath, dryRun: true })?.action).toBe("installed");
    expect(readFileSync(settingsPath, "utf-8")).toBe("{}");
  });

  it("leaves an unreadable file alone", () => {
    writeFileSync(settingsPath, "{ broken");

    expect(syncTranscriptRetention({ settingsPath, dryRun: false })).toBeNull();
    expect(readFileSync(settingsPath, "utf-8")).toBe("{ broken");
  });
});

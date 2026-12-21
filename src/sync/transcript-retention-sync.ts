/**
 * Pins how long Claude Code keeps session transcripts
 * (`cleanupPeriodDays` in `~/.claude/settings.json`). Claude Code deletes
 * sessions older than 30 days at startup when the key is absent, so weekly
 * history read from transcripts is lost.
 *
 * Ownership rule: sync writes the key only when it is absent. Any existing
 * value is the user's own and is kept. `claudeTranscriptRetention: keep` in
 * state.yaml turns this off. One synchronous read and write; no module-scope
 * state.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import { existingText, jsonTextFor } from "../core/json-text-edit.js";
import { logSkipped } from "../core/logger.js";

/** The `cleanupPeriodDays` value agentbrew writes: one year of transcripts. */
export const TRANSCRIPT_RETENTION_DAYS = 365;

export type TranscriptRetention =
  | { action: "installed"; days: number }
  /** A value is already there (agentbrew's or the user's); it stays. */
  | { action: "unchanged"; days: unknown };

function readSettings(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (e) {
    // An unreadable settings file is never rewritten from scratch.
    logSkipped("sync/transcript-retention-sync/readSettings", e);
    return null;
  }
}

/**
 * Set `cleanupPeriodDays` in one Claude Code settings file when it has none.
 * Returns null when the file cannot be parsed.
 */
export function syncTranscriptRetention(options: {
  settingsPath: string;
  dryRun: boolean;
}): TranscriptRetention | null {
  const settings = readSettings(options.settingsPath);
  if (settings === null) return null;
  const current = settings.cleanupPeriodDays;
  if (current !== undefined) return { action: "unchanged", days: current };
  if (!options.dryRun) {
    settings.cleanupPeriodDays = TRANSCRIPT_RETENTION_DAYS;
    mkdirSync(dirname(options.settingsPath), { recursive: true });
    writeFileAtomicSync(options.settingsPath, jsonTextFor(existingText(options.settingsPath), settings), "utf-8");
  }
  return { action: "installed", days: TRANSCRIPT_RETENTION_DAYS };
}

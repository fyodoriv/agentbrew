import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseNumericText, repairTextConfidence, scanTextConfidence } from "./confidence-repair.js";

let dir: string;
let db: string;
let backups: string;

function sql(statement: string): string {
  return execFileSync("sqlite3", [db, statement], { encoding: "utf-8" }).trim();
}

function metadataOf(id: string): Record<string, unknown> {
  return JSON.parse(sql(`SELECT metadata FROM memories WHERE content_hash = '${id}';`));
}

/** A fixture database shaped like the upstream `memories` table, with synthetic rows. */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentbrew-confidence-repair-"));
  db = join(dir, "sqlite_vec.db");
  backups = join(dir, "backups");
  sql(
    [
      "CREATE TABLE memories (id INTEGER PRIMARY KEY, content_hash TEXT UNIQUE NOT NULL, content TEXT NOT NULL, metadata TEXT, deleted_at REAL DEFAULT NULL);",
      `INSERT INTO memories (content_hash, content, metadata) VALUES
        ('aaa111', 'synthetic one', '{"confidence":"0.8","keep":"yes"}'),
        ('bbb222', 'synthetic two', '{"confidence":" 1 "}'),
        ('ccc333', 'synthetic three', '{"confidence":"high"}'),
        ('ddd444', 'synthetic four', '{"confidence":0.9}'),
        ('eee555', 'synthetic five', '{"other":"x"}'),
        ('fff666', 'synthetic six', NULL),
        ('ggg777', 'synthetic seven', 'not json'),
        ('hhh888', 'synthetic eight', '{"confidence":"0.5"}');`,
      "UPDATE memories SET deleted_at = 1.0 WHERE content_hash = 'hhh888';",
    ].join(" "),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parseNumericText", () => {
  it("accepts plain numbers and rejects everything else", () => {
    expect(parseNumericText("0.8")).toBe(0.8);
    expect(parseNumericText(" 1 ")).toBe(1);
    expect(parseNumericText("-.5")).toBe(-0.5);
    expect(parseNumericText("1e-3")).toBe(0.001);
    for (const text of ["", "high", "80%", "0.8.1", "NaN", "Infinity", "0x10"]) {
      expect(parseNumericText(text)).toBeUndefined();
    }
  });
});

describe("scanTextConfidence", () => {
  it("lists active text values, split by whether they are numbers", () => {
    expect(scanTextConfidence(db)).toEqual({
      convertible: [
        { id: "aaa111", value: 0.8 },
        { id: "bbb222", value: 1 },
      ],
      other: ["ccc333"],
    });
  });

  it("does not change the database", () => {
    const before = sql("SELECT group_concat(metadata) FROM memories;");
    scanTextConfidence(db);
    expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
  });
});

describe("repairTextConfidence", () => {
  it("is a dry run by default: it reports ids and counts and changes nothing", () => {
    const before = sql("SELECT group_concat(metadata) FROM memories;");

    const result = repairTextConfidence(db, backups, { apply: false });

    expect(result).toMatchObject({
      ok: true,
      applied: false,
      total: 3,
      convertibleIds: ["aaa111", "bbb222"],
      otherIds: ["ccc333"],
      converted: 0,
    });
    expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
    expect(() => readdirSync(backups)).toThrow();
  });

  it("never reports record content", () => {
    const result = JSON.stringify(repairTextConfidence(db, backups, { apply: true }));
    expect(result).not.toContain("synthetic");
    expect(result).not.toContain("high");
  });

  it("with apply writes a verified backup first, then converts numeric text and leaves the rest", () => {
    const result = repairTextConfidence(db, backups, { apply: true, now: new Date("2026-12-21T10:00:00Z") });

    expect(result).toMatchObject({ ok: true, applied: true, converted: 2, otherIds: ["ccc333"] });
    expect(result.backup).toBe(join(backups, "agentbrew-memory_20261221_100000.db"));
    expect(readdirSync(backups)).toEqual(["agentbrew-memory_20261221_100000.db"]);
    expect(metadataOf("aaa111")).toEqual({ confidence: 0.8, keep: "yes" });
    expect(metadataOf("bbb222")).toEqual({ confidence: 1 });
    expect(metadataOf("ccc333")).toEqual({ confidence: "high" });
    expect(metadataOf("ddd444")).toEqual({ confidence: 0.9 });
    // A deleted record is not touched.
    expect(metadataOf("hhh888")).toEqual({ confidence: "0.5" });
    // The backup holds the values from before the change.
    const inBackup = execFileSync(
      "sqlite3",
      [
        result.backup as string,
        "SELECT json_extract(metadata, '$.confidence') FROM memories WHERE content_hash = 'aaa111';",
      ],
      { encoding: "utf-8" },
    ).trim();
    expect(inBackup).toBe("0.8");
    expect(sql("SELECT json_type(metadata, '$.confidence') FROM memories WHERE content_hash = 'aaa111';")).toBe("real");
  });

  it("is idempotent: a second apply finds nothing numeric to convert and writes no backup", () => {
    repairTextConfidence(db, backups, { apply: true, now: new Date("2026-12-21T10:00:00Z") });

    const second = repairTextConfidence(db, backups, { apply: true, now: new Date("2026-12-21T11:00:00Z") });

    expect(second).toMatchObject({ ok: true, applied: false, total: 1, convertibleIds: [], converted: 0 });
    expect(readdirSync(backups)).toHaveLength(1);
  });

  it("changes nothing when the backup cannot be written", () => {
    const before = sql("SELECT group_concat(metadata) FROM memories;");
    // A regular file where the backups folder should be makes the backup fail.
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "not a folder");

    const result = repairTextConfidence(db, blocked, { apply: true });

    expect(result.ok).toBe(false);
    expect(result.applied).toBe(false);
    expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
  });

  it("reports a missing database without throwing", () => {
    const result = repairTextConfidence(join(dir, "missing.db"), backups, { apply: true });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("memory database not found");
  });
});

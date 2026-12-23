import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { presentConfidenceRepair } from "../commands/cli-memory.js";
import { defaultSqliteBin } from "./backup.js";
import { parseNumericText, repairTextConfidence, scanTextConfidence } from "./confidence-repair.js";

const sqlite = defaultSqliteBin();
const hasSqlite = spawnSync(sqlite, ["--version"]).status === 0;

let dir: string;
let db: string;
let backups: string;

function sql(statement: string, file = db): string {
  return execFileSync(sqlite, ["-cmd", "PRAGMA trusted_schema=ON;", file, statement], { encoding: "utf-8" }).trim();
}

function metadataOf(id: string): Record<string, unknown> {
  return JSON.parse(sql(`SELECT metadata FROM memories WHERE content_hash = '${id}';`));
}

/**
 * A fixture shaped like the upstream `memories` table, with its FTS5
 * external-content index and the three triggers upstream creates (an UPDATE
 * fires `memories_fts_au`). The rows are synthetic.
 */
const FIXTURE_SQL = `
  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content_hash TEXT UNIQUE NOT NULL,
    content TEXT NOT NULL,
    metadata TEXT,
    deleted_at REAL DEFAULT NULL
  );
  CREATE VIRTUAL TABLE memory_content_fts USING fts5(
    content, content='memories', content_rowid='id', tokenize='trigram'
  );
  CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memory_content_fts(rowid, content) VALUES (new.id, new.content);
  END;
  CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN
    DELETE FROM memory_content_fts WHERE rowid = old.id;
    INSERT INTO memory_content_fts(rowid, content) VALUES (new.id, new.content);
  END;
  CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
    DELETE FROM memory_content_fts WHERE rowid = old.id;
  END;
  INSERT INTO memories (content_hash, content, metadata) VALUES
    ('aaa111', 'synthetic one', '{"confidence":"0.8","keep":"yes"}'),
    ('bbb222', 'synthetic two', '{"confidence":" 1 "}'),
    ('ccc333', 'synthetic three', '{"confidence":"high"}'),
    ('ddd444', 'synthetic four', '{"confidence":0.9}'),
    ('eee555', 'synthetic five', '{"other":"x"}'),
    ('fff666', 'synthetic six', NULL),
    ('ggg777', 'synthetic seven', 'not json'),
    ('hhh888', 'synthetic eight', '{"confidence":"0.5"}'),
    ('iii999', 'synthetic nine', '{"confidence":"80"}'),
    ('jjj000', 'synthetic ten', '{"confidence":"-3"}'),
    ('kkk111', 'synthetic eleven', '{"confidence":"medium"}'),
    ('lll222', 'synthetic twelve', '{"confidence":"low"}'),
    ('mmm333', 'synthetic thirteen', '{"confidence":"certain"}');
  UPDATE memories SET deleted_at = 1.0 WHERE content_hash = 'hhh888';
`;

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

/** A `sqlite3` that logs its arguments and runs the write script through `filter`. */
function wrappedSqlite(filter = "cat"): { sqliteBin: string; calls: () => string } {
  const sqliteBin = join(dir, "sqlite3-wrapper");
  const log = join(dir, "calls.log");
  writeFileSync(
    sqliteBin,
    `#!/bin/sh\necho "$*" >>"${log}"\ncase "$1" in -bail) ${filter} | ${sqlite} "$@" ;; *) exec ${sqlite} "$@" ;; esac\n`,
    { mode: 0o755 },
  );
  return { sqliteBin, calls: () => readFileSync(log, "utf-8") };
}

describe.skipIf(!hasSqlite)("with a fixture database", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agentbrew-confidence-repair-"));
    db = join(dir, "sqlite_vec.db");
    backups = join(dir, "backups");
    sql(FIXTURE_SQL);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("scanTextConfidence", () => {
    it("lists active text values, split by whether they are numbers from 0 to 1", () => {
      expect(scanTextConfidence(db)).toEqual({
        convertible: [
          { id: "aaa111", value: 0.8, text: "0.8" },
          { id: "bbb222", value: 1, text: " 1 " },
          { id: "ccc333", value: 0.9, text: "high" },
          { id: "kkk111", value: 0.6, text: "medium" },
          { id: "lll222", value: 0.3, text: "low" },
        ],
        // "80" and "-3" are outside 0 to 1, and "certain" is not a known label.
        other: ["iii999", "jjj000", "mmm333"],
        otherLabels: [
          { label: "80", count: 1 },
          { label: "-3", count: 1 },
          { label: "certain", count: 1 },
        ],
        deletedText: 1,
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
        total: 8,
        convertibleIds: ["aaa111", "bbb222", "ccc333", "kkk111", "lll222"],
        otherIds: ["iii999", "jjj000", "mmm333"],
        deletedText: 1,
        converted: 0,
      });
      expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
      expect(() => readdirSync(backups)).toThrow();
    });

    it("never reports record content", () => {
      const result = JSON.stringify(repairTextConfidence(db, backups, { apply: true }));
      expect(result).not.toContain("synthetic");
    });

    it.each([
      "two words",
      "some very private text",
      "a@b.example",
      "x".repeat(21),
      "two\nlines",
    ])("names no unknown value such as %j, in the text or the JSON output", (value) => {
      sql(`UPDATE memories SET metadata = json_object('confidence', '${value}') WHERE content_hash = 'mmm333';`);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});

      const result = repairTextConfidence(db, backups, { apply: false });
      presentConfidenceRepair(result, false);
      const text = log.mock.calls.flat().join("\n");
      log.mockRestore();

      expect(result.otherLabels).toContainEqual({ label: "text value (hidden)", count: 1 });
      for (const output of [text, JSON.stringify(result)]) {
        expect(output).not.toContain(JSON.stringify(value).slice(1, -1));
      }
      expect(text).toContain('"text value (hidden)" (1)');
    });

    it("counts only the rows that the write changed", () => {
      const change = join(dir, "change.sql");
      writeFileSync(
        change,
        "UPDATE memories SET metadata = json_set(metadata, '$.confidence', 'certain') WHERE content_hash = 'ccc333';",
      );
      const { sqliteBin } = wrappedSqlite(
        `{ ${sqlite} -cmd 'PRAGMA trusted_schema=ON;' "${db}" ".read ${change}"; cat; }`,
      );

      const result = repairTextConfidence(db, backups, { apply: true, sqliteBin });

      // "certain" is no longer convertible, so only the count of changes can tell.
      expect(result).toMatchObject({ ok: true, converted: 4 });
      expect(result.otherIds).toContain("ccc333");
    });

    it("with apply writes a verified backup first, then converts labels and numbers and leaves the rest", () => {
      const result = repairTextConfidence(db, backups, { apply: true, now: new Date("2026-12-21T10:00:00Z") });

      expect(result).toMatchObject({
        ok: true,
        applied: true,
        converted: 5,
        otherIds: ["iii999", "jjj000", "mmm333"],
      });
      expect(result.backup).toBe(join(backups, "agentbrew-memory_20261221_100000.db"));
      expect(readdirSync(backups)).toEqual(["agentbrew-memory_20261221_100000.db"]);
      expect(metadataOf("aaa111")).toEqual({ confidence: 0.8, keep: "yes" });
      expect(metadataOf("bbb222")).toEqual({ confidence: 1 });
      expect(metadataOf("ccc333")).toEqual({ confidence: 0.9 });
      expect(metadataOf("kkk111")).toEqual({ confidence: 0.6 });
      expect(metadataOf("lll222")).toEqual({ confidence: 0.3 });
      // An unknown label, and numbers outside 0 to 1, stay as they were.
      expect(metadataOf("mmm333")).toEqual({ confidence: "certain" });
      expect(metadataOf("iii999")).toEqual({ confidence: "80" });
      expect(metadataOf("jjj000")).toEqual({ confidence: "-3" });
      expect(metadataOf("ddd444")).toEqual({ confidence: 0.9 });
      // A deleted record is not touched.
      expect(metadataOf("hhh888")).toEqual({ confidence: "0.5" });
      // The backup holds the values from before the change.
      const inBackup = sql(
        "SELECT json_extract(metadata, '$.confidence') FROM memories WHERE content_hash = 'aaa111';",
        result.backup as string,
      );
      expect(inBackup).toBe("0.8");
      // The CLI prints text and a number alike, so check the type too.
      const typeInBackup = sql(
        "SELECT json_type(metadata, '$.confidence') FROM memories WHERE content_hash = 'aaa111';",
        result.backup as string,
      );
      expect(typeInBackup).toBe("text");
      expect(sql("SELECT json_type(metadata, '$.confidence') FROM memories WHERE content_hash = 'aaa111';")).toBe(
        "real",
      );
    });

    it("keeps the full-text index in step with the table when the update fires its triggers", () => {
      // A refused update would leave the fixture untouched, and its index would still match.
      expect(repairTextConfidence(db, backups, { apply: true })).toMatchObject({ ok: true, converted: 5 });
      expect(sql("SELECT json_type(metadata, '$.confidence') FROM memories WHERE content_hash = 'aaa111';")).toBe(
        "real",
      );

      expect(sql(`SELECT count(*) FROM memory_content_fts WHERE memory_content_fts MATCH '"synthetic one"';`)).toBe(
        "1",
      );
      expect(sql("SELECT count(*) FROM memory_content_fts WHERE memory_content_fts MATCH '\"synthetic two\"';")).toBe(
        "1",
      );
      // Raises when the index no longer matches the content table.
      expect(() => sql("INSERT INTO memory_content_fts(memory_content_fts) VALUES('integrity-check');")).not.toThrow();
    });

    // Only some macOS builds refuse the triggers without this, so check what is sent.
    it("trusts the schema for its own write", () => {
      const script = join(dir, "script.sql");
      const { sqliteBin } = wrappedSqlite(`tee "${script}"`);

      repairTextConfidence(db, backups, { apply: true, sqliteBin });

      expect(readFileSync(script, "utf-8").split("\n")[0]).toBe("PRAGMA trusted_schema = ON;");
    });

    it("writes the backup with the given sqlite3", () => {
      const { sqliteBin, calls } = wrappedSqlite();

      expect(repairTextConfidence(db, backups, { apply: true, sqliteBin }).ok).toBe(true);

      expect(calls()).toContain(".backup");
    });

    it("stops before the write when the setting does not read back as on", () => {
      const before = sql("SELECT group_concat(metadata) FROM memories;");
      const { sqliteBin } = wrappedSqlite("sed 's/trusted_schema = ON/trusted_schema = OFF/'");

      const result = repairTextConfidence(db, backups, { apply: true, sqliteBin });

      expect(result).toMatchObject({ ok: false, applied: false });
      expect(result.error).toContain("does not turn on PRAGMA trusted_schema; nothing changed");
      expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
    });

    it.each([
      [
        "an extra trigger",
        "CREATE TRIGGER extra AFTER UPDATE ON memories BEGIN DELETE FROM memories; END;",
        "unknown or changed: extra",
      ],
      ["a view", "CREATE VIEW extra AS SELECT 1;", "unknown or changed: extra"],
      [
        "a changed trigger",
        "DROP TRIGGER memories_fts_ad; CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN DELETE FROM memories; END;",
        "unknown or changed: memories_fts_ad",
      ],
      ["a missing trigger", "DROP TRIGGER memories_fts_au;", "missing: memories_fts_au"],
      [
        "an ordinary table in place of the search index",
        "DROP TABLE memory_content_fts; CREATE TABLE memory_content_fts (content TEXT);",
        "unknown or changed: memory_content_fts",
      ],
    ])("refuses a database with %s and writes nothing", (_case, change, named) => {
      sql(change);
      const before = sql("SELECT count(*), group_concat(metadata) FROM memories;");

      const result = repairTextConfidence(db, backups, { apply: true });

      expect(result).toMatchObject({ ok: false, applied: false });
      expect(result.error).toContain(named);
      expect(sql("SELECT count(*), group_concat(metadata) FROM memories;")).toBe(before);
      expect(() => readdirSync(backups)).toThrow();
    });

    it("rolls back when a trigger appears after the first check", () => {
      const before = sql("SELECT group_concat(metadata) FROM memories;");
      const extra = "CREATE TRIGGER extra AFTER UPDATE ON memories BEGIN DELETE FROM memories; END;";
      const { sqliteBin } = wrappedSqlite(`{ ${sqlite} "${db}" "${extra}"; cat; }`);

      const result = repairTextConfidence(db, backups, { apply: true, sqliteBin });

      expect(result).toMatchObject({ ok: false, applied: false });
      expect(result.error).toContain("changed after the first check; nothing changed");
      expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
    });

    it("keeps a value that another writer changes between the backup and the update", () => {
      const change =
        "UPDATE memories SET metadata = json_set(metadata, '$.confidence', '0.9') WHERE content_hash = 'aaa111';";
      const file = join(dir, "change.sql");
      writeFileSync(file, change);
      const { sqliteBin } = wrappedSqlite(
        `{ ${sqlite} -cmd 'PRAGMA trusted_schema=ON;' "${db}" ".read ${file}"; cat; }`,
      );

      const result = repairTextConfidence(db, backups, { apply: true, sqliteBin });

      expect(result).toMatchObject({ ok: true, applied: true, converted: 4 });
      expect(metadataOf("aaa111")).toEqual({ confidence: "0.9", keep: "yes" });
      expect(metadataOf("bbb222")).toEqual({ confidence: 1 });
    });

    it("writes nothing when the backup and the database differ in rows", () => {
      const sqliteBin = join(dir, "sqlite3-grows");
      const insert = "INSERT INTO memories (content_hash, content) VALUES ('new000', 'synthetic new');";
      // A row that another writer adds right after the backup.
      writeFileSync(
        sqliteBin,
        `#!/bin/sh\n${sqlite} "$@" || exit\ncase "$*" in *.backup*) ${sqlite} -cmd 'PRAGMA trusted_schema=ON;' "${db}" "${insert}" ;; esac\n`,
        { mode: 0o755 },
      );

      const result = repairTextConfidence(db, backups, { apply: true, sqliteBin });

      expect(result).toMatchObject({ ok: false, applied: false });
      expect(result.error).toContain("the backup has 13 rows and the database has 14, so nothing changed");
      expect(sql("SELECT json_type(metadata, '$.confidence') FROM memories WHERE content_hash = 'aaa111';")).toBe(
        "text",
      );
    });

    it("is idempotent: a second apply finds nothing to convert and writes no backup", () => {
      repairTextConfidence(db, backups, { apply: true, now: new Date("2026-12-21T10:00:00Z") });

      const second = repairTextConfidence(db, backups, { apply: true, now: new Date("2026-12-21T11:00:00Z") });

      expect(second).toMatchObject({ ok: true, applied: false, total: 3, convertibleIds: [], converted: 0 });
      // A record that held a number before is not touched.
      expect(metadataOf("ddd444")).toEqual({ confidence: 0.9 });
      expect(readdirSync(backups)).toHaveLength(1);
    });

    it("changes no record when one update is skipped", () => {
      const before = sql("SELECT group_concat(metadata) FROM memories;");
      // A write script without one update stands in for a write that did not apply.
      const { sqliteBin } = wrappedSqlite("sed '/^UPDATE.*bbb222/d'");

      const result = repairTextConfidence(db, backups, { apply: true, sqliteBin });

      expect(result).toMatchObject({ ok: false, applied: false, converted: 0 });
      expect(result.error).toContain("an update did not apply and was rolled back; nothing changed");
      expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
    });

    it("refuses a backup with a corrupt search index, also when PRAGMA integrity_check passes it", () => {
      // A plain write to a shadow table needs defensive mode off, which Linux has on.
      execFileSync(sqlite, [
        "-cmd",
        ".dbconfig defensive off",
        db,
        "DELETE FROM memory_content_fts_data WHERE id > 10;",
      ]);
      const before = sql("SELECT group_concat(metadata) FROM memories;");
      // A sqlite3 whose integrity_check does not look inside the FTS5 index, as in old versions.
      const sqliteBin = join(dir, "sqlite3-old");
      writeFileSync(
        sqliteBin,
        `#!/bin/sh\ncase "$*" in *"PRAGMA integrity_check"*) echo ok ;; *) exec ${sqlite} "$@" ;; esac\n`,
        { mode: 0o755 },
      );

      const result = repairTextConfidence(db, backups, { apply: true, sqliteBin });

      expect(result).toMatchObject({ ok: false, applied: false });
      expect(result.error).toContain("backup could not be verified");
      expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
    });

    it("says the database is busy, that nothing changed, and where the backup is", () => {
      const before = sql("SELECT group_concat(metadata) FROM memories;");
      // A write lock held by another connection, as a busy memory job would hold it.
      const holder = spawn(sqlite, [db], { stdio: ["pipe", "ignore", "ignore"] });
      try {
        holder.stdin.write("BEGIN IMMEDIATE;\n");
        // Give the child time to take the lock before the repair asks for it.
        execFileSync("sleep", ["1"]);

        const result = repairTextConfidence(db, backups, {
          apply: true,
          now: new Date("2026-12-21T10:00:00Z"),
          busyTimeoutMs: 200,
        });

        expect(result.ok).toBe(false);
        expect(result.applied).toBe(false);
        expect(result.error).toBe(
          `memory database is busy; nothing changed; backup kept at ${join(backups, "agentbrew-memory_20261221_100000.db")}; retry`,
        );
        expect(result.backup).toBe(join(backups, "agentbrew-memory_20261221_100000.db"));
      } finally {
        holder.kill();
      }
      expect(sql("SELECT group_concat(metadata) FROM memories;")).toBe(before);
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
});

describe("defaultSqliteBin", () => {
  it("uses Apple's sqlite3 on macOS, whatever comes first on PATH", () => {
    expect(defaultSqliteBin("darwin", () => true)).toBe("/usr/bin/sqlite3");
    expect(defaultSqliteBin("darwin", () => false)).toBe("sqlite3");
    expect(defaultSqliteBin("linux", () => true)).toBe("sqlite3");
  });
});

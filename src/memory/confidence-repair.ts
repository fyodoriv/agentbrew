import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { errorMessage } from "../core/errors.js";
import { defaultSqliteBin, type SqliteBackupOptions, verifySqliteBackup, writeMemoryBackup } from "./backup.js";

/**
 * Upstream `get_bootstrap_profile` formats each record's `confidence` metadata
 * with `:.2f`. One record whose value is text, such as "0.8", fails the whole
 * profile. This module finds those records and stores the value as a number.
 *
 * A plain number from 0 to 1 and the labels `high`, `medium` and `low` are
 * converted. Other text, such as "80" or "certain", is named and left as it is.
 *
 * It reads and writes the `metadata` JSON column of the `memories` table with
 * the `sqlite3` CLI, as the backup code does. It never selects or prints
 * record content: it reports ids (content hashes), counts and short plain
 * confidence values only.
 */

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const NUMERIC_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const BUSY_TIMEOUT_MS = 10_000;
const LABEL_VALUES: ReadonlyMap<string, number> = new Map([
  ["high", 0.9],
  ["medium", 0.6],
  ["low", 0.3],
]);
/** Only such a value is printed. Any other text could hold something private. */
const PRINTABLE_LABEL = /^[A-Za-z0-9 .%-]{1,20}$/;
const HIDDEN_LABEL = "other text";
const DATABASE_BUSY = /database is (?:locked|busy)|SQLITE_BUSY/i;
// SQLite may evaluate AND terms in any order, so guard json_type with CASE.
const IS_TEXT_CONFIDENCE =
  "CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.confidence') = 'text' ELSE 0 END";

export interface TextConfidenceScan {
  /** Records whose text value is a known label or a plain number from 0 to 1. */
  convertible: Array<{ id: string; value: number; text: string }>;
  /** Ids of records with any other text value. They are never changed. */
  other: string[];
  /** Their values with the number of records for each. Only a short plain word or number is named. */
  otherLabels: Array<{ label: string; count: number }>;
  /** Deleted records with a text value. The profile does not read them, and they are never changed. */
  deletedText: number;
}

export interface ConfidenceRepairOptions extends SqliteBackupOptions {
  apply: boolean;
  now?: Date;
  /** How long a write waits for another writer before it gives up. */
  busyTimeoutMs?: number;
}

export interface ConfidenceRepairResult {
  ok: boolean;
  /** True only when the backup was verified and the update committed. */
  applied: boolean;
  /** Number of records with a text confidence before any change. */
  total: number;
  convertibleIds: string[];
  otherIds: string[];
  otherLabels: TextConfidenceScan["otherLabels"];
  deletedText: number;
  backup?: string;
  converted: number;
  error?: string;
}

/** A finite number for text such as "0.8" or " 1 ", else undefined. */
export function parseNumericText(text: string): number | undefined {
  const trimmed = text.trim();
  if (!NUMERIC_TEXT.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/** The number to store for a text value, or undefined when it must stay. */
function numberForText(text: string): number | undefined {
  const value = LABEL_VALUES.get(text.trim().toLowerCase()) ?? parseNumericText(text);
  return value !== undefined && value >= 0 && value <= 1 ? value : undefined;
}

/** Find records whose `confidence` metadata is text. Read only. */
export function scanTextConfidence(dbPath: string, options: SqliteBackupOptions = {}): TextConfidenceScan {
  const sqliteBin = options.sqliteBin ?? defaultSqliteBin();
  const sql = `SELECT content_hash AS id, json_extract(metadata, '$.confidence') AS value, deleted_at IS NOT NULL AS deleted FROM memories WHERE ${IS_TEXT_CONFIDENCE} ORDER BY content_hash;`;
  const out = execFileSync(sqliteBin, ["-readonly", "-json", dbPath, sql], {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
  const rows = (out ? JSON.parse(out) : []) as Array<{ id: unknown; value: unknown; deleted: number }>;
  const scan: TextConfidenceScan = { convertible: [], other: [], otherLabels: [], deletedText: 0 };
  const labels = new Map<string, number>();
  for (const row of rows) {
    if (row.deleted) {
      scan.deletedText += 1;
      continue;
    }
    const id = String(row.id);
    const text = typeof row.value === "string" ? row.value : "";
    const value = numberForText(text);
    if (value !== undefined && SAFE_ID.test(id)) scan.convertible.push({ id, value, text });
    else {
      scan.other.push(id);
      const label = PRINTABLE_LABEL.test(text) ? text : HIDDEN_LABEL;
      labels.set(label, (labels.get(label) ?? 0) + 1);
    }
  }
  scan.otherLabels = [...labels].map(([label, count]) => ({ label, count }));
  return scan;
}

/**
 * What `mcp-memory-service` 12.9.0 creates (`storage/mixins/migrations.py`): the
 * search index and the three triggers that write to it. It creates no view.
 */
const SERVICE_SCHEMA: Readonly<Record<string, string>> = {
  memory_content_fts:
    "CREATE VIRTUAL TABLE memory_content_fts USING fts5( content, content='memories', content_rowid='id', tokenize='trigram' )",
  memories_fts_ai:
    "CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN INSERT INTO memory_content_fts(rowid, content) VALUES (new.id, new.content); END",
  memories_fts_au:
    "CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN DELETE FROM memory_content_fts WHERE rowid = old.id; INSERT INTO memory_content_fts(rowid, content) VALUES (new.id, new.content); END",
  memories_fts_ad:
    "CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN DELETE FROM memory_content_fts WHERE rowid = old.id; END",
};

/** Every trigger and view, and the table that the service's triggers write to. */
const CHECKED_OBJECTS = "(type IN ('trigger', 'view') OR name = 'memory_content_fts')";

interface SchemaObject {
  name: string;
  sql: string;
}

/**
 * The write trusts the schema, so it runs whatever the database's triggers say.
 * Refuse a database whose triggers, views or search index are not exactly the
 * service's. Returns them as stored, for the check inside the write.
 */
function assertServiceSchema(dbPath: string, options: SqliteBackupOptions): SchemaObject[] {
  const sql = `SELECT name, sql FROM sqlite_master WHERE ${CHECKED_OBJECTS} ORDER BY name;`;
  const out = execFileSync(options.sqliteBin ?? defaultSqliteBin(), ["-readonly", "-json", dbPath, sql], {
    encoding: "utf-8",
  }).trim();
  const rows = (out ? JSON.parse(out) : []) as SchemaObject[];
  const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
  const unknown = rows
    .filter((row) => !Object.hasOwn(SERVICE_SCHEMA, row.name) || oneLine(row.sql) !== SERVICE_SCHEMA[row.name])
    .map((row) => row.name);
  const missing = Object.keys(SERVICE_SCHEMA).filter((name) => !rows.some((row) => row.name === name));
  if (unknown.length === 0 && missing.length === 0) return rows;
  const found = [
    unknown.length > 0 ? `unknown or changed: ${unknown.join(", ")}` : "",
    missing.length > 0 ? `missing: ${missing.join(", ")}` : "",
  ].filter(Boolean);
  throw new Error(
    `the triggers, views and search index are not the ones the memory service creates (${found.join("; ")}). agentbrew writes only to a database it can recognize, so nothing changed`,
  );
}

/** Stops the script, and so rolls back, unless `condition` is true. The error names `marker`. */
function requireInScript(condition: string, marker: string): string {
  return `SELECT json_extract('{}', CASE WHEN ${condition} THEN '$' ELSE '${marker}' END);`;
}

/** An old SQLite ignores a PRAGMA it does not know, without an error. So read it back. */
const REQUIRE_TRUSTED_SCHEMA = requireInScript(
  "(SELECT trusted_schema FROM pragma_trusted_schema) = 1",
  "trusted_schema_is_off",
);

/** The first check ran on another connection. Repeat it under the write lock. */
function requireSameSchema(schema: SchemaObject[]): string {
  const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;
  const conditions = [
    `(SELECT count(*) FROM sqlite_master WHERE ${CHECKED_OBJECTS}) = ${schema.length}`,
    ...schema.map(
      (row) => `EXISTS (SELECT 1 FROM sqlite_master WHERE name = ${literal(row.name)} AND sql = ${literal(row.sql)})`,
    ),
  ];
  return requireInScript(conditions.join(" AND "), "schema_changed");
}

const CHANGED = "changed:";

function updateScript(
  records: TextConfidenceScan["convertible"],
  schema: SchemaObject[],
  busyTimeoutMs: number,
): string {
  // Only a row that still holds the text that was read: the memory job may have written a newer value.
  const updates = records.map(
    ({ id, value, text }) =>
      `UPDATE memories SET metadata = json_set(metadata, '$.confidence', ${value}) WHERE content_hash = '${id}' AND deleted_at IS NULL AND ${IS_TEXT_CONFIDENCE} AND json_extract(metadata, '$.confidence') = CAST(X'${Buffer.from(text).toString("hex")}' AS TEXT); SELECT '${CHANGED}' || changes();`,
  );
  // The UPDATE fires triggers that write the FTS5 index. Some macOS `sqlite3` builds
  // refuse that ("unsafe use of virtual table") unless the schema is trusted.
  const setup = ["PRAGMA trusted_schema = ON;", REQUIRE_TRUSTED_SCHEMA, `PRAGMA busy_timeout = ${busyTimeoutMs};`];
  return [...setup, "BEGIN IMMEDIATE;", requireSameSchema(schema), ...updates, "COMMIT;", ""].join("\n");
}

/** One transaction that returns how many rows it changed. A failure leaves the database as it was. */
function writeConversions(
  dbPath: string,
  records: TextConfidenceScan["convertible"],
  schema: SchemaObject[],
  backup: string,
  options: ConfidenceRepairOptions,
): number {
  try {
    const out = execFileSync(options.sqliteBin ?? defaultSqliteBin(), ["-bail", dbPath], {
      encoding: "utf-8",
      input: updateScript(records, schema, options.busyTimeoutMs ?? BUSY_TIMEOUT_MS),
    });
    return out
      .split("\n")
      .filter((line) => line.startsWith(CHANGED))
      .reduce((sum, line) => sum + Number(line.slice(CHANGED.length)), 0);
  } catch (error) {
    const [, ...stderr] = errorMessage(error).split("\n");
    let why = `the update failed and was rolled back (${errorMessage(error)})`;
    if (DATABASE_BUSY.test(errorMessage(error))) why = "memory database is busy";
    else if (stderr.join(" ").includes("trusted_schema")) why = "this sqlite3 does not turn on PRAGMA trusted_schema";
    else if (stderr.join(" ").includes("schema_changed"))
      why = "the triggers or the search index changed after the first check";
    throw new Error(`${why}; nothing changed; backup kept at ${backup}; retry`);
  }
}

/** All rows, deleted ones too. */
function rowCount(dbPath: string, options: SqliteBackupOptions): string {
  const args = ["-readonly", dbPath, "SELECT count(*) FROM memories;"];
  return execFileSync(options.sqliteBin ?? defaultSqliteBin(), args, { encoding: "utf-8" }).trim();
}

/**
 * Dry run by default. With `apply`, write and verify a new backup first, then
 * convert the labels and numeric text to numbers in one transaction. A failure leaves the
 * database as it was (`-bail` closes the connection and SQLite rolls back).
 * Never throws: a failure comes back as `{ ok: false, error }`.
 */
export function repairTextConfidence(
  dbPath: string,
  backupsDir: string,
  options: ConfidenceRepairOptions,
): ConfidenceRepairResult {
  const result: ConfidenceRepairResult = {
    ok: true,
    applied: false,
    total: 0,
    convertibleIds: [],
    otherIds: [],
    otherLabels: [],
    deletedText: 0,
    converted: 0,
  };
  try {
    if (!existsSync(dbPath)) throw new Error(`memory database not found: ${dbPath}`);
    const before = scanTextConfidence(dbPath, options);
    result.total = before.convertible.length + before.other.length;
    result.convertibleIds = before.convertible.map((record) => record.id);
    result.otherIds = before.other;
    result.otherLabels = before.otherLabels;
    result.deletedText = before.deletedText;
    if (!options.apply || before.convertible.length === 0) return result;

    const schema = assertServiceSchema(dbPath, options);
    const backup = writeMemoryBackup(dbPath, backupsDir, options.now, options);
    result.backup = backup;
    if (!verifySqliteBackup(backup, options).ok) {
      throw new Error(`backup could not be verified, so nothing changed: ${backup}`);
    }
    const [saved, rows] = [rowCount(backup, options), rowCount(dbPath, options)];
    if (saved !== rows) {
      throw new Error(
        `the backup has ${saved} rows and the database has ${rows}, so nothing changed; retry: ${backup}`,
      );
    }
    result.converted = writeConversions(dbPath, before.convertible, schema, backup, options);
    const after = scanTextConfidence(dbPath, options);
    result.applied = true;
    const read = new Map(before.convertible.map((record) => [record.id, record.text]));
    const left = after.convertible.filter((record) => read.has(record.id));
    result.otherIds = after.other;
    result.otherLabels = after.otherLabels;
    // A record with a newer text stays for the next run. One that still holds the
    // text that was read means the update did not apply.
    if (left.some((record) => read.get(record.id) === record.text)) {
      throw new Error(
        `expected to convert ${before.convertible.length} records and ${result.converted} changed. Some changes are already committed. To undo them: stop the memory job, copy ${backup} over ${dbPath} and delete ${dbPath}-wal and ${dbPath}-shm if they exist, then start the job with \`agentbrew memory fix\`. To see what is left, run the dry run again`,
      );
    }
    return result;
  } catch (error) {
    return { ...result, ok: false, error: errorMessage(error) };
  }
}

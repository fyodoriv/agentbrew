import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  backupAgeSec,
  backupIsFresh,
  newestBackupInDir,
  pruneMemoryBackups,
  restoreUpgradeSnapshot,
  rotateMemoryBackup,
  verifySqliteBackup,
  verifyUpgradeSnapshot,
  writeMemoryBackup,
} from "./backup.js";
import { MEMORY_BACKUP_MAX_AGE_SEC } from "./constants.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, linkSync: vi.fn(fs.linkSync), renameSync: vi.fn(fs.renameSync) };
});

describe("memory backup helpers", () => {
  it("reports backup age from mtime", () => {
    const now = 1_700_000_000;
    expect(backupAgeSec("/missing", now)).toBeUndefined();
    expect(backupIsFresh("/missing", 3600, now)).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "memory-age-"));
    try {
      const backup = copyWithRows(dir, 1, 1);
      expect(verifySqliteBackup(backup).ok).toBe(true);
      const limit = MEMORY_BACKUP_MAX_AGE_SEC;
      const deadline = now + 1 + limit;
      expect(backupIsFresh(backup, limit, deadline)).toBe(true);
      expect(backupAgeSec(backup, deadline + 1)).toBe(limit + 1);
      expect(backupIsFresh(backup, limit, deadline + 1)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined when backup directory is missing", () => {
    expect(newestBackupInDir("/path/that/does/not/exist/agentbrew-memory-backups")).toBeUndefined();
  });
});

describe("verifySqliteBackup row count (#2494)", () => {
  it("fails an empty copy of a database that has rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-verify-"));
    const copy = join(dir, "empty.sqlite");
    execFileSync("sqlite3", [copy, "CREATE TABLE memories (deleted_at TEXT);"]);

    expect(verifySqliteBackup(copy, { minActiveCount: 1 }).ok).toBe(false);
    expect(verifySqliteBackup(copy, { minActiveCount: 0 }).ok).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

it("checks a record as well as counts and refuses rollback while a reader holds SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-upgrade-"));
  const db = join(dir, "store.sqlite");
  const snapshot = join(dir, "snapshot.sqlite");
  const makeStore = "CREATE TABLE memories (content TEXT, deleted_at TEXT);";
  const read = () => execFileSync("sqlite3", [db, "SELECT content FROM memories;"], { encoding: "utf8" }).trim();
  try {
    execFileSync("sqlite3", [db, `${makeStore} INSERT INTO memories VALUES ('new synthetic record', NULL);`]);
    execFileSync("sqlite3", [snapshot, `${makeStore} INSERT INTO memories VALUES ('old synthetic record', NULL);`]);
    expect(verifyUpgradeSnapshot(db, snapshot)).toBe(false);
    expect(verifyUpgradeSnapshot(snapshot, snapshot)).toBe(true);

    const reader = spawn("sqlite3", ["-batch", db]);
    try {
      const reading = once(reader.stdout, "data");
      reader.stdin.write("BEGIN; SELECT count(*) FROM memories;\n");
      await reading;
      expect(() => restoreUpgradeSnapshot(db, snapshot)).toThrow();
    } finally {
      const stopped = once(reader, "exit");
      reader.stdin.end("ROLLBACK;\n");
      await stopped;
    }
    expect(read()).toBe("new synthetic record");
    restoreUpgradeSnapshot(db, snapshot);
    expect(read()).toBe("old synthetic record");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A synthetic copy with `rows` active rows, dated `day` (a higher day is newer). */
function copyWithRows(dir: string, day: number, rows: number): string {
  const file = join(dir, `agentbrew-memory_202610${String(day).padStart(2, "0")}_031500.db`);
  const values = Array.from({ length: rows }, () => "(NULL)").join(",");
  const insert = rows > 0 ? `INSERT INTO memories VALUES ${values};` : "";
  execFileSync("sqlite3", [file, `CREATE TABLE memories (deleted_at TEXT); ${insert}`]);
  utimesSync(file, 1_700_000_000 + day, 1_700_000_000 + day);
  return file;
}

describe("pruneMemoryBackups", () => {
  it("#3132 rotates only generated copies beside a live database", () => {
    const dir = mkdtempSync(join(tmpdir(), "rotation-"));
    try {
      const source = join(dir, "sqlite_vec.db");
      renameSync(copyWithRows(dir, 1, 1), source);
      expect(newestBackupInDir(dir)).toBeUndefined();
      renameSync(copyWithRows(dir, 2, 1), join(dir, "agentbrew-memory_notes.db"));
      const old = copyWithRows(dir, 3, 1);
      expect(rotateMemoryBackup(source, dir, 1).ok).toBe(true);
      expect(readdirSync(dir)).toEqual(expect.arrayContaining(["sqlite_vec.db", "agentbrew-memory_notes.db"]));
      expect(readdirSync(dir)).not.toContain(basename(old));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#3132 excludes the live file even when it has a backup name", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-copy-"));
    try {
      const source = copyWithRows(dir, 1, 1);
      expect(rotateMemoryBackup(source, dir, 1).ok).toBe(true);
      expect(verifySqliteBackup(source).activeCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#3144 never names the live database as the newest backup", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-newest-"));
    try {
      const backup = copyWithRows(dir, 1, 1);
      const source = join(dir, "live.db");
      linkSync(copyWithRows(dir, 2, 1), source);

      expect(newestBackupInDir(dir, source)).toBe(backup);
      expect(newestBackupInDir(dir, join(dir, "missing.db"))).not.toBe(backup);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the newest backups and leaves other files alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-backup-prune-"));
    try {
      for (let day = 1; day <= 5; day++) copyWithRows(dir, day, 1);
      writeFileSync(join(dir, "notes.txt"), "keep me");

      const removed = pruneMemoryBackups(dir, 2);

      expect(removed).toHaveLength(3);
      expect(readdirSync(dir).sort()).toEqual([
        "agentbrew-memory_20261004_031500.db",
        "agentbrew-memory_20261005_031500.db",
        "notes.txt",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the good copy through 14 nights of empty copies", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-backup-empty-nights-"));
    try {
      const good = copyWithRows(dir, 1, 3);
      for (let night = 2; night <= 15; night++) copyWithRows(dir, night, 0);

      pruneMemoryBackups(dir, 14);

      expect(readdirSync(dir)).toContain(basename(good));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not count a copy that cannot be read as one of the kept copies", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-backup-unreadable-"));
    try {
      const good = copyWithRows(dir, 1, 1);
      const broken = join(dir, "agentbrew-memory_20261002_031500.db");
      writeFileSync(broken, "x");
      utimesSync(broken, 1_700_000_002, 1_700_000_002);
      copyWithRows(dir, 3, 1);

      expect(pruneMemoryBackups(dir, 2)).toEqual([]);
      expect(readdirSync(dir)).toContain(basename(good));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty list when the directory is missing", () => {
    expect(pruneMemoryBackups("/path/that/does/not/exist/agentbrew-memory-backups", 2)).toEqual([]);
  });

  it("removes the SQLite -shm and -wal sidecars of pruned backups", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-backup-sidecars-"));
    try {
      const old = copyWithRows(dir, 1, 1);
      const newest = copyWithRows(dir, 2, 1);
      for (const path of [`${old}-shm`, `${old}-wal`]) writeFileSync(path, "");

      pruneMemoryBackups(dir, 1);

      expect(readdirSync(dir)).toEqual([basename(newest)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("writeMemoryBackup", () => {
  it("#3132 publishes complete copies without hard links and cleans up a failed reservation", () => {
    const dir = mkdtempSync(join(tmpdir(), "no-links-"));
    try {
      const source = copyWithRows(dir, 1, 1);
      const now = new Date("2026-10-08T03:15:00Z");
      vi.mocked(linkSync).mockImplementation(() => {
        throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
      });
      const first = writeMemoryBackup(source, dir, now);
      execFileSync("sqlite3", [source, "INSERT INTO memories VALUES (NULL)"]);
      const second = writeMemoryBackup(source, dir, now);
      vi.mocked(renameSync).mockImplementationOnce(() => {
        throw new Error("rename failed");
      });
      expect(() => writeMemoryBackup(source, dir, now)).toThrow("rename failed");
      expect(readdirSync(dir).sort()).toEqual([source, first, second].map((path) => basename(path)).sort());
      const replacement = join(dir, "agentbrew-memory_20261008_031500_2.db");
      vi.mocked(renameSync).mockImplementationOnce(() => {
        rmSync(replacement);
        writeFileSync(replacement, "");
        throw new Error("reservation replaced");
      });
      expect(() => writeMemoryBackup(source, dir, now)).toThrow("reservation replaced");
      expect(readdirSync(dir)).toContain(basename(replacement));
      utimesSync(first, 1_700_000_000, 1_700_000_000);
      expect(newestBackupInDir(dir)).toBe(second);
      expect(verifySqliteBackup(first).activeCount).toBe(1);
      expect(verifySqliteBackup(second).activeCount).toBe(2);
    } finally {
      vi.mocked(linkSync).mockReset();
      vi.mocked(renameSync).mockReset();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#3132 keeps both versions from the same second", () => {
    const dir = mkdtempSync(join(tmpdir(), "collision-"));
    try {
      const source = copyWithRows(dir, 1, 1);
      const now = new Date("2026-10-08T03:15:00Z");
      const first = writeMemoryBackup(source, dir, now);
      execFileSync("sqlite3", [source, "INSERT INTO memories VALUES (NULL)"]);
      const second = writeMemoryBackup(source, dir, now);
      expect(second).not.toBe(first);
      expect(verifySqliteBackup(first).activeCount).toBe(1);
      expect(verifySqliteBackup(second).activeCount).toBe(2);
      utimesSync(first, 1_700_000_000, 1_700_000_000);
      expect(pruneMemoryBackups(dir, 0, { sourceDb: source }).sort()).toEqual([first, second].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes a timestamped, verifiable copy of the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-backup-write-"));
    try {
      const source = join(dir, "source.db");
      execFileSync("sqlite3", [
        source,
        "CREATE TABLE memories (id INTEGER, deleted_at TEXT); INSERT INTO memories VALUES (1, NULL);",
      ]);
      const backupsDir = join(dir, "backups");
      mkdirSync(backupsDir);

      const dest = writeMemoryBackup(source, backupsDir, new Date("2026-10-08T03:15:00Z"));

      expect(dest).toBe(join(backupsDir, "agentbrew-memory_20261008_031500.db"));
      expect(newestBackupInDir(backupsDir)).toBe(dest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rotateMemoryBackup", () => {
  it("removes a copy that fails the check", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-backup-failed-"));
    try {
      const source = join(dir, "source.db");
      execFileSync("sqlite3", [source, "CREATE TABLE other (id INTEGER);"]);
      const backupsDir = join(dir, "backups");

      const result = rotateMemoryBackup(source, backupsDir);

      expect(result.ok).toBe(false);
      expect(readdirSync(backupsDir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a failure instead of throwing when the source database is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentbrew-backup-rotate-"));
    try {
      const result = rotateMemoryBackup(join(dir, "missing.db"), join(dir, "backups"));
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

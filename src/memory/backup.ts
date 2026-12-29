import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { errorMessage } from "../core/errors.js";
import { MEMORY_BACKUP_KEEP } from "./constants.js";

export interface SqliteBackupOptions {
  sqliteBin?: string;
  exclusive?: boolean;
}

/**
 * The `sqlite3` to run. On macOS use Apple's build: another one can come first on
 * `PATH` (Android SDK platform-tools ships one) and cannot write the memory database.
 */
export function defaultSqliteBin(platform = process.platform, exists = existsSync): string {
  return platform === "darwin" && exists("/usr/bin/sqlite3") ? "/usr/bin/sqlite3" : "sqlite3";
}

export function sqliteActiveCount(dbPath: string, options?: SqliteBackupOptions): number | undefined {
  const sqliteBin = options?.sqliteBin ?? defaultSqliteBin();
  try {
    const out = execFileSync(sqliteBin, [dbPath, "SELECT COUNT(*) FROM memories WHERE deleted_at IS NULL;"], {
      encoding: "utf-8",
    }).trim();
    const count = Number(out);
    return Number.isFinite(count) ? count : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Older `sqlite3` versions skip the FTS5 index in `PRAGMA integrity_check`, so ask
 * the index itself. A rank of 0 looks at the index alone, not at the content table:
 * the memory service's triggers can leave old words in it. Throws when corrupt.
 */
function checkSearchIndex(sqliteBin: string, dbPath: string): void {
  const run = (sql: string): string => execFileSync(sqliteBin, ["-bail", dbPath, sql], { encoding: "utf-8" }).trim();
  if (run("SELECT count(*) FROM sqlite_master WHERE name = 'memory_content_fts' AND sql LIKE '%fts5%';") !== "1")
    return;
  run("INSERT INTO memory_content_fts(memory_content_fts, rank) VALUES('integrity-check', 0);");
}

export function verifySqliteBackup(
  backupPath: string,
  options?: SqliteBackupOptions & { minActiveCount?: number },
): {
  ok: boolean;
  activeCount?: number;
} {
  if (!existsSync(backupPath)) return { ok: false };
  const sqliteBin = options?.sqliteBin ?? defaultSqliteBin();
  try {
    const integrity = execFileSync(sqliteBin, [backupPath, "PRAGMA integrity_check;"], {
      encoding: "utf-8",
    })
      .split("\n")[0]
      ?.trim();
    if (integrity !== "ok") return { ok: false };
    checkSearchIndex(sqliteBin, backupPath);
    const activeCount = sqliteActiveCount(backupPath, options);
    if (activeCount === undefined || activeCount < (options?.minActiveCount ?? 0)) return { ok: false };
    return { ok: true, activeCount };
  } catch {
    return { ok: false };
  }
}

/** Compare counts and one row in SQLite. Only the comparison result leaves SQLite. */
export function verifyUpgradeSnapshot(source: string, snapshot: string): boolean {
  const path = source.replaceAll("'", "''");
  const sql = `ATTACH DATABASE '${path}' AS original;
    SELECT (SELECT count(*) FROM main.memories) = (SELECT count(*) FROM original.memories)
      AND (SELECT count(*) FROM main.memories WHERE deleted_at IS NULL) =
          (SELECT count(*) FROM original.memories WHERE deleted_at IS NULL)
      AND NOT EXISTS (SELECT * FROM (SELECT * FROM original.memories LIMIT 1) EXCEPT SELECT * FROM main.memories);`;
  return (
    verifySqliteBackup(snapshot).ok &&
    execFileSync(defaultSqliteBin(), ["-readonly", "-bail", snapshot, sql], {
      encoding: "utf8",
      timeout: 5_000,
    }).trim() === "1"
  );
}

/** Keep SQLite's exclusive lock on the destination through its restore operation. */
export function restoreUpgradeSnapshot(db: string, snapshot: string, archive?: string): void {
  if (
    !lstatSync(db, { throwIfNoEntry: false })?.isFile() ||
    !lstatSync(snapshot, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error("the rollback requires regular database and snapshot files");
  }
  if (!verifySqliteBackup(snapshot).ok) throw new Error("the saved database copy could not be verified");
  if (archive) {
    archiveAndRestoreUpgradeSnapshot(db, snapshot, archive);
    return;
  }
  execFileSync(defaultSqliteBin(), ["-bail", db], {
    input: `.timeout 1000
PRAGMA locking_mode=EXCLUSIVE;
BEGIN EXCLUSIVE;
SELECT count(*) FROM sqlite_master;
COMMIT;
.restore ${JSON.stringify(snapshot)}
`,
    timeout: 5_000,
    stdio: ["pipe", "ignore", "pipe"],
  });
}

/** Put the stopped store and its sidecars aside before installing the verified copy. */
function archiveAndRestoreUpgradeSnapshot(db: string, snapshot: string, archive: string): void {
  const work = mkdtempSync(join(dirname(db), ".memory-rollback-"));
  const staged = join(work, "restore.sqlite");
  // Publish all archive links before taking any of the old names away.
  // A rename replaces the live path, not the inode SQLite still has locked.
  const move = `
set -eu
for suffix in -wal -shm ""; do
  source="$AGENTBREW_ROLLBACK_DB$suffix"
  target="$AGENTBREW_ROLLBACK_ARCHIVE$suffix"
  if [ -L "$source" ] || [ -e "$target" ] || [ -L "$target" ]; then exit 1; fi
  if [ -e "$source" ]; then
    [ -f "$source" ]
    /bin/ln "$source" "$target"
  fi
done
/bin/rm -f "$AGENTBREW_ROLLBACK_DB-wal" "$AGENTBREW_ROLLBACK_DB-shm"
/bin/mv -f "$AGENTBREW_ROLLBACK_STAGED" "$AGENTBREW_ROLLBACK_DB"
`;
  try {
    sqliteBackup(snapshot, staged, { exclusive: true });
    writeFileSync(join(work, "move.sh"), move, { flag: "wx", mode: 0o600 });
    // SQLite's dot-command parser does not preserve arbitrary shell quoting.
    execFileSync(defaultSqliteBin(), ["-bail", db], {
      cwd: work,
      input: `.timeout 1000
PRAGMA locking_mode=EXCLUSIVE;
BEGIN EXCLUSIVE;
SELECT count(*) FROM sqlite_master;
.shell /bin/sh move.sh
ROLLBACK;
`,
      env: {
        ...process.env,
        AGENTBREW_ROLLBACK_DB: db,
        AGENTBREW_ROLLBACK_ARCHIVE: archive,
        AGENTBREW_ROLLBACK_STAGED: staged,
      },
      timeout: 5_000,
      stdio: ["pipe", "ignore", "pipe"],
    });
    if (existsSync(staged)) throw new Error("the database files could not be moved aside");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Safe online backup using sqlite3 `.backup` — mirrors dotfiles-memory.sh. */
export function sqliteBackup(sourceDb: string, destDb: string, options?: SqliteBackupOptions): void {
  stageBackup(sourceDb, dirname(destDb), options, (snapshot) => renameSync(snapshot, destDb));
}

function stageBackup<T>(
  sourceDb: string,
  directory: string,
  options: SqliteBackupOptions | undefined,
  publish: (snapshot: string) => T,
): T {
  if (!existsSync(sourceDb)) {
    throw new Error(`source database not found: ${sourceDb}`);
  }
  const sqliteBin = options?.sqliteBin ?? defaultSqliteBin();
  mkdirSync(directory, { recursive: true });
  const work = mkdtempSync(join(directory, ".memory-backup-"));
  const tempBackup = join(work, "snapshot");
  try {
    const backup = `.backup ${JSON.stringify(tempBackup)}`;
    if (options?.exclusive) {
      execFileSync(sqliteBin, ["-bail", sourceDb], {
        input: `.timeout 1000\nPRAGMA locking_mode=EXCLUSIVE;\nBEGIN EXCLUSIVE;\nSELECT count(*) FROM sqlite_master;\nCOMMIT;\n${backup}\n`,
        timeout: 30_000,
        stdio: ["pipe", "ignore", "pipe"],
      });
    } else {
      execFileSync(sqliteBin, [sourceDb, backup], { encoding: "utf-8" });
    }
    chmodSync(tempBackup, 0o600);
    return publish(tempBackup);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function backupAgeSec(path: string, nowSec = Math.floor(Date.now() / 1000)): number | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const mtime = Math.floor(statSync(path).mtimeMs / 1000);
    return nowSec - mtime;
  } catch {
    return undefined;
  }
}

export function backupIsFresh(path: string, maxAgeSec: number, nowSec?: number): boolean {
  const age = backupAgeSec(path, nowSec);
  return age !== undefined && age <= maxAgeSec;
}

const MEMORY_BACKUP_NAME = /^agentbrew-memory_\d{8}_\d{6}(?:_[1-9]\d*)?\.db$/u;

/** Empty reservations, symlinks and the live database are never snapshots. */
function backupEntry(directory: string, name: string, live?: Stats) {
  if (!MEMORY_BACKUP_NAME.test(name)) return undefined;
  const full = join(directory, name);
  const file = lstatSync(full, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size === 0) return undefined;
  return live && file.dev === live.dev && file.ino === live.ino ? undefined : { full, file };
}

export function newestBackupInDir(backupsDir: string, sourceDb?: string): string | undefined {
  if (!existsSync(backupsDir)) return undefined;
  const live = sourceDb ? statSync(sourceDb, { throwIfNoEntry: false }) : undefined;
  let newest: string | undefined;
  let newestMtime = -1;
  for (const entry of readdirSync(backupsDir)) {
    try {
      const backup = backupEntry(backupsDir, entry, live);
      if (backup && backup.file.mtimeMs >= newestMtime) {
        newestMtime = backup.file.mtimeMs;
        newest = backup.full;
      }
    } catch {
      // skip unreadable entries
    }
  }
  return newest;
}

/** Return false only when another writer already owns this name. */
function publishSnapshot(snapshot: string, dest: string): boolean {
  try {
    linkSync(snapshot, dest);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (!code || !["ENOTSUP", "EPERM", "EOPNOTSUPP", "ENOSYS"].includes(code)) throw error;
  }

  // On disks without links, reserve the name before moving the completed snapshot.
  let fd: number;
  try {
    fd = openSync(dest, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    const reserved = fstatSync(fd);
    try {
      renameSync(snapshot, dest);
    } catch (error) {
      const entry = lstatSync(dest, { throwIfNoEntry: false });
      if (entry?.size === 0 && entry.dev === reserved.dev && entry.ino === reserved.ino) rmSync(dest);
      throw error;
    }
    return true;
  } finally {
    closeSync(fd);
  }
}

/** Write a timestamped backup of `sourceDb` into `backupsDir` and return its path. */
export function writeMemoryBackup(
  sourceDb: string,
  backupsDir: string,
  now: Date = new Date(),
  options?: SqliteBackupOptions,
): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "_");
  return stageBackup(sourceDb, backupsDir, options, (snapshot) => {
    for (let index = 0; ; index++) {
      const suffix = index === 0 ? "" : `_${index}`;
      const dest = join(backupsDir, `agentbrew-memory_${stamp}${suffix}.db`);
      if (publishSnapshot(snapshot, dest)) return dest;
    }
  });
}

/**
 * Delete the `.db` backups (and their sidecars) past the newest `keep` readable ones
 * in `backupsDir`; return the removed paths. A copy with more active rows than the
 * newest one stays: after a night that lost rows, it can be the only full copy.
 * A copy that cannot be read neither counts nor goes.
 */
export function pruneMemoryBackups(
  backupsDir: string,
  keep: number,
  options?: SqliteBackupOptions & { sourceDb?: string },
): string[] {
  if (!existsSync(backupsDir)) return [];
  const source = options?.sourceDb ? statSync(options.sourceDb) : undefined;
  const readable = readdirSync(backupsDir)
    .flatMap((entry) => {
      const backup = backupEntry(backupsDir, entry, source);
      return backup ? [{ full: backup.full, mtime: backup.file.mtimeMs }] : [];
    })
    .sort((a, b) => b.mtime - a.mtime)
    .flatMap(({ full }) => {
      const rows = sqliteActiveCount(full, options);
      return rows === undefined ? [] : [{ full, rows }];
    });
  const newestRows = readable[0]?.rows ?? 0;
  const removed = readable
    .slice(keep)
    .filter((backup) => backup.rows <= newestRows)
    .map((backup) => backup.full);
  for (const path of removed) removeBackup(path);
  return removed;
}

/** Opening a backup to verify it can leave SQLite -shm/-wal sidecars next to it. */
function removeBackup(path: string): void {
  for (const file of [path, `${path}-shm`, `${path}-wal`]) rmSync(file, { force: true });
}

/**
 * Write, verify, and rotate the daily memory backup. A copy that fails the check is
 * removed. Never throws: a failure comes back as `{ ok: false, error }` so
 * `memory maintain` can report it.
 */
export function rotateMemoryBackup(
  sourceDb: string,
  backupsDir: string,
  keep: number = MEMORY_BACKUP_KEEP,
): { ok: boolean; path: string | null; error?: string } {
  try {
    const path = writeMemoryBackup(sourceDb, backupsDir);
    if (!verifySqliteBackup(path).ok) {
      removeBackup(path);
      return { ok: false, path: null, error: `backup failed verification and was removed: ${path}` };
    }
    pruneMemoryBackups(backupsDir, keep, { sourceDb });
    return { ok: true, path };
  } catch (error) {
    return { ok: false, path: null, error: errorMessage(error) };
  }
}

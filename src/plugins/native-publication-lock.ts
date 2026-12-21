import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

interface FileState {
  digest: string;
  mode: number;
}

export interface NativeWriteIntent {
  path: string;
  before: FileState | null;
  after: FileState;
}

type BeginNativeMutation = (intent?: readonly NativeWriteIntent[]) => () => void;

const NATIVE_PUBLICATION_LOCK_NAME = ".agentbrew-native-publication.lock";
const MAX_OWNER_RECORD_BYTES = 256 * 1024;

export type NativePublicationStatus = "owner-record-present" | "unavailable";

function isPrivateOwnerRecord(record: Stats, owner: number): boolean {
  return record.isFile() && record.uid === owner && record.nlink === 1 && (record.mode & 0o7777) === 0o600;
}

/** Inspect file metadata without opening the owner record or deciding whether its writer is active. */
export function inspectNativePublicationStatus(): NativePublicationStatus | undefined {
  try {
    const home = realpathSync.native(homedir());
    const record = lstatSync(join(home, NATIVE_PUBLICATION_LOCK_NAME), { throwIfNoEntry: false });
    if (!record) return undefined;

    const directory = lstatSync(home);
    if (
      !directory.isDirectory() ||
      directory.uid !== process.getuid?.() ||
      !isPrivateOwnerRecord(record, directory.uid)
    ) {
      return "unavailable";
    }
    return "owner-record-present";
  } catch {
    return "unavailable";
  }
}

function readOwnerPid(path: string, owner: number): number | undefined {
  try {
    const metadata = lstatSync(path);
    if (!isPrivateOwnerRecord(metadata, owner)) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const record = fstatSync(fd);
      if (
        !isPrivateOwnerRecord(record, owner) ||
        record.dev !== metadata.dev ||
        record.ino !== metadata.ino ||
        record.size === 0 ||
        record.size > MAX_OWNER_RECORD_BYTES
      ) {
        return undefined;
      }
      const bytes = Buffer.alloc(record.size + 1);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      if (count !== record.size) return undefined;
      const pid: unknown = JSON.parse(bytes.toString("utf8", 0, count))?.pid;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff) return pid;
    } finally {
      closeSync(fd);
    }
  } catch {
    // A new writer may still be recording ownership. Keep the fence in place.
  }
  return undefined;
}

function describeBusyOwner(path: string, owner: number): string {
  const pid = readOwnerPid(path, owner);
  if (pid === undefined) return "Owner PID unavailable. Verify with `agentbrew status --verbose`.";

  let observed = `Recorded owner PID ${pid}`;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") observed += " is no longer running";
  }
  return `${observed}. Verify with \`ps -p ${pid} -o pid=,etime=,comm=\`.`;
}

function acquire(path: string, owner: number): number {
  try {
    return openSync(path, "wx+", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`Claude native publication is busy. ${describeBusyOwner(path, owner)}`);
  }
}

/** The invoking process owns the lock through one synchronous publication. */
export function withNativePublicationLock<T>(publish: (beginMutation: BeginNativeMutation) => T): T {
  const home = realpathSync.native(homedir());
  const directory = lstatSync(home);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.()) {
    throw new Error("Claude native publication cannot verify the home directory owner.");
  }

  const path = join(home, NATIVE_PUBLICATION_LOCK_NAME);
  const fd = acquire(path, directory.uid);
  try {
    const identity = fstatSync(fd);
    const owner = { pid: process.pid, token: randomUUID() };
    let record = Buffer.from(JSON.stringify(owner));
    writeFileSync(fd, record);
    fsyncSync(fd);
    const assertOwner = () => {
      const bytes = Buffer.alloc(record.length + 1);
      const count = readSync(fd, bytes, 0, bytes.length, 0);
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (
        !current ||
        !isPrivateOwnerRecord(current, directory.uid) ||
        current.dev !== identity.dev ||
        current.ino !== identity.ino ||
        current.size !== record.length ||
        count !== record.length ||
        !bytes.subarray(0, count).equals(record)
      ) {
        throw new Error("Claude native publication ownership changed. The current record was preserved.");
      }
    };

    let mutationStarted = false;
    let finished = false;
    assertOwner();
    try {
      const result = publish((intent) => {
        assertOwner();
        if (intent) {
          if (mutationStarted || intent.length === 0 || intent.length > 1024) {
            throw new Error("Claude native publication intent is outside its admitted bounds.");
          }
          const planned = Buffer.from(JSON.stringify({ ...owner, intent }));
          if (planned.length > MAX_OWNER_RECORD_BYTES) {
            throw new Error("Claude native publication intent is outside its admitted bounds.");
          }
          // Keep the owner even if a short write or crash leaves a partial intent.
          mutationStarted = true;
          if (writeSync(fd, planned, 0, planned.length, 0) !== planned.length) {
            throw new Error("Claude native publication could not write the complete intent.");
          }
          fsyncSync(fd);
          record = planned;
          assertOwner();
        }
        mutationStarted = true;
        return assertOwner;
      });
      finished = true;
      return result;
    } finally {
      assertOwner();
      if (!mutationStarted || finished) unlinkSync(path);
    }
  } finally {
    closeSync(fd);
  }
}

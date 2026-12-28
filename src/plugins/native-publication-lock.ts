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
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fillFreshLock } from "../core/fresh-lock.js";
import { tryLockPluginDescriptor } from "./file-descriptor-lock.js";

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
// An owner writes its record at once. Only an older empty record was abandoned.
const EMPTY_RECORD_GRACE_MS = 60_000;
export const NATIVE_PUBLICATION_RELEASE_COMMAND = "release-stale-publication";
export const NATIVE_PUBLICATION_RELEASE_CONFIRM = "--confirm-output-unverified";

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

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function withPrivateOwnerRecord<T>(path: string, owner: number, action: (fd: number, identity: Stats) => T): T {
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (!metadata || !isPrivateOwnerRecord(metadata, owner)) {
    throw new Error("Cannot verify a private owner record for Claude native publication.");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = fstatSync(fd);
    if (!isPrivateOwnerRecord(identity, owner) || !sameFile(identity, metadata)) {
      throw new Error("Claude native publication ownership changed. The current record was preserved.");
    }
    return action(fd, identity);
  } finally {
    closeSync(fd);
  }
}

function readOwnerBytes(fd: number, size: number): Buffer | undefined {
  if (size === 0 || size > MAX_OWNER_RECORD_BYTES) return undefined;
  const bytes = Buffer.alloc(size + 1);
  const count = readSync(fd, bytes, 0, bytes.length, 0);
  return count === size ? bytes.subarray(0, count) : undefined;
}

function ownerPid(bytes: Buffer | undefined): number | undefined {
  if (!bytes) return undefined;
  try {
    const pid: unknown = JSON.parse(bytes.toString("utf8"))?.pid;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff) return pid;
  } catch {
    // A writer may have been interrupted while saving the record.
  }
  return undefined;
}

function ownerHasStopped(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function isAbandonedEmpty(record: Stats): boolean {
  return record.size === 0 && Date.now() - record.mtimeMs >= EMPTY_RECORD_GRACE_MS;
}

function releaseAdvice(): string {
  return (
    `To archive the record, run \`agentbrew plugin ${NATIVE_PUBLICATION_RELEASE_COMMAND} ${NATIVE_PUBLICATION_RELEASE_CONFIRM}\`. ` +
    "Then run a full `agentbrew sync` to republish native output."
  );
}

function requireStoppedOwner(pid: number): void {
  if (!ownerHasStopped(pid)) {
    throw new Error(`Claude native publication could not verify that PID ${pid} stopped. The record was preserved.`);
  }
}

function describeBusyOwner(path: string, owner: number): string {
  let pid: number | undefined;
  let abandoned = false;
  let empty = false;
  try {
    pid = withPrivateOwnerRecord(path, owner, (fd, identity) => {
      empty = identity.size === 0;
      abandoned = isAbandonedEmpty(identity);
      return ownerPid(readOwnerBytes(fd, identity.size));
    });
  } catch {
    // An unreadable record still blocks publication.
  }
  if (abandoned) return `The owner record is empty, so its writer never started. ${releaseAdvice()}`;
  if (empty) return `The owner record is empty. Wait one minute. ${releaseAdvice()}`;
  if (pid === undefined) return "Owner PID unavailable. Verify with `agentbrew status --verbose`.";

  const stopped = ownerHasStopped(pid);
  const observed = stopped ? `Recorded owner PID ${pid} is no longer running` : `Recorded owner PID ${pid}`;
  const verify = `${observed}. Verify with \`ps -p ${pid} -o pid=,etime=,comm=\`.`;
  return stopped ? `${verify} ${releaseAdvice()}` : verify;
}

interface ReleasableRecord {
  bytes: Buffer | undefined;
  pid: number | undefined;
}

/** Admit a record whose writer stopped, or an empty one that no writer filled. */
function releasableRecord(fd: number, identity: Stats): ReleasableRecord {
  const bytes = readOwnerBytes(fd, identity.size);
  const pid = ownerPid(bytes);
  if (pid !== undefined) {
    requireStoppedOwner(pid);
  } else if (!isAbandonedEmpty(identity)) {
    const wait = identity.size === 0 ? " An empty record can be archived after one minute." : "";
    throw new Error(`Owner PID unavailable. The publication record was preserved.${wait}`);
  }
  return { bytes, pid };
}

function isUnchangedRecord(fd: number, identity: Stats, current: Stats, record: ReleasableRecord): boolean {
  if (record.pid === undefined) return current.size === 0;
  const checked = readOwnerBytes(fd, identity.size);
  return !!checked && !!record.bytes?.equals(checked);
}

/** Archive one dead writer's record, or an abandoned empty one, when the caller explicitly requests recovery. */
export function releaseStaleNativePublication(): string {
  const home = realpathSync.native(homedir());
  const directory = lstatSync(home);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o022) !== 0) {
    throw new Error("Claude native publication cannot verify a private recovery directory.");
  }

  const path = join(home, NATIVE_PUBLICATION_LOCK_NAME);
  return withPrivateOwnerRecord(path, directory.uid, (fd, identity) => {
    // Serialize recovery on this inode without leaving another lock after a crash.
    const status = tryLockPluginDescriptor(fd);
    if (status === "busy") throw new Error("Claude native publication recovery is already running.");
    if (status !== "locked") throw new Error("Claude native publication recovery could not lock the owner record.");

    const record = releasableRecord(fd, identity);

    const timestamp = new Date().toISOString().replaceAll(":", "-");
    const archive = `${path}.released-${timestamp}-${randomUUID()}`;
    const currentHome = lstatSync(home, { throwIfNoEntry: false });
    if (
      !currentHome ||
      !sameFile(currentHome, directory) ||
      currentHome.uid !== directory.uid ||
      (currentHome.mode & 0o022) !== 0
    ) {
      throw new Error("Claude native publication cannot verify a private recovery directory.");
    }
    if (record.pid !== undefined) requireStoppedOwner(record.pid);
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (
      !current ||
      !isPrivateOwnerRecord(current, directory.uid) ||
      !sameFile(current, identity) ||
      !isUnchangedRecord(fd, identity, current, record)
    ) {
      throw new Error("Claude native publication ownership changed. The current record was preserved.");
    }

    // The stale record still excludes publishers, and its descriptor excludes other recovery invocations.
    renameSync(path, archive);
    return archive;
  });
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
    fillFreshLock(
      () => {
        writeFileSync(fd, record);
        fsyncSync(fd);
      },
      () => {
        if (sameFile(lstatSync(path), identity)) unlinkSync(path);
      },
    );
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

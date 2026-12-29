import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sync as writeFileSync } from "write-file-atomic";
import { withConfigLock } from "./core/codex-config-lock.js";
import { ConfigError } from "./core/errors.js";
import { logSkipped } from "./core/logger.js";
import type { CodexHeaderReceipts } from "./types.js";

const MANIFEST_PATH = join(homedir(), ".config", "agentbrew", "manifest.json");

/** Module scope, one entry per manifest object: what it held when this process
 *  last loaded or saved it. A save applies only the changes since then. */
const lastSeen = new WeakMap<Manifest, Manifest>();

export interface Manifest {
  /** Manifest-scoped destination and source of each successfully deployed skill link. */
  localSkillLinks?: Record<string, string>;
  /** Exact owner destinations encountered by receipt-managed skill sync. Protection ends
   * when the destination is absent; these paths never grant write ownership. */
  localSkillConflicts?: string[];
  /** Map of absolute file path → content SHA-256 hash */
  hashes: Record<string, string>;
  /** Commands that `install` or `add-source` wrote into agentbrew's own commands folder, to their
   *  content hashes. Apart from `hashes`: sync reads a file there as a source, never as a mirror. */
  installedCommands?: Record<string, string>;
  /** Set of MCP server names that agentbrew has deployed. Used by prune to
   *  distinguish agentbrew-managed servers from user-added ones. */
  managedMcpServers?: string[];
  /** `<agent>/<server>` to a hash of the MCP entry agentbrew wrote or took over.
   *  An entry without a matching hash is not agentbrew's to change or remove (#3084). */
  mcpEntryOwners?: Record<string, string>;
  /** Legacy direct launch hashes. Only an update can use one, and only without a full hash. */
  directMcpLaunches?: Record<string, string>;
  /** Legacy receipts, read when the Codex config has no receipts of its own. */
  codexMcpHeaders?: Record<string, CodexHeaderReceipts>;
  /** Set of "event:matcher" keys for hooks that agentbrew has deployed.
   *  Used to distinguish managed hooks from user-created ones. */
  managedHookKeys?: string[];
  managedHookKeysByAgent?: Record<string, string[]>;
  /** Per agent, the exact hooks agentbrew deployed ("event:matcher command").
   *  A group under a managed key can also hold the person's own hooks; only
   *  these entries are agentbrew's to replace or prune. */
  managedHookIdsByAgent?: Record<string, string[]>;
  /** The Claude Code `statusLine` value agentbrew wrote last (src/sync/statusline-sync.ts).
   *  A different value in settings.json is the user's own and is kept. */
  managedStatusLine?: unknown;
  /** Claude Code `sandbox.network.allowUnixSockets` entries agentbrew added (src/sync/sandbox-sync.ts).
   *  An entry listed here but gone from settings.json was removed by the user and is not added again. */
  managedSandboxSockets?: string[];
  /** Settings files where agentbrew added the agent board folder (src/sync/board-sandbox.ts). */
  managedBoardSandbox?: string[];
  /** Server names that the sync-time mcpm bridge tried to install via
   *  `mcpm install <name>` but mcpm could not resolve (server not in
   *  mcpm's registry). Skipped on subsequent syncs to avoid the
   *  per-server subprocess tax (~1.3s × 1 install + 1.3s × N clients).
   *  Cleared by `agentbrew sync --pull` so a refreshed mcpm registry
   *  retries every server. See `bridgeStateMcpToMcpm` in
   *  src/sync/mcp-sync.ts and `sync-idempotent-and-complete` (TASKS.md)
   *  criterion (b). */
  mcpmBridgeAttemptedMissing?: string[];
  /** Hash of everything the sync-time mcpm bridge reads, taken at the end of
   *  the last non-dry sync. The bridge skips when it matches, so a server mcpm
   *  never makes reachable does not cost every sync its mcpm spawns (#580).
   *  See `src/mcp/mcpm-bridge-fingerprint.ts`. */
  mcpmBridgeFingerprint?: string;
  /** Servers whose last mcpm setup failed; `status` names them. */
  mcpmBridgeFailed?: { server: string; clients: string[] }[];
}

export function contentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function unverifiableFile(path: string, cause: unknown): Error {
  return new Error(`Kept ${path}. Cannot verify that it is unchanged. Check read permissions and sync again.`, {
    cause,
  });
}

/**
 * True when a file exists at `filePath` and agentbrew did not write its
 * current content: it is untracked (user-created) or its hash changed since
 * the last deploy. A normal update can refresh an unreadable owned file.
 * Prune and bridge updates need proof that the deployed content is unchanged.
 */
export function isUserModified(
  filePath: string,
  manifest: Manifest,
  action: "update" | "prune" | "bridge" = "update",
): boolean {
  if (!existsSync(filePath)) return false;
  const lastDeployedHash = manifest.hashes[filePath];
  if (!lastDeployedHash) return true;
  try {
    return contentHash(readFileSync(filePath, "utf-8")) !== lastDeployedHash;
  } catch (e) {
    if (action !== "update") throw unverifiableFile(filePath, e);
    logSkipped("manifest/isUserModified", e);
    return false;
  }
}

/**
 * Read the manifest. A missing file is empty. A damaged one throws: read as
 * empty it would be saved over, and every deployed file would then count as
 * the person's own and stop updating.
 */
export function loadManifest(): Manifest {
  const manifest = readStoredManifest() ?? { hashes: {} };
  lastSeen.set(manifest, structuredClone(manifest));
  return manifest;
}

/** The manifest on disk now; undefined when there is none, ConfigError when it is damaged. */
function readStoredManifest(): Manifest | undefined {
  if (!existsSync(MANIFEST_PATH)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(MANIFEST_PATH, "utf-8"));
  } catch (cause) {
    throw damagedManifest(cause);
  }
  if (!isRecord(parsed)) throw damagedManifest();
  const { hashes = {} } = parsed;
  if (!isHashMap(hashes) || !hasValidOwnership(parsed)) throw damagedManifest();
  return { ...parsed, hashes };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHashMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((hash) => typeof hash === "string");
}

/** These fields allow a sync to change or remove an entry, so a damaged one stops it. */
function hasValidOwnership({
  managedMcpServers,
  mcpEntryOwners,
  directMcpLaunches,
  installedCommands,
}: Record<string, unknown>): boolean {
  if (managedMcpServers !== undefined && !isNameList(managedMcpServers)) return false;
  return [mcpEntryOwners, directMcpLaunches, installedCommands].every((map) => map === undefined || isHashMap(map));
}

function damagedManifest(cause?: unknown): ConfigError {
  return new ConfigError(
    MANIFEST_PATH,
    "not a valid manifest, so agentbrew stopped and left it unchanged. Restore it from a backup, or move it aside: agentbrew then keeps deployed files that differ from its own as yours.",
    { cause },
  );
}

/**
 * Put one written file's hash on disk at once. A sync that is stopped before
 * its final save must not leave its own files looking like the person's edits.
 */
export function recordWrittenFile(path: string, hash: string, manifest: Manifest): void {
  manifest.hashes[path] = hash;
  try {
    mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
    withManifestLock(() => {
      const stored = readStoredManifest() ?? { hashes: {} };
      // The file was written before this lock. A slower sync must not put its
      // older hash over the hash of the file on disk (#3085).
      stored.hashes[path] = joinHash(path, undefined, hash, stored.hashes[path]) as string;
      writeStoredManifest(stored);
    });
    // Now saved, so a later removal in this run counts as one.
    const base = lastSeen.get(manifest);
    if (base) base.hashes[path] = hash;
  } catch (e) {
    logSkipped("manifest/record", e);
  }
}

/**
 * Save the changes this run made, on top of what is on disk now. Another sync
 * can save between this run's load and save; its records stay (#3061).
 */
export function saveManifest(manifest: Manifest): void {
  try {
    mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
    withManifestLock(() => {
      const base = lastSeen.get(manifest);
      // Read for every save: a damaged file is never saved over.
      const stored = readStoredManifest();
      writeStoredManifest(base && stored ? joinManifests(base, manifest, stored) : manifest);
    });
    lastSeen.set(manifest, structuredClone(manifest));
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    logSkipped("manifest/save", e);
  }
}

function writeStoredManifest(manifest: Manifest): void {
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
}

/**
 * Hold the lock for one read and write. The kernel frees it when a process
 * dies. A busy lock gets a second wait, then the save gives up with an error: a
 * write beside a running one could drop records. With no lock tool the save
 * still runs: the join alone leaves only a very short window.
 */
function withManifestLock(update: () => void, waits = 2): void {
  let entered = false;
  try {
    const locked = () => {
      entered = true;
      update();
    };
    withConfigLock(MANIFEST_PATH, locked, "deploy records", 3000);
  } catch (e) {
    if (entered) throw e;
    if (e instanceof Error && e.cause === "busy") {
      if (waits > 1) {
        withManifestLock(update, waits - 1);
        return;
      }
      console.error(
        `agentbrew: deploy records not saved. Another process still holds ${MANIFEST_PATH}.agentbrew.lock.`,
      );
      throw e;
    }
    logSkipped("manifest/lock", e);
    update();
  }
}

/** Three-way join: per field, and per entry for the path and agent maps. */
function joinManifests(base: Manifest, mine: Manifest, stored: Manifest): Manifest {
  const before = base as unknown as Record<string, unknown>;
  const ours = mine as unknown as Record<string, unknown>;
  const theirs = stored as unknown as Record<string, unknown>;
  const joined = joinEntries(ours, theirs, (key) => {
    const [was, own, other] = [before[key], ours[key], theirs[key]];
    // The status line is one value; its parts never mix.
    if (key === "managedStatusLine" || !isMap(own, other)) return joinValue(was, own, other);
    const previous = isRecord(was) ? was : {};
    const [ownMap, otherMap] = [own ?? {}, other ?? {}] as Record<string, unknown>[];
    const map = joinEntries(ownMap, otherMap, (entry) =>
      key === "hashes"
        ? joinHash(entry, previous[entry], ownMap[entry], otherMap[entry])
        : joinValue(previous[entry], ownMap[entry], otherMap[entry]),
    );
    return dropIfEmptied(map, Object.keys(map).length, own, other);
  });
  return joined as unknown as Manifest;
}

/** Build a record from the keys of both sides; an undefined result drops the key. */
function joinEntries(
  mine: Record<string, unknown>,
  theirs: Record<string, unknown>,
  pick: (key: string) => unknown,
): Record<string, unknown> {
  const keys = [...new Set([...Object.keys(theirs), ...Object.keys(mine)])];
  return Object.fromEntries(keys.map((key) => [key, pick(key)]).filter(([, value]) => value !== undefined));
}

/** A map on one side, and a map or nothing on the other. */
function isMap(mine: unknown, theirs: unknown): boolean {
  const sides = [mine, theirs];
  return sides.some(isRecord) && sides.every((side) => side === undefined || isRecord(side));
}

/** A run drops a whole map or list with its last entry. An empty join of such a side stays dropped. */
function dropIfEmptied<T>(joined: T, size: number, mine: unknown, theirs: unknown): T | undefined {
  return size === 0 && (mine === undefined || theirs === undefined) ? undefined : joined;
}

function isNameList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** A value this run left alone keeps the stored one; so a removal stays removed.
 *  Lists of names are sets: apply what this run added and took out. */
function joinValue(base: unknown, mine: unknown, theirs: unknown): unknown {
  if (isDeepStrictEqual(mine, base)) return theirs;
  const sides = [mine, theirs];
  // A list of records, such as mcpmBridgeFailed, is one run's whole result.
  if (!sides.some(isNameList) || !sides.every((side) => side === undefined || isNameList(side))) return mine;
  const [own, other] = [mine ?? [], theirs ?? []] as unknown[][];
  const was: unknown[] = Array.isArray(base) ? base : [];
  const removed = new Set(was.filter((item) => !own.includes(item)));
  const added = own.filter((item) => !was.includes(item));
  const list = [...new Set([...other.filter((item) => !removed.has(item)), ...added])];
  return dropIfEmptied(list, list.length, mine, theirs);
}

/** When two runs wrote one file, the hash that matches the file is the true one. */
function joinHash(path: string, base: unknown, mine: unknown, theirs: unknown): unknown {
  if (mine !== theirs && mine !== undefined && theirs !== undefined && existsSync(path)) {
    try {
      const onDisk = contentHash(readFileSync(path, "utf-8"));
      if (onDisk === mine || onDisk === theirs) return onDisk;
    } catch (e) {
      logSkipped("manifest/readDeployed", e);
    }
  }
  return joinValue(base, mine, theirs);
}

/**
 * Write a file only if the content has changed. Compares against on-disk
 * content to detect external modifications. Returns true if the file was
 * written, false if skipped.
 */
export function writeIfChanged(
  path: string,
  content: string,
  manifest?: Manifest,
  onReadError: "replace" | "keep" = "replace",
): boolean {
  const hash = contentHash(content);

  if (existsSync(path)) {
    try {
      const existing = readFileSync(path, "utf-8");
      if (existing === content) {
        if (manifest) manifest.hashes[path] = hash;
        return false;
      }
    } catch (e) {
      if (onReadError === "keep") throw unverifiableFile(path, e);
      logSkipped("manifest/readExisting", e);
      // Cannot compare — fall through to write
    }
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf-8");

  if (manifest) recordWrittenFile(path, hash, manifest);
  return true;
}

/**
 * Remove a path from the manifest (e.g., after deleting a file).
 */
export function removeFromManifest(path: string, manifest: Manifest): void {
  delete manifest.hashes[path];
}

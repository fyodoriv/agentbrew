import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { sync as writeFileSync } from "write-file-atomic";
import { ConfigError } from "./core/errors.js";
import { logSkipped } from "./core/logger.js";
import type { CodexHeaderReceipts } from "./types.js";

const MANIFEST_PATH = join(homedir(), ".config", "agentbrew", "manifest.json");

export interface Manifest {
  /** Manifest-scoped destination and source of each successfully deployed skill link. */
  localSkillLinks?: Record<string, string>;
  /** Exact owner destinations encountered by receipt-managed skill sync. Protection ends
   * when the destination is absent; these paths never grant write ownership. */
  localSkillConflicts?: string[];
  /** Map of absolute file path → content SHA-256 hash */
  hashes: Record<string, string>;
  /** Set of MCP server names that agentbrew has deployed. Used by prune to
   *  distinguish agentbrew-managed servers from user-added ones. */
  managedMcpServers?: string[];
  /** `<agent>/<server>` to a hash of the launch written for a server that skips
   *  MCPM. A different launch in that client is the user's own and is kept. */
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

/**
 * True when a file exists at `filePath` and agentbrew did not write its
 * current content: it is untracked (user-created) or its hash changed since
 * the last deploy. Sync must keep such a file. A read error counts as
 * unmodified, so a transient error never hides a file agentbrew owns.
 */
export function isUserModified(filePath: string, manifest: Manifest): boolean {
  if (!existsSync(filePath)) return false;
  const lastDeployedHash = manifest.hashes[filePath];
  if (!lastDeployedHash) return true;
  try {
    return contentHash(readFileSync(filePath, "utf-8")) !== lastDeployedHash;
  } catch (e) {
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
  if (!existsSync(MANIFEST_PATH)) return { hashes: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(MANIFEST_PATH, "utf-8"));
  } catch (cause) {
    throw damagedManifest(cause);
  }
  if (!isRecord(parsed)) throw damagedManifest();
  const { hashes = {} } = parsed;
  if (!isRecord(hashes) || !Object.values(hashes).every((hash) => typeof hash === "string")) throw damagedManifest();
  return { ...parsed, hashes: hashes as Record<string, string> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    const stored = loadManifest();
    stored.hashes[path] = hash;
    saveManifest(stored);
  } catch (e) {
    logSkipped("manifest/record", e);
  }
}

export function saveManifest(manifest: Manifest): void {
  try {
    mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
    writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  } catch (e) {
    logSkipped("manifest/save", e);
  }
}

/**
 * Write a file only if the content has changed. Compares against on-disk
 * content to detect external modifications. Returns true if the file was
 * written, false if skipped.
 */
export function writeIfChanged(path: string, content: string, manifest?: Manifest): boolean {
  const hash = contentHash(content);

  if (existsSync(path)) {
    try {
      const existing = readFileSync(path, "utf-8");
      if (existing === content) {
        if (manifest) manifest.hashes[path] = hash;
        return false;
      }
    } catch (e) {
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

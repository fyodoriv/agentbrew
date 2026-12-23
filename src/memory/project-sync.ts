import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MEMORY_MCP_URL } from "./constants.js";
import {
  createFetchMemoryMcpClient,
  McpToolError,
  type MemoryIngestOptions,
  type MemoryMcpClient,
} from "./mcp-client.js";
import {
  acquireStoreSyncLock,
  type ProjectMemorySyncLedger,
  type ProjectMemorySyncStatus,
  readProjectMemorySyncLedger,
  writeProjectMemorySyncLedger,
} from "./project-sync-ledger.js";
import {
  type FileRow,
  isRowStillUsed,
  likelyOldRows,
  listStoreRows,
  readMemoryFile,
  type StoreRows,
  safeOldRows,
} from "./project-sync-rows.js";

const PROJECT_MEMORY_TAG = "claude-project-memory";
const PROJECT_MEMORY_SOURCE_TAG_PREFIX = "project-source:";
const DEFAULT_SYNC_TIMEOUT_MS = 120_000;
/** The service's directory ingest stops at this many files. */
const INGEST_FILE_LIMIT = 100;

export interface ClaudeProjectMemoryStore {
  directory: string;
  id: string;
  slug: string;
  fileCount: number;
  fingerprint: string;
  filenames: string[];
  /** Metadata fingerprint of each file, keyed by a hash of its name. */
  files: Record<string, string>;
}

export type ProjectMemorySyncStoreStatus = "synced" | "skipped" | "unchanged" | "would-sync";

export interface ProjectMemorySyncStoreResult {
  slug: string;
  files: number;
  status: ProjectMemorySyncStoreStatus;
  chunksStored?: number;
  detail?: "daemon-unavailable" | "tool-error" | "not-saved" | "busy";
  /** Old-version rows deleted after their new text was saved. */
  deleted?: number;
  /** Rows without a full source path, plus changed files not fully saved: nothing of theirs is deleted. */
  notSure?: number;
  /** Changed files whose new text the service did not confirm. */
  unsaved?: string[];
  /** Dry run only: rows likely to be deleted, as `file: row ID`. */
  wouldDelete?: string[];
  /** The tool's error text when `detail` is `tool-error`. */
  error?: string;
}

export interface ProjectMemorySyncResult {
  stores: number;
  synced: number;
  skipped: number;
  unchanged: number;
  status: ProjectMemorySyncStatus;
  results: ProjectMemorySyncStoreResult[];
}

export interface ProjectMemorySyncCheck {
  stores: number;
  stale: number;
  status: "none" | "ok" | "drifted";
  lastSuccessfulAt?: string;
}

export interface ProjectMemorySyncOptions {
  projectsDir?: string;
  dryRun?: boolean;
  /** Re-ingest every discovered store, bypassing metadata delta detection. */
  force?: boolean;
  client?: MemoryMcpClient;
  createClient?: (options: { url: string; timeoutMs: number }) => MemoryMcpClient;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  ledger?: ProjectMemorySyncLedger;
  writeLedger?: (ledger: ProjectMemorySyncLedger) => void;
}

export function claudeProjectDirToSlug(raw: string): string {
  let slug = raw.replace(/^-/, "");
  if (slug.startsWith("Users-")) {
    slug = slug.slice("Users-".length);
    slug = slug.replace(/^[^-]+-/, "").replace(/^apps-/, "");
  }
  return slug || "unknown";
}

function fingerprint(parts: string[]): string {
  return `sha256:${createHash("sha256").update(parts.join("\n")).digest("hex")}`;
}

function storeId(directory: string): string {
  return fingerprint([resolve(directory)]);
}

function storeFingerprints(
  directory: string,
  filenames: string[],
): { fingerprint: string; files: Record<string, string> } {
  const details = filenames.map((filename) => {
    const stats = statSync(join(directory, filename));
    return { filename, detail: `${filename}\u0000${stats.size}\u0000${stats.mtimeMs}` };
  });
  return {
    fingerprint: fingerprint(details.map(({ detail }) => detail)),
    files: Object.fromEntries(details.map(({ filename, detail }) => [fingerprint([filename]), fingerprint([detail])])),
  };
}

function markdownFilenames(directory: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** Discover populated Claude Code project-memory directories without reading their content. */
export function discoverClaudeProjectMemoryStores(projectsDir: string): ClaudeProjectMemoryStore[] {
  if (!existsSync(projectsDir)) return [];
  let projectDirs: string[];
  try {
    projectDirs = readdirSync(projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }

  const stores: ClaudeProjectMemoryStore[] = [];
  for (const projectDir of projectDirs) {
    const directory = join(projectsDir, projectDir, "memory");
    if (!existsSync(directory)) continue;
    const filenames = markdownFilenames(directory);
    if (filenames.length === 0) continue;
    try {
      stores.push({
        directory,
        id: storeId(directory),
        slug: claudeProjectDirToSlug(projectDir),
        fileCount: filenames.length,
        filenames,
        ...storeFingerprints(directory, filenames),
      });
    } catch {
      // A concurrent Claude write can briefly race file metadata collection.
      // The next non-blocking sync will pick it up.
    }
  }
  return stores;
}

export function resolveClaudeProjectsDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.AGENTBREW_CLAUDE_PROJECTS_DIR ?? env.DOTFILES_CLAUDE_PROJECTS_DIR ?? join(home, ".claude", "projects");
}

function resolveMcpUrl(env: NodeJS.ProcessEnv): string {
  return env.AGENTBREW_MEMORY_MCP_URL ?? env.DOTFILES_MEMORY_MCP_URL ?? MEMORY_MCP_URL;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/u.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  return parsed > 0 ? parsed : undefined;
}

function resolveSyncTimeoutMs(env: NodeJS.ProcessEnv): number {
  const milliseconds = positiveInteger(env.AGENTBREW_MEMORY_SYNC_TIMEOUT_MS);
  if (milliseconds) return milliseconds;
  const seconds = positiveInteger(env.DOTFILES_MEMORY_SYNC_TIMEOUT);
  return seconds ? seconds * 1_000 : DEFAULT_SYNC_TIMEOUT_MS;
}

/** Stable provenance tag. The store ID hashes the resolved directory, never exposing it. */
export function projectMemorySourceTag(store: Pick<ClaudeProjectMemoryStore, "id">): string {
  return `${PROJECT_MEMORY_SOURCE_TAG_PREFIX}${store.id}`;
}

/** Readable project label retained for intentional broad project filtering. */
export function projectMemoryLabelTag(store: Pick<ClaudeProjectMemoryStore, "slug">): string {
  return `project:${store.slug}`;
}

function ingestOptions(store: ClaudeProjectMemoryStore): MemoryIngestOptions {
  return {
    directoryPath: store.directory,
    fileExtensions: ["md"],
    recursive: false,
    memoryType: "reference",
    chunkSize: 2_000,
    tags: [PROJECT_MEMORY_TAG, projectMemorySourceTag(store), projectMemoryLabelTag(store)],
  };
}

function isStoreStale(store: ClaudeProjectMemoryStore, ledger: ProjectMemorySyncLedger | undefined): boolean {
  const prior = ledger?.stores[store.id];
  // An entry without per-file evidence syncs once more, which clears old versions.
  return prior?.fingerprint !== store.fingerprint || prior.fileCount !== store.fileCount || !prior.files;
}

function storesToSync(
  stores: ClaudeProjectMemoryStore[],
  ledger: ProjectMemorySyncLedger | undefined,
  force = false,
): ClaudeProjectMemoryStore[] {
  return force ? stores : stores.filter((store) => isStoreStale(store, ledger));
}

function projectMemorySyncStatus(
  stores: ClaudeProjectMemoryStore[],
  ledger: ProjectMemorySyncLedger | undefined,
  force = false,
): ProjectMemorySyncCheck {
  if (stores.length === 0) return { stores: 0, stale: 0, status: "none" };
  const stale = storesToSync(stores, ledger, force).length;
  return {
    stores: stores.length,
    stale,
    status: stale === 0 ? "ok" : "drifted",
    ...(ledger?.lastSuccessfulAt ? { lastSuccessfulAt: ledger.lastSuccessfulAt } : {}),
  };
}

/** Report project-memory drift using metadata only. It never contacts the MCP daemon. */
export function checkProjectMemorySync(
  options: Pick<ProjectMemorySyncOptions, "projectsDir" | "env" | "ledger" | "force"> = {},
): ProjectMemorySyncCheck {
  const projectsDir = options.projectsDir ?? resolveClaudeProjectsDir(options.env);
  const stores = discoverClaudeProjectMemoryStores(projectsDir);
  const ledger = options.ledger ?? readProjectMemorySyncLedger();
  return projectMemorySyncStatus(stores, ledger, options.force);
}

function nextLedgerStores(
  stores: ClaudeProjectMemoryStore[],
  previous: ProjectMemorySyncLedger | undefined,
): ProjectMemorySyncLedger["stores"] {
  return Object.fromEntries(
    stores.flatMap((store) => {
      const prior = previous?.stores[store.id];
      return prior ? [[store.id, prior] as const] : [];
    }),
  );
}

function noProjectStoresResult(): ProjectMemorySyncResult {
  return { stores: 0, synced: 0, skipped: 0, unchanged: 0, status: "none", results: [] };
}

/** What a real run would delete from one store. Reads rows; writes nothing. */
async function previewStore(
  client: MemoryMcpClient | undefined,
  store: ClaudeProjectMemoryStore,
  syncedFiles: Record<string, string> | undefined,
): Promise<ProjectMemorySyncStoreResult> {
  const result = { slug: store.slug, files: store.fileCount, status: "would-sync" as const };
  const changed = changedFiles(store, syncedFiles);
  if (changed.length === 0) return result;
  if (!client) return { ...result, detail: "daemon-unavailable" };
  try {
    const rows = await storeRows(client, store, changed);
    const wouldDelete = changed.flatMap((name) =>
      likelyOldRows(readMemoryFile(store.directory, name) ?? "", rows.byFile.get(name) ?? []).map(
        (row) => `${name}: ${row.id}`,
      ),
    );
    return {
      ...result,
      ...(wouldDelete.length > 0 ? { wouldDelete } : {}),
      ...(rows.notSure > 0 ? { notSure: rows.notSure } : {}),
    };
  } catch (error) {
    return { ...result, ...failureDetail(error) };
  }
}

async function dryRunResult(
  options: ProjectMemorySyncOptions,
  env: NodeJS.ProcessEnv,
  stores: ClaudeProjectMemoryStore[],
  ledger: ProjectMemorySyncLedger | undefined,
  force: boolean,
): Promise<ProjectMemorySyncResult> {
  const targets = new Set(storesToSync(stores, ledger, force).map((store) => store.id));
  const candidate = targets.size > 0 ? createProjectMemoryClient(options, env) : undefined;
  const client = candidate && (await initializeClient(candidate)) ? candidate : undefined;
  const results: ProjectMemorySyncStoreResult[] = [];
  for (const store of stores) {
    results.push(
      targets.has(store.id)
        ? await previewStore(client, store, ledger?.stores[store.id]?.files)
        : { slug: store.slug, files: store.fileCount, status: "unchanged" },
    );
  }
  return {
    stores: stores.length,
    synced: results.filter((result) => result.status === "would-sync").length,
    skipped: 0,
    unchanged: results.filter((result) => result.status === "unchanged").length,
    status: "ok",
    results,
  };
}

async function initializeClient(client: MemoryMcpClient): Promise<boolean> {
  try {
    return await client.initialize();
  } catch {
    return false;
  }
}

function unavailableResults(stores: ClaudeProjectMemoryStore[]): ProjectMemorySyncStoreResult[] {
  return stores.map((store) => ({
    slug: store.slug,
    files: store.fileCount,
    status: "skipped",
    detail: "daemon-unavailable",
  }));
}

/** Files whose rows may now be old versions. Past the ingest limit, none are cleaned. */
function changedFiles(store: ClaudeProjectMemoryStore, syncedFiles: Record<string, string> = {}): string[] {
  if (store.fileCount > INGEST_FILE_LIMIT) return [];
  return store.filenames.filter((name) => {
    const key = fingerprint([name]);
    return store.files[key] !== syncedFiles[key];
  });
}

function storeRows(client: MemoryMcpClient, store: ClaudeProjectMemoryStore, changed: string[]): Promise<StoreRows> {
  const tags = [PROJECT_MEMORY_TAG, projectMemorySourceTag(store)];
  return listStoreRows(client, store.directory, tags, changed);
}

/** What one sync run shares across stores. `known` also holds stores that did not change. */
interface SyncRun {
  nextStores: ProjectMemorySyncLedger["stores"];
  now: () => Date;
  known: ClaudeProjectMemoryStore[];
}

type StoreOutcome = Pick<ProjectMemorySyncStoreResult, "chunksStored" | "deleted" | "notSure" | "unsaved">;

/** Every current file of every known store, or undefined when one cannot be read. */
function readKnownFiles(stores: ClaudeProjectMemoryStore[]): Array<{ path: string; text: string }> | undefined {
  const files: Array<{ path: string; text: string }> = [];
  for (const { directory, filenames } of stores) {
    for (const name of filenames) {
      const text = readMemoryFile(directory, name);
      if (text === undefined) return undefined;
      files.push({ path: join(directory, name), text });
    }
  }
  return files;
}

/**
 * Save first, delete after: list the old rows, ingest, read back, and delete
 * only when every changed file's text is confirmed. Fills `outcome` as it goes
 * so a later failure still reports what was deleted.
 */
async function replaceOldVersions(
  client: MemoryMcpClient,
  store: ClaudeProjectMemoryStore,
  syncedFiles: Record<string, string> | undefined,
  outcome: StoreOutcome,
  known: ClaudeProjectMemoryStore[],
): Promise<void> {
  const changed = changedFiles(store, syncedFiles);
  const before = changed.length > 0 ? await storeRows(client, store, store.filenames) : undefined;
  outcome.chunksStored = (await client.memoryIngest(ingestOptions(store))).chunksStored;
  if (!before) return;
  const after = await storeRows(client, store, store.filenames);
  const plans = changed.map((name) => {
    const text = readMemoryFile(store.directory, name);
    const rows = (found: StoreRows) => found.byFile.get(name) ?? [];
    const shared = [...after.byFile].flatMap(([file, found]) => (file === name ? [] : found));
    const stale = text === undefined ? undefined : safeOldRows(text, rows(before), rows(after), shared);
    return { path: join(store.directory, name), name, stale };
  });
  const unsaved = plans.filter((plan) => !plan.stale).map((plan) => plan.name);
  const notSure = after.notSure + unsaved.length;
  if (notSure > 0) outcome.notSure = notSure;
  if (unsaved.length > 0) {
    outcome.unsaved = unsaved;
    return;
  }
  await deleteUnusedRows(client, plans, known, outcome);
}

/**
 * Delete each old row unless another current file, in any known store, still
 * holds its text. A kept row does not block the ledger. An unreadable file
 * could hold any row, so then nothing is deleted.
 */
async function deleteUnusedRows(
  client: MemoryMcpClient,
  plans: Array<{ path: string; name: string; stale: FileRow[] | undefined }>,
  known: ClaudeProjectMemoryStore[],
  outcome: StoreOutcome,
): Promise<void> {
  const stale = plans.flatMap((plan) => (plan.stale ?? []).map((row) => ({ row, owner: plan.path })));
  if (stale.length === 0) return;
  const files = readKnownFiles(known);
  if (!files) {
    outcome.unsaved = plans.map((plan) => plan.name);
    return;
  }
  for (const { row, owner } of stale) {
    const others = files.filter((file) => file.path !== owner).map((file) => file.text);
    if (isRowStillUsed(row, others)) continue;
    if (await client.memoryDelete(row.id)) outcome.deleted = (outcome.deleted ?? 0) + 1;
  }
}

function failureDetail(error: unknown): Pick<ProjectMemorySyncStoreResult, "detail" | "error"> {
  // The daemon answered but the tool failed: report it so the command exits non-zero.
  return error instanceof McpToolError
    ? { detail: "tool-error", error: error.message }
    : { detail: "daemon-unavailable" };
}

/** Sync one store. The ledger advances only when the new text is confirmed. */
async function syncStore(
  client: MemoryMcpClient,
  store: ClaudeProjectMemoryStore,
  { nextStores, now, known }: SyncRun,
): Promise<ProjectMemorySyncStoreResult> {
  const base = { slug: store.slug, files: store.fileCount };
  const outcome: StoreOutcome = {};
  try {
    await replaceOldVersions(client, store, nextStores[store.id]?.files, outcome, known);
  } catch (error) {
    return { ...base, ...outcome, status: "skipped", ...failureDetail(error) };
  }
  if (outcome.unsaved) return { ...base, ...outcome, status: "skipped", detail: "not-saved" };
  nextStores[store.id] = {
    fingerprint: store.fingerprint,
    fileCount: store.fileCount,
    files: store.files,
    lastSyncedAt: now().toISOString(),
    chunksStored: outcome.chunksStored ?? 0,
  };
  return { ...base, ...outcome, status: "synced" };
}

async function ingestStores(
  client: MemoryMcpClient,
  stores: ClaudeProjectMemoryStore[],
  run: SyncRun,
): Promise<ProjectMemorySyncStoreResult[]> {
  const results: ProjectMemorySyncStoreResult[] = [];
  for (const store of stores) results.push(await syncStore(client, store, run));
  return results;
}

function resultFromStoreResults(
  stores: ClaudeProjectMemoryStore[],
  results: ProjectMemorySyncStoreResult[],
): ProjectMemorySyncResult {
  const synced = results.filter((result) => result.status === "synced").length;
  const skipped = results.filter((result) => result.status === "skipped").length;
  const unchanged = results.filter((result) => result.status === "unchanged").length;
  return {
    stores: stores.length,
    synced,
    skipped,
    unchanged,
    status: skipped > 0 ? "degraded" : "ok",
    results,
  };
}

function combineStoreResults(
  stores: ClaudeProjectMemoryStore[],
  targets: ClaudeProjectMemoryStore[],
  targetResults: ProjectMemorySyncStoreResult[],
): ProjectMemorySyncStoreResult[] {
  const resultsById = new Map(targets.map((store, index) => [store.id, targetResults[index]]));
  return stores.map(
    (store) =>
      resultsById.get(store.id) ?? {
        slug: store.slug,
        files: store.fileCount,
        status: "unchanged",
      },
  );
}

function writeSyncEvidence(
  result: ProjectMemorySyncResult,
  previous: ProjectMemorySyncLedger | undefined,
  stores: ProjectMemorySyncLedger["stores"],
  now: () => Date,
  writeLedger: (ledger: ProjectMemorySyncLedger) => void,
): void {
  const attemptedAt = now().toISOString();
  const lastSuccessfulAt = result.status === "ok" ? attemptedAt : previous?.lastSuccessfulAt;
  try {
    writeLedger({
      version: 1,
      lastAttemptedAt: attemptedAt,
      ...(lastSuccessfulAt ? { lastSuccessfulAt } : {}),
      status: result.status,
      stores,
    });
  } catch {
    // Sync evidence is advisory. Permission or disk failures must not make
    // delivery automation, launchd, or Claude session shutdown fail.
  }
}

function createProjectMemoryClient(options: ProjectMemorySyncOptions, env: NodeJS.ProcessEnv): MemoryMcpClient {
  if (options.client) return options.client;
  const createClient = options.createClient ?? ((clientOptions) => createFetchMemoryMcpClient(clientOptions));
  return createClient({
    url: resolveMcpUrl(env),
    timeoutMs: resolveSyncTimeoutMs(env),
  });
}

async function syncStoreResults(
  options: ProjectMemorySyncOptions,
  env: NodeJS.ProcessEnv,
  stores: ClaudeProjectMemoryStore[],
  run: SyncRun,
): Promise<ProjectMemorySyncStoreResult[]> {
  try {
    const client = createProjectMemoryClient(options, env);
    return (await initializeClient(client)) ? await ingestStores(client, stores, run) : unavailableResults(stores);
  } catch {
    return unavailableResults(stores);
  }
}

/** Lock each store to sync; a store another run holds is reported as busy. */
function lockStores(targets: ClaudeProjectMemoryStore[]) {
  const locked: ClaudeProjectMemoryStore[] = [];
  const busy: ProjectMemorySyncStoreResult[] = [];
  const releases: Array<() => void> = [];
  for (const store of targets) {
    let release: (() => void) | undefined;
    try {
      release = acquireStoreSyncLock(store.id);
    } catch {
      // No lock, no sync: an unwritable state directory must not allow overlap.
    }
    if (release) {
      locked.push(store);
      releases.push(release);
    } else {
      busy.push({ slug: store.slug, files: store.fileCount, status: "skipped", detail: "busy" });
    }
  }
  return {
    locked,
    busy,
    release: () => {
      for (const release of releases) release();
    },
  };
}

/**
 * Ingest populated Claude project-memory stores into the managed shared MCP.
 * This intentionally degrades instead of throwing: Ship It, the daily
 * LaunchAgent, and the SessionEnd hook must never be blocked by memory health.
 */
export async function syncClaudeProjectMemories(
  options: ProjectMemorySyncOptions = {},
): Promise<ProjectMemorySyncResult> {
  const env = options.env ?? process.env;
  const projectsDir = options.projectsDir ?? resolveClaudeProjectsDir(env);
  const stores = discoverClaudeProjectMemoryStores(projectsDir);
  if (stores.length === 0) return noProjectStoresResult();

  const now = options.now ?? (() => new Date());
  const readLedger = () => options.ledger ?? readProjectMemorySyncLedger();
  const force = options.force ?? false;
  if (options.dryRun) return dryRunResult(options, env, stores, readLedger(), force);

  const targets = storesToSync(stores, readLedger(), force);
  const locks = lockStores(targets);
  try {
    // Read again under the locks: a run that just finished has newer evidence.
    const previous = readLedger();
    const nextStores = nextLedgerStores(stores, previous);
    const { locked, busy } = locks;
    const synced =
      locked.length > 0 ? await syncStoreResults(options, env, locked, { nextStores, now, known: stores }) : [];
    const skippedAsBusy = targets.filter((store) => !locked.includes(store));
    const results = combineStoreResults(stores, [...locked, ...skippedAsBusy], [...synced, ...busy]);
    const result = resultFromStoreResults(stores, results);
    // The default writer merges under a lock with what other runs wrote since
    // `previous` was read, so concurrent runs keep each other's stores.
    const writeLedger =
      options.writeLedger ??
      ((ledger: ProjectMemorySyncLedger) => writeProjectMemorySyncLedger(ledger, undefined, { base: previous }));
    writeSyncEvidence(result, previous, nextStores, now, writeLedger);
    return result;
  } finally {
    locks.release();
  }
}

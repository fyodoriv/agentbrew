import { createHash } from "node:crypto";
import { type Dirent, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { MEMORY_MCP_URL } from "./constants.js";
import { createFetchMemoryMcpClient, isLoopbackHost, McpToolError, type MemoryMcpClient } from "./mcp-client.js";
import {
  acquireStoreSyncLock,
  type ProjectMemorySyncLedger,
  type ProjectMemorySyncStatus,
  readProjectMemorySyncLedger,
  writeProjectMemorySyncLedger,
} from "./project-sync-ledger.js";
import {
  type FileRow,
  isMissingSource,
  isRemovedSource,
  isRowStillUsed,
  likelyOldRows,
  listStoreRows,
  memoryPieceKey,
  readMemoryFile,
  type StoreRows,
  safeOldRows,
} from "./project-sync-rows.js";

const PROJECT_MEMORY_TAG = "claude-project-memory";
const PROJECT_MEMORY_SOURCE_TAG_PREFIX = "project-source:";
const DEFAULT_SYNC_TIMEOUT_MS = 120_000;
/** Directory limit used before AgentBrew sent max_files. */
const LEGACY_LEDGER_CAP = 100;

export interface ClaudeProjectMemoryStore {
  directory: string;
  id: string;
  slug: string;
  fileCount: number;
  fingerprint: string;
  filenames: string[];
  linkedFilenames: string[];
  directoryMissing?: true;
  /** Metadata fingerprint of each file, keyed by a hash of its name. */
  files: Record<string, string>;
}

export type ProjectMemorySyncStoreStatus = "synced" | "skipped" | "unchanged" | "would-sync";

export interface ProjectMemorySyncStoreResult {
  slug: string;
  files: number;
  status: ProjectMemorySyncStoreStatus;
  chunksStored?: number;
  cleanupWaiting?: true;
  detail?: "daemon-unavailable" | "tool-error" | "not-saved" | "busy" | "directory-missing";
  /** Exact Claude project folder name for the missing-store recovery command. */
  missingProjectFolder?: string;
  /** Rows deleted after replacement or removal of their source file. */
  deleted?: number;
  /** Rows without a full source path, plus changed files not fully saved: nothing of theirs is deleted. */
  notSure?: number;
  /** Changed files whose new text the service did not confirm. */
  unsaved?: string[];
  unsavedReasons?: Record<string, string>;
  /** Dry run only: rows likely to be deleted, as `file: row ID`. */
  wouldDelete?: string[];
  /** The tool's error text when `detail` is `tool-error`. */
  error?: string;
}

export interface ProjectMemorySyncResult {
  stores: number;
  cleanupWaiting?: number;
  synced: number;
  skipped: number;
  unchanged: number;
  status: ProjectMemorySyncStatus;
  results: ProjectMemorySyncStoreResult[];
}

export interface ProjectMemorySyncCheck {
  stores: number;
  cleanupWaiting?: number;
  stale: number;
  status: "none" | "ok" | "drifted";
  lastSuccessfulAt?: string;
  /** Project folder names whose memory is missing; cleanup waits for them. */
  missingFolders?: string[];
}

export interface ProjectMemorySyncOptions {
  projectsDir?: string;
  dryRun?: boolean;
  /** Resend every discovered store, bypassing metadata delta detection. */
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

function projectFolderName(store: Pick<ClaudeProjectMemoryStore, "directory">): string {
  return basename(dirname(store.directory));
}

/** The root with links resolved, as it is now: a link can point elsewhere later. */
function projectsRootOf(store: Pick<ClaudeProjectMemoryStore, "directory">): string {
  return realRoot(dirname(dirname(store.directory)));
}

function realRoot(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** A known store is this root's only when its folder name rebuilds its ID here. */
function isStoreOfRoot(projectsDir: string, id: string, projectFolder: string | undefined): boolean {
  return projectFolder !== undefined && storeId(join(projectsDir, projectFolder, "memory")) === id;
}

type LedgerStore = ProjectMemorySyncLedger["stores"][string];

/**
 * A link to a projects root and its target are one root. The saved root decides;
 * an entry without one is matched by its ID.
 */
function isEntryOfRoot(projectsDir: string, id: string, { projectFolder, projectsRoot }: LedgerStore): boolean {
  if (projectsRoot !== undefined) return realRoot(projectsRoot) === realRoot(projectsDir);
  return [projectsDir, realRoot(projectsDir)].some((root) => isStoreOfRoot(root, id, projectFolder));
}

/** The entry's own root is still there and is not this one, for example after a root link moved. */
function isOfOtherLiveRoot(projectsDir: string, { projectsRoot }: LedgerStore): boolean {
  return projectsRoot !== undefined && existsSync(projectsRoot) && realRoot(projectsRoot) !== realRoot(projectsDir);
}

/** Gone, or no longer a real folder: sync skips links, so a link hides the project too. */
function isGoneProjectFolder(path: string): boolean {
  try {
    return !lstatSync(path).isDirectory();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function knownEmpty(entry: LedgerStore): boolean {
  // Older versions also wrote zero counts for folders containing only links.
  return entry.empty === true;
}

/** Include links in ledger counts so a links-only store never looks like an empty legacy entry. */
function ledgerFileCount(store: ClaudeProjectMemoryStore): number {
  return store.fileCount + store.linkedFilenames.length;
}

/**
 * Known stores whose whole project folder is gone. Another root's stores never
 * block cleanup here.
 */
function missingProjectStores(
  projectsDir: string,
  prior: ProjectMemorySyncLedger["stores"] = {},
): ClaudeProjectMemoryStore[] {
  return Object.entries(prior).flatMap(([id, entry]) => {
    const { projectFolder } = entry;
    // A store with no `.md` entry relies on no row, so it never pauses cleanup.
    if (!projectFolder || knownEmpty(entry) || !isStoreOfRoot(projectsDir, id, projectFolder)) return [];
    if (isOfOtherLiveRoot(projectsDir, entry)) return [];
    const directory = join(projectsDir, projectFolder, "memory");
    if (!isGoneProjectFolder(dirname(directory))) return [];
    return [
      {
        directory,
        id,
        slug: claudeProjectDirToSlug(projectFolder),
        fileCount: 0,
        filenames: [],
        linkedFilenames: [],
        directoryMissing: true as const,
        ...storeFingerprints(directory, []),
      },
    ];
  });
}

/**
 * What the ledger records about a store that this scan read. `fingerprint` is the
 * one the entry holds: an entry that still describes older files is never `empty`.
 */
function ledgerIdentity(store: ClaudeProjectMemoryStore, fingerprint: string) {
  const empty = ledgerFileCount(store) === 0 && fingerprint === store.fingerprint;
  return {
    projectFolder: projectFolderName(store),
    // A missing memory folder says nothing about what it held, or which root it was in.
    ...(store.directoryMissing
      ? {}
      : { projectsRoot: projectsRootOf(store), empty: empty ? (true as const) : undefined }),
  };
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

interface StoreInventory {
  missingFolders: string[];
  stores: ClaudeProjectMemoryStore[];
  complete: boolean;
  fingerprint: string;
}

function linkedFileFingerprint(path: string): string {
  try {
    const link = lstatSync(path);
    const target = statSync(path);
    return fingerprint([
      path,
      String(link.ino),
      String(link.mtimeMs),
      String(target.ino),
      String(target.mtimeMs),
      String(target.size),
    ]);
  } catch {
    return fingerprint([path, "unreadable"]);
  }
}

/** Scan direct Markdown files without reading their content. */
function scanProjectMemoryStores(projectsDir: string, prior?: ProjectMemorySyncLedger["stores"]): StoreInventory {
  const stores: ClaudeProjectMemoryStore[] = [];
  let complete = true;
  try {
    const projects = readdirSync(projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const projectDir of projects) {
      const directory = join(projectsDir, projectDir, "memory");
      const id = storeId(directory);
      const slug = claudeProjectDirToSlug(projectDir);
      let entries: Dirent[];
      let directoryMissing: true | undefined;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !isMissingSource(directory)) {
          complete = false;
          continue;
        }
        const known = prior?.[id];
        if (!known || knownEmpty(known) || isOfOtherLiveRoot(projectsDir, known)) continue;
        complete = false;
        directoryMissing = true;
        entries = [];
      }
      const markdown = entries.filter((entry) => entry.name.endsWith(".md"));
      const filenames = markdown
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
      try {
        stores.push({
          directory,
          id,
          slug,
          fileCount: filenames.length,
          filenames,
          linkedFilenames: markdown
            .filter((entry) => entry.isSymbolicLink())
            .map((entry) => entry.name)
            .sort(),
          directoryMissing,
          ...storeFingerprints(directory, filenames),
        });
      } catch {
        // A concurrent Claude write can race file metadata collection.
        complete = false;
      }
    }
    const missing = missingProjectStores(projectsDir, prior);
    if (missing.length > 0) complete = false;
    stores.push(...missing);
  } catch {
    complete = false;
  }
  // A missing store can return empty. Its return must wake retained files too.
  const tree = stores.flatMap(({ id, fingerprint: files, directory, linkedFilenames, directoryMissing }) => [
    id,
    directoryMissing ? "missing" : files,
    ...linkedFilenames.map((name) => linkedFileFingerprint(join(directory, name))),
  ]);
  const missingFolders = stores.filter((store) => store.directoryMissing).map(projectFolderName);
  return { stores, complete, missingFolders, fingerprint: fingerprint(tree) };
}

/** Discover populated Claude Code project-memory directories without reading their content. */
export function discoverClaudeProjectMemoryStores(projectsDir: string): ClaudeProjectMemoryStore[] {
  return scanProjectMemoryStores(projectsDir).stores.filter((store) => store.fileCount > 0);
}

export function resolveClaudeProjectsDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.AGENTBREW_CLAUDE_PROJECTS_DIR ?? env.DOTFILES_CLAUDE_PROJECTS_DIR ?? join(home, ".claude", "projects");
}

/** Forget a missing store's sync evidence without contacting the memory service. */
export function forgetMissingProjectMemoryStore(
  projectFolder: string,
  { projectsDir = resolveClaudeProjectsDir() }: Pick<ProjectMemorySyncOptions, "projectsDir"> = {},
): void {
  if (!projectFolder || projectFolder !== basename(projectFolder) || [".", ".."].includes(projectFolder)) {
    throw new Error("Use the exact project folder name, without its parent path or the memory subfolder.");
  }
  const directory = join(projectsDir, projectFolder, "memory");
  const id = storeId(directory);
  const release = acquireStoreSyncLock(id);
  if (!release) throw new Error("Another sync is using this project. Try again when it finishes.");
  try {
    const base = readProjectMemorySyncLedger();
    if (!base?.stores[id]) throw new Error("This project has no memory sync ledger entry.");
    // The whole project folder may be gone or be a link, while the projects root still exists.
    const folderGone = existsSync(projectsDir) && isGoneProjectFolder(dirname(directory));
    if (!folderGone && !isRemovedSource(directory)) {
      throw new Error("The memory folder still exists or its absence could not be confirmed.");
    }
    const stores = { ...base.stores };
    delete stores[id];
    writeProjectMemorySyncLedger({ ...base, stores }, undefined, { base });
  } finally {
    release();
  }
}

export interface ForgottenProjectMemoryStores {
  /** Current root: folders whose absence pauses cleanup. */
  missing: string[];
  /** Entries of other projects roots, only when asked for. */
  otherRoots: Array<{ folder: string; root?: string }>;
  /** Skipped because another sync holds them. */
  busy: string[];
}

type ForgetTarget = { id: string; folder: string; root?: string };

/** Gone folder or gone `memory`, for an entry this scan did not list (one saved through a link). */
function isMissingEntry(projectsDir: string, folder: string, entry: LedgerStore): boolean {
  const directory = join(projectsDir, folder, "memory");
  return !knownEmpty(entry) && (isGoneProjectFolder(dirname(directory)) || isRemovedSource(directory));
}

/** What a forget-all would drop, checked against the disk now. */
function forgettableStores(projectsDir: string, ledger: ProjectMemorySyncLedger, includeOtherRoots: boolean) {
  const inventory = scanProjectMemoryStores(projectsDir, ledger.stores);
  const scanned = new Map(inventory.stores.map((store) => [store.id, store]));
  const entries = Object.entries(ledger.stores);
  const isPresent = (id: string) => scanned.has(id) && !scanned.get(id)?.directoryMissing;
  const isOwn = ([id, entry]: [string, LedgerStore]) => isPresent(id) || isEntryOfRoot(projectsDir, id, entry);
  // A wrong projects root must not pass as a root with nothing to forget.
  if (!entries.some(isOwn)) throw new Error("No ledger entry belongs to this projects folder. Nothing was forgotten.");
  const missing: ForgetTarget[] = entries.filter(isOwn).flatMap(([id, entry]) => {
    const store = scanned.get(id);
    const folder = entry.projectFolder ?? (store && projectFolderName(store));
    if (!folder) return [];
    const gone = store ? store.directoryMissing : isMissingEntry(projectsDir, folder, entry);
    return gone ? [{ id, folder }] : [];
  });
  const others = includeOtherRoots ? entries.filter((item) => !isOwn(item)) : [];
  const otherRoots: ForgetTarget[] = others.flatMap(([id, { projectFolder, projectsRoot }]) =>
    projectFolder ? [{ id, folder: projectFolder, root: projectsRoot }] : [],
  );
  return { missing, otherRoots };
}

/** Lock the targets, report what will happen, then remove. Busy stores stay in the ledger. */
function removeLedgerStores(
  base: ProjectMemorySyncLedger,
  targets: ForgetTarget[],
  announce: (busy: Set<string>) => void,
): void {
  const stores = { ...base.stores };
  const releases: Array<() => void> = [];
  const busy = new Set<string>();
  try {
    for (const { id } of targets) {
      const release = acquireStoreSyncLock(id);
      if (!release) {
        busy.add(id);
        continue;
      }
      releases.push(release);
      delete stores[id];
    }
    announce(busy);
    if (releases.length > 0) writeProjectMemorySyncLedger({ ...base, stores }, undefined, { base });
  } finally {
    for (const release of releases) release();
  }
}

/**
 * Forget every missing store of this projects root at once; other roots only on
 * request. `beforeRemove` gets the exact list while nothing is removed yet.
 */
export function forgetAllMissingProjectMemoryStores({
  projectsDir = resolveClaudeProjectsDir(),
  dryRun = false,
  includeOtherRoots = false,
  beforeRemove,
}: Pick<ProjectMemorySyncOptions, "projectsDir" | "dryRun"> & {
  includeOtherRoots?: boolean;
  beforeRemove?: (list: ForgottenProjectMemoryStores) => void;
} = {}): ForgottenProjectMemoryStores {
  if (!existsSync(projectsDir)) throw new Error("The projects folder is not there. Nothing was forgotten.");
  const base = readProjectMemorySyncLedger();
  const { missing, otherRoots } =
    base && Object.keys(base.stores).length > 0
      ? forgettableStores(projectsDir, base, includeOtherRoots)
      : { missing: [], otherRoots: [] };
  const targets = [...missing, ...otherRoots];
  let result: ForgottenProjectMemoryStores = { missing: [], otherRoots: [], busy: [] };
  const announce = (held: Set<string>) => {
    const free = ({ id }: ForgetTarget) => !held.has(id);
    result = {
      missing: missing.filter(free).map(({ folder }) => folder),
      otherRoots: otherRoots.filter(free).map(({ folder, root }) => ({ folder, root })),
      busy: targets.filter(({ id }) => held.has(id)).map(({ folder }) => folder),
    };
    beforeRemove?.(result);
  };
  if (dryRun || !base) announce(new Set());
  else removeLedgerStores(base, targets, announce);
  return result;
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

/** Prefer a paragraph or heading break. Leave room for a short final line. */
function* notePieces(text: string) {
  const limit = 2000;
  const minimum = 100;
  let start = 0;
  while (text.length - start > limit) {
    let end = Math.min(start + limit, text.length - minimum);
    const window = text.slice(start, end + 1);
    const breaks = window.matchAll(/\n(?=\r?\n|#{1,6}[ \t])/gu);
    for (const match of breaks) {
      if (match.index >= minimum && match.index < window.length - 1) end = start + match.index + 1;
    }
    if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
    yield text.slice(start, end);
    start = end;
  }
  if (start < text.length) yield text.slice(start);
}

function needsConfirmation(store: ClaudeProjectMemoryStore, prior?: LedgerStore): boolean {
  return (
    store.directoryMissing === true ||
    !prior?.reconciled ||
    !prior.files ||
    prior.fingerprint !== store.fingerprint ||
    prior.fileCount !== ledgerFileCount(store)
  );
}

function cleanupDue(inventory: StoreInventory, entry?: LedgerStore): boolean {
  const retained = entry?.retainedRemovalFingerprint;
  return retained !== undefined && retained !== inventory.fingerprint;
}

function storesToSync(
  inventory: StoreInventory,
  ledger: ProjectMemorySyncLedger | undefined,
  force = false,
): ClaudeProjectMemoryStore[] {
  return inventory.stores.filter((store) => {
    const prior = ledger?.stores[store.id];
    return force || needsConfirmation(store, prior) || cleanupDue(inventory, prior);
  });
}

function waitsForCleanup(inventory: StoreInventory, store: ClaudeProjectMemoryStore, entry?: LedgerStore): boolean {
  return (
    (inventory.missingFolders.length > 0 || cleanupDue(inventory, entry)) &&
    entry?.retainedRemovalFingerprint !== undefined &&
    !needsConfirmation(store, entry)
  );
}

function projectMemorySyncStatus(
  inventory: StoreInventory,
  ledger: ProjectMemorySyncLedger | undefined,
  force = false,
): ProjectMemorySyncCheck {
  const { stores } = inventory;
  if (stores.length === 0) return { stores: 0, stale: 0, status: "none" };
  const stale = stores.filter((store) => force || needsConfirmation(store, ledger?.stores[store.id])).length;
  const { missingFolders } = inventory;
  const cleanupWaiting = stores.filter((store) => waitsForCleanup(inventory, store, ledger?.stores[store.id])).length;
  return {
    ...(missingFolders.length > 0 ? { missingFolders } : {}),
    ...(cleanupWaiting ? { cleanupWaiting } : {}),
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
  const ledger = options.ledger ?? readProjectMemorySyncLedger();
  return projectMemorySyncStatus(scanProjectMemoryStores(projectsDir, ledger?.stores), ledger, options.force);
}

/** A store seen but never confirmed. It stays stale, and a later move of it is noticed. */
function seenStore(store: ClaudeProjectMemoryStore): ProjectMemorySyncLedger["stores"][string] {
  return {
    fingerprint: "",
    fileCount: ledgerFileCount(store),
    lastSyncedAt: new Date(0).toISOString(),
    chunksStored: 0,
    projectFolder: projectFolderName(store),
    projectsRoot: projectsRootOf(store),
  };
}

/**
 * The entries this run starts from. A complete scan drops only this root's entries
 * that it no longer finds; another root's entries stay for when that root returns.
 */
function nextLedgerStores(
  inventory: StoreInventory,
  previous: ProjectMemorySyncLedger | undefined,
  projectsDir: string,
): ProjectMemorySyncLedger["stores"] {
  const present = new Set(inventory.stores.map((store) => store.id));
  const kept = Object.entries(previous?.stores ?? {}).filter(
    ([id, entry]) =>
      !inventory.complete ||
      present.has(id) ||
      !isStoreOfRoot(projectsDir, id, entry.projectFolder) ||
      !isEntryOfRoot(projectsDir, id, entry),
  );
  const stores = Object.fromEntries(kept);
  for (const store of inventory.stores) {
    const prior = stores[store.id];
    // Named even when unchanged, so entries from before this check are covered too.
    if (ledgerFileCount(store) > 0 && (!prior || knownEmpty(prior))) stores[store.id] = seenStore(store);
    else if (prior) stores[store.id] = { ...prior, ...ledgerIdentity(store, prior.fingerprint) };
  }
  return stores;
}

function noProjectStoresResult(): ProjectMemorySyncResult {
  return { stores: 0, synced: 0, skipped: 0, unchanged: 0, status: "none", results: [] };
}

function missingProjectDetails(store: ClaudeProjectMemoryStore) {
  return { detail: "directory-missing" as const, missingProjectFolder: projectFolderName(store) };
}

/** What a real run would delete from one store. Reads rows; writes nothing. */
async function previewStore(
  client: MemoryMcpClient | undefined,
  store: ClaudeProjectMemoryStore,
  prior: ProjectMemorySyncLedger["stores"][string] | undefined,
  inventory: StoreInventory,
): Promise<ProjectMemorySyncStoreResult> {
  const result = { slug: store.slug, files: store.fileCount, status: "would-sync" as const };
  const changed = changedFiles(store, prior);
  if (!client) return { ...result, detail: "daemon-unavailable" };
  try {
    const rows = await storeRows(client, store);
    const wouldDelete = changed.flatMap((name) =>
      likelyOldRows(readMemoryFile(store.directory, name) ?? "", rows.byFile.get(name) ?? []).map(
        (row) => `${name}: ${row.id}`,
      ),
    );
    wouldDelete.push(...previewRemovedRows(rows.removed, inventory));
    return {
      ...result,
      ...(store.directoryMissing ? missingProjectDetails(store) : {}),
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
  inventory: StoreInventory,
  ledger: ProjectMemorySyncLedger | undefined,
  force: boolean,
): Promise<ProjectMemorySyncResult> {
  const { stores } = inventory;
  const targets = new Set(storesToSync(inventory, ledger, force).map((store) => store.id));
  let candidate: MemoryMcpClient | undefined;
  try {
    if (targets.size > 0) candidate = createProjectMemoryClient(options, env);
  } catch (error) {
    if (!(error instanceof McpToolError)) throw error;
    const pending = stores.filter((store) => targets.has(store.id));
    return resultFromStoreResults(stores, combineStoreResults(stores, pending, pendingResults(pending, error.message)));
  }
  const client = candidate && (await initializeClient(candidate)) ? candidate : undefined;
  const results: ProjectMemorySyncStoreResult[] = [];
  for (const store of stores) {
    results.push(
      targets.has(store.id)
        ? await previewStore(client, store, ledger?.stores[store.id], inventory)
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

/** A previously capped store must confirm all files once, even if their metadata stayed the same. */
function changedFiles(
  store: ClaudeProjectMemoryStore,
  prior: ProjectMemorySyncLedger["stores"][string] | undefined,
): string[] {
  if (!prior?.reconciled && (prior?.fileCount ?? 0) > LEGACY_LEDGER_CAP) return store.filenames;
  return store.filenames.filter((name) => {
    const key = fingerprint([name]);
    return store.files[key] !== prior?.files?.[key];
  });
}

function storeRows(client: MemoryMcpClient, store: ClaudeProjectMemoryStore): Promise<StoreRows> {
  const tags = [PROJECT_MEMORY_TAG, projectMemorySourceTag(store)];
  return listStoreRows(client, store.directory, tags, store.filenames, store.directoryMissing);
}

interface SyncRun {
  nextStores: ProjectMemorySyncLedger["stores"];
  now: () => Date;
  inventory: StoreInventory;
  projectsDir: string;
  force: boolean;
}

type StoreOutcome = Pick<
  ProjectMemorySyncStoreResult,
  "chunksStored" | "deleted" | "notSure" | "unsaved" | "unsavedReasons"
>;

function readLinkedMemoryFile(directory: string, name: string): string | undefined {
  try {
    if (statSync(join(directory, name)).isFile()) return readMemoryFile(directory, name);
  } catch {
    // A dangling or unreadable link cannot rule out a live copy.
  }
  return undefined;
}

/** Every current file of every known store, or undefined when one cannot be read. */
function readKnownFiles(stores: ClaudeProjectMemoryStore[]): Array<{ path: string; text: string }> | undefined {
  const files: Array<{ path: string; text: string }> = [];
  for (const { directory, filenames, linkedFilenames } of stores) {
    const entries = [...filenames, ...linkedFilenames];
    const links = new Set(linkedFilenames);
    for (const name of entries) {
      const read = links.has(name) ? readLinkedMemoryFile : readMemoryFile;
      const text = read(directory, name);
      if (text === undefined) return undefined;
      files.push({ path: join(directory, name), text });
    }
  }
  return files;
}

function previewRemovedRows(removed: StoreRows["removed"], inventory: StoreInventory): string[] {
  if (removed.size === 0 || !inventory.complete) return [];
  const files = readKnownFiles(inventory.stores);
  if (!files) return [];
  const texts = files.map((file) => file.text);
  return [...removed].flatMap(([name, rows]) =>
    rows.filter((row) => !isRowStillUsed(row, texts)).map((row) => `${name}: ${row.id}`),
  );
}

interface FileCleanup {
  path: string;
  name: string;
  stale: FileRow[];
  removed?: true;
}

/** Split once, preserving the original text even when there is no word break. */
function splitHiddenPiece(text: string): string[] {
  const middle = text.length / 2;
  let cut = 0;
  for (const match of text.matchAll(/\s+/gu)) {
    const end = match.index + match[0].length;
    if (match.index && end < text.length && Math.abs(end - middle) < Math.abs(cut - middle)) cut = end;
  }
  if (!cut) {
    const chars = [...text.trim()];
    if (chars.length < 2) return [text];
    cut = text.length - text.trimStart().length + chars.slice(0, Math.ceil(chars.length / 2)).join("").length;
  }
  return [text.slice(0, cut), text.slice(cut)];
}

async function saveChangedFiles(
  client: MemoryMcpClient,
  store: ClaudeProjectMemoryStore,
  changed: string[],
  before: StoreRows,
  outcome: StoreOutcome,
) {
  const tags = [PROJECT_MEMORY_TAG, projectMemorySourceTag(store), projectMemoryLabelTag(store)];
  const sent = new Map<string, { text: string; pieces: Set<string> }>();
  const duplicates: Array<(missing: Set<string>, rows: StoreRows) => Promise<void>> = [];
  const hidden = new Map<string, string[]>();
  const refused = new Set<string>();
  for (const name of changed) {
    const text = readMemoryFile(store.directory, name);
    if (text === undefined) continue;
    const pieces = new Set<string>();
    const keys: string[] = [];
    sent.set(name, { text, pieces });
    const source = resolve(store.directory, name);
    let position = 0;
    async function save(piece: string, retry = false) {
      const key = memoryPieceKey(piece);
      if (!key) return;
      pieces.add(key);
      const id = await client.memoryStore(piece, tags, projectMemorySourceTag(store), {
        source,
        position: position++,
        onExact: () => {
          refused.add(key);
          if (!retry) duplicates.push((missing, rows) => retryHidden(piece, key, missing, rows));
        },
      });
      if (id) outcome.chunksStored = (outcome.chunksStored ?? 0) + 1;
      else if (retry) refused.add(key);
    }
    async function retryHidden(piece: string, key: string, missing: Set<string>, rows: StoreRows) {
      if (!missing.has(key)) return;
      const parts = splitHiddenPiece(piece);
      hidden.set(name, keys);
      keys.push(...parts.map(memoryPieceKey));
      if (parts.length < 2 || !pieces.delete(key)) return;
      for (const part of parts) {
        const partKey = memoryPieceKey(part);
        if (rows.byFile.get(name)?.some((row) => memoryPieceKey(row.content) === partKey)) pieces.add(partKey);
        else await save(part, true);
      }
    }
    for (const piece of notePieces(text)) await save(piece);
  }
  let after = changed.length > 0 ? await storeRows(client, store) : before;
  let copies = await verifyOtherCopies(client, after, refused);
  for (const retry of duplicates) await retry(copies.missing, after);
  if (hidden.size) {
    after = await storeRows(client, store);
    copies = await verifyOtherCopies(client, after, refused);
    for (const [name, keys] of hidden) {
      if (!keys.some((key) => copies.missing.has(key))) hidden.delete(name);
    }
  }
  return { sent, refused, after, verified: copies.verified, hidden };
}

/** A duplicate reply is not proof. Look outside this store only for missing copies. */
async function verifyOtherCopies(client: MemoryMcpClient, after: StoreRows, refused: Set<string>) {
  const missing = new Set(refused);
  const verified = new Set<string>();
  if (!missing.size) return { verified, missing };
  for (const rows of [...after.byFile.values(), ...after.removed.values()]) {
    for (const row of rows) missing.delete(memoryPieceKey(row.content));
  }
  if (missing.size) {
    for (const row of await client.tagMatch([PROJECT_MEMORY_TAG], true)) {
      const key = memoryPieceKey(row.content);
      if (missing.has(key) && row.tags.includes(PROJECT_MEMORY_TAG)) verified.add(key);
    }
  }
  for (const key of verified) missing.delete(key);
  return { verified, missing };
}

function pendingReason(original: string | undefined, current: string | undefined, hidden: boolean) {
  if (original === undefined || current === undefined) return "could not read file";
  if (original !== current) return "file changed during sync";
  if (!current.trim()) return "blank file, old rows kept";
  if (hidden) return "Only an older, replaced copy was found. Edit the note and run agentbrew memory sync-projects.";
  return "could not confirm saved text";
}

/** A row first seen after the save may belong to another writer. Recheck it on a later pass. */
function hasUnexpectedRow(before: FileRow[], after: FileRow[], pieces: Set<string>): boolean {
  const known = new Set(before.map((row) => row.id));
  return after.some(
    (row) => !known.has(row.id) && !pieces.has(memoryPieceKey(row.content)) && !isRowStillUsed(row, [...pieces]),
  );
}

function recordUnconfirmedFiles(outcome: StoreOutcome, after: StoreRows, reasons: Map<string, string>): void {
  const notSure = after.notSure + reasons.size;
  if (notSure > 0) outcome.notSure = notSure;
  if (reasons.size) {
    outcome.unsaved = [...reasons.keys()];
    outcome.unsavedReasons = Object.fromEntries(reasons);
  }
}

/** Save first. A removed source needs no replacement, but its row may still serve another file. */
async function replaceOldVersions(
  client: MemoryMcpClient,
  store: ClaudeProjectMemoryStore,
  run: SyncRun,
  outcome: StoreOutcome,
): Promise<string[]> {
  const prior = run.nextStores[store.id];
  const changed = changedFiles(store, run.force ? undefined : prior);
  const before = await storeRows(client, store);
  const { sent, refused, after, verified, hidden } = await saveChangedFiles(client, store, changed, before, outcome);
  const plans: FileCleanup[] = [];
  const retry: string[] = [];
  const reasons = new Map<string, string>();
  for (const name of changed) {
    const text = readMemoryFile(store.directory, name);
    const file = sent.get(name);
    const previous = before.byFile.get(name) ?? [];
    const current = after.byFile.get(name) ?? [];
    if (file && hasUnexpectedRow(previous, current, file.pieces)) retry.push(name);
    const shared = [...after.byFile, ...after.removed].flatMap(([other, rows]) => (other === name ? [] : rows));
    const stale =
      file && file.text === text
        ? safeOldRows(file.pieces, previous, current, shared, { refused, verified })
        : undefined;
    if (stale) plans.push({ path: join(store.directory, name), name, stale });
    else reasons.set(name, pendingReason(file?.text, text, hidden.has(name)));
  }
  recordUnconfirmedFiles(outcome, after, reasons);
  for (const [name, stale] of before.removed) {
    plans.push({ path: join(store.directory, name), name, stale, removed: true });
  }
  return retry.concat(await deleteUnusedRows(client, plans, run, outcome));
}

function hasStableInventory({ inventory, projectsDir, nextStores }: SyncRun): boolean {
  const current = scanProjectMemoryStores(projectsDir, nextStores);
  return current.complete && current.fingerprint === inventory.fingerprint;
}

function sourceStillRemoved(path: string, source: string): boolean {
  return isRemovedSource(path) && (source === path || isRemovedSource(source));
}

/** Delete a row only if the file tree is stable and no other file still uses it. */
async function deleteUnusedRows(
  client: MemoryMcpClient,
  plans: FileCleanup[],
  run: SyncRun,
  outcome: StoreOutcome,
): Promise<string[]> {
  const candidates = plans.filter((plan) => plan.stale.length > 0);
  if (candidates.length === 0) return [];

  // The new pieces are confirmed. Reuse retained file names to retry cleanup on a tree change.
  if (run.inventory.missingFolders.length) return candidates.map((plan) => plan.name);
  const files = run.inventory.complete ? readKnownFiles(run.inventory.stores) : undefined;
  if (!files || !hasStableInventory(run)) {
    outcome.unsaved = [...new Set([...(outcome.unsaved ?? []), ...candidates.map((plan) => plan.name)])];
    return [];
  }

  const retained: string[] = [];
  for (const plan of candidates) {
    const others = files.filter((file) => file.path !== plan.path).map((file) => file.text);
    if (await deleteFileRows(client, plan, others, run, outcome)) retained.push(plan.name);
  }
  return retained;
}

async function deleteFileRows(
  client: MemoryMcpClient,
  { path, name, stale, removed }: FileCleanup,
  others: string[],
  run: SyncRun,
  outcome: StoreOutcome,
): Promise<boolean> {
  let retained = false;
  for (const row of stale) {
    if (isRowStillUsed(row, others)) {
      retained = true;
      continue;
    }
    // A store can appear while the previous delete is in flight.
    if ((removed && !sourceStillRemoved(path, row.source)) || !hasStableInventory(run)) {
      outcome.unsaved = [...new Set([...(outcome.unsaved ?? []), name])];
      break;
    }
    if (await client.memoryDelete(row.id)) outcome.deleted = (outcome.deleted ?? 0) + 1;
  }
  return retained;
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
  run: SyncRun,
): Promise<ProjectMemorySyncStoreResult> {
  const { nextStores, now, inventory } = run;
  const base = { slug: store.slug, files: store.fileCount };
  const outcome: StoreOutcome = {};
  let retained: string[];
  try {
    if (store.directoryMissing) {
      const { notSure } = await storeRows(client, store);
      return { ...base, status: "skipped", ...missingProjectDetails(store), notSure };
    }
    retained = await replaceOldVersions(client, store, run, outcome);
  } catch (error) {
    if (!store.directoryMissing && nextStores[store.id]?.retainedRemovalFingerprint !== undefined) {
      nextStores[store.id] = seenStore(store);
    }
    return { ...base, ...outcome, status: "skipped", ...failureDetail(error) };
  }
  if (outcome.unsaved) {
    // A failed retry invalidates earlier confirmation even when the file metadata did not change.
    const prior = nextStores[store.id];
    if (prior?.retainedRemovalFingerprint !== undefined || !needsConfirmation(store, prior)) {
      nextStores[store.id] = seenStore(store);
    }
    return { ...base, ...outcome, status: "skipped", detail: "not-saved" };
  }
  // Keep the store current, but revisit these files when the last other copy may have changed.
  const files = { ...store.files };
  for (const name of retained) delete files[fingerprint([name])];
  nextStores[store.id] = {
    fingerprint: store.fingerprint,
    fileCount: ledgerFileCount(store),
    files,
    reconciled: true,
    ...ledgerIdentity(store, store.fingerprint),
    ...(retained.length > 0 ? { retainedRemovalFingerprint: inventory.fingerprint } : {}),
    lastSyncedAt: now().toISOString(),
    chunksStored: outcome.chunksStored ?? 0,
  };
  return { ...base, ...outcome, status: "synced" };
}

function pendingResults(stores: ClaudeProjectMemoryStore[], message?: string): ProjectMemorySyncStoreResult[] {
  return stores.map((store) => {
    const base = { slug: store.slug, files: store.fileCount, status: "skipped" as const };
    if (store.directoryMissing) return { ...base, ...missingProjectDetails(store) };
    const error = message;
    message = undefined;
    return { ...base, detail: "tool-error", error };
  });
}

async function saveStores(
  client: MemoryMcpClient,
  stores: ClaudeProjectMemoryStore[],
  run: SyncRun,
): Promise<ProjectMemorySyncStoreResult[]> {
  const results: ProjectMemorySyncStoreResult[] = [];
  const reported = new Set<string>();
  for (const store of stores) {
    const result = await syncStore(client, store, run);
    results.push(result);
    if (!result.error) continue;
    if (/method not found|unknown tool|tool not available over this transport/i.test(result.error)) {
      results.push(...pendingResults(stores.slice(results.length)));
      break;
    }
    if (reported.has(result.error)) delete result.error;
    else reported.add(result.error);
  }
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

/** Include saved stores that did not need another write on this run. */
function reportCleanup(
  inventory: StoreInventory,
  nextStores: ProjectMemorySyncLedger["stores"],
  results: ProjectMemorySyncStoreResult[],
): ProjectMemorySyncResult {
  const { stores } = inventory;
  let cleanupWaiting = 0;
  for (const [index, result] of results.entries()) {
    const store = stores[index];
    if (store.directoryMissing) result.missingProjectFolder = projectFolderName(store);
    if (waitsForCleanup(inventory, store, nextStores[store.id])) {
      result.cleanupWaiting = true;
      cleanupWaiting++;
    }
  }
  const result = resultFromStoreResults(stores, results);
  if (cleanupWaiting) result.cleanupWaiting = cleanupWaiting;
  return result;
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

/** An entry that does not protect its project yet: new, marked empty, or without a folder name. */
function gainsProtection(
  known: ProjectMemorySyncLedger["stores"][string] | undefined,
  next: ProjectMemorySyncLedger["stores"][string],
): boolean {
  if (!known) return true;
  return (knownEmpty(known) && !knownEmpty(next)) || (!known.projectFolder && Boolean(next.projectFolder));
}

/**
 * Before the first service call, record what protects a project from now on.
 * A run stopped later still leaves it known, so a move pauses cleanup.
 */
function recordProtectedStores(
  previous: ProjectMemorySyncLedger | undefined,
  nextStores: ProjectMemorySyncLedger["stores"],
  now: () => Date,
  writeLedger: (ledger: ProjectMemorySyncLedger) => void,
): void {
  const changed = Object.entries(nextStores).filter(([id, next]) => gainsProtection(previous?.stores[id], next));
  if (changed.length === 0) return;
  try {
    writeLedger({
      version: 1,
      status: "degraded",
      ...previous,
      lastAttemptedAt: now().toISOString(),
      stores: { ...previous?.stores, ...Object.fromEntries(changed) },
    });
  } catch {
    // Advisory, like the final write: a disk failure must not stop the sync.
  }
}

function createProjectMemoryClient(options: ProjectMemorySyncOptions, env: NodeJS.ProcessEnv): MemoryMcpClient {
  const url = resolveMcpUrl(env);
  const local = (address: string) => isLoopbackHost(URL.parse(address)?.hostname ?? "");
  const remote = () =>
    new McpToolError("memory_store", "Project notes are saved only to a memory service on this machine.");
  if (!local(url)) throw remote();
  const createClient = options.createClient ?? createFetchMemoryMcpClient;
  const client = options.client ?? createClient({ url, timeoutMs: resolveSyncTimeoutMs(env) });
  if (client.endpoint && !local(client.endpoint)) throw remote();
  return client;
}

async function syncStoreResults(
  options: ProjectMemorySyncOptions,
  env: NodeJS.ProcessEnv,
  stores: ClaudeProjectMemoryStore[],
  run: SyncRun,
): Promise<ProjectMemorySyncStoreResult[]> {
  try {
    const client = createProjectMemoryClient(options, env);
    if (!(await initializeClient(client))) return unavailableResults(stores);
    if (stores.some((store) => changedFiles(store, run.force ? undefined : run.nextStores[store.id]).length > 0)) {
      await client.requireMemoryStore();
    }
    return await saveStores(client, stores, run);
  } catch (error) {
    return error instanceof McpToolError ? pendingResults(stores, error.message) : unavailableResults(stores);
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
 * Reconcile Claude project-memory stores with the managed shared MCP.
 * This intentionally degrades instead of throwing: Ship It, the daily
 * LaunchAgent, and the SessionEnd hook must never be blocked by memory health.
 */
export async function syncClaudeProjectMemories(
  options: ProjectMemorySyncOptions = {},
): Promise<ProjectMemorySyncResult> {
  const env = options.env ?? process.env;
  const projectsDir = options.projectsDir ?? resolveClaudeProjectsDir(env);
  const readLedger = () => options.ledger ?? readProjectMemorySyncLedger();
  const ledger = readLedger();
  const inventory = scanProjectMemoryStores(projectsDir, ledger?.stores);
  const { stores } = inventory;
  if (stores.length === 0) return noProjectStoresResult();

  const now = options.now ?? (() => new Date());
  const force = options.force ?? false;
  if (options.dryRun) return dryRunResult(options, env, inventory, ledger, force);

  const targets = storesToSync(inventory, ledger, force);
  const locks = lockStores(targets);
  try {
    // Read again under the locks: a run that just finished has newer evidence.
    const previous = readLedger();
    const nextStores = nextLedgerStores(inventory, previous, projectsDir);
    const { locked, busy } = locks;
    // The default writer merges under a lock with what other runs wrote since
    // `previous` was read, so concurrent runs keep each other's stores.
    const writeLedger =
      options.writeLedger ??
      ((ledger: ProjectMemorySyncLedger) => writeProjectMemorySyncLedger(ledger, undefined, { base: previous }));
    recordProtectedStores(previous, nextStores, now, writeLedger);
    const synced =
      locked.length > 0
        ? await syncStoreResults(options, env, locked, { nextStores, now, inventory, projectsDir, force })
        : [];
    const skippedAsBusy = targets.filter((store) => !locked.includes(store));
    const results = combineStoreResults(stores, [...locked, ...skippedAsBusy], [...synced, ...busy]);
    const result = reportCleanup(inventory, nextStores, results);
    writeSyncEvidence(result, previous, nextStores, now, writeLedger);
    return result;
  } finally {
    locks.release();
  }
}

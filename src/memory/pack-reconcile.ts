import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireMemoryDbLock, MEMORY_DB_BUSY } from "./db-guard.js";
import { McpToolError, type MemoryMcpClient, MemoryStoreSimilarError } from "./mcp-client.js";
import {
  filterSupersededTags,
  loadMemoryPackFromDir,
  type MemoryPackRecord,
  type ParsedMemoryPack,
  packTagsForRecord,
} from "./pack-contract.js";
import {
  deletePackLedger,
  listInstalledPackLedgers,
  type PackInstallLedger,
  type PackLedgerRecordState,
  readPackLedger,
  writePackLedger,
} from "./pack-ledger.js";

export interface DiscoveredPack {
  id: string;
  path: string;
  title: string;
  version: string;
  privacy: string;
  installed: boolean;
}

export interface PackReconcileAction {
  key: string;
  action: "store" | "update" | "noop" | "delete" | "skip";
  memoryId?: string;
  /** Set on "skip": upstream refused the record as similar to this memory. */
  similarTo?: string;
}

export interface PackReconcileResult {
  packId: string;
  actions: PackReconcileAction[];
  applied: boolean;
}

type PackMemoryRow = { id: string; content: string; tags: string[] };

export function contentFingerprint(content: string, tags: string[]): string {
  const hash = createHash("sha256")
    .update(JSON.stringify({ content, tags: [...tags].sort() }))
    .digest("hex");
  return `sha256:${hash}`;
}

export function recordTags(pack: ParsedMemoryPack, record: MemoryPackRecord): string[] {
  return [...new Set([...record.tags, ...packTagsForRecord(pack.manifest.id, pack.manifest.version, record.key)])];
}

function reconcileTags(
  sourceTags: string[],
  packedFingerprint: string,
  remote: { id: string; tags: string[] } | undefined,
  previous: PackLedgerRecordState | undefined,
): string[] {
  if (!remote || previous?.memoryId !== remote.id) return sourceTags;
  const priorTags = previous.sourceTags;
  // An older ledger can identify the prior pack tags when the packed content and tags still match.
  const previousSource =
    Array.isArray(priorTags) && priorTags.every((tag) => typeof tag === "string")
      ? priorTags
      : previous.contentFingerprint === packedFingerprint
        ? sourceTags
        : undefined;
  if (!previousSource) return sourceTags;
  const retained = filterSupersededTags(remote.tags).filter(
    (tag) => !tag.startsWith("pack:") && !previousSource.includes(tag),
  );
  return [...new Set([...sourceTags, ...retained])];
}

export function planPackReconcile(
  pack: ParsedMemoryPack,
  existingByKey: Map<string, PackMemoryRow>,
  ledger?: PackInstallLedger,
): PackReconcileAction[] {
  const actions: PackReconcileAction[] = [];
  for (const record of pack.records) {
    const tags = recordTags(pack, record);
    const fp = contentFingerprint(record.content, tags);
    const ledgerState = ledger?.records[record.key];
    // Update only a row that carries this record's pack tags. A ledger ID
    // alone can point at a user memory (an older client adopted similar
    // memories), so store again instead; memoryStore adopts exact matches.
    const remote = existingByKey.get(record.key);

    if (!remote) {
      actions.push({ key: record.key, action: "store" });
      continue;
    }

    const remoteTags = filterSupersededTags(remote.tags).sort();
    const desiredTags = reconcileTags(tags, fp, remote, ledgerState).sort();
    const sameBody =
      remote.content === record.content &&
      remoteTags.length === desiredTags.length &&
      remoteTags.every((tag, index) => tag === desiredTags[index]) &&
      ledgerState?.sourceFingerprint === record.sourceFingerprint;

    if (sameBody && ledgerState?.memoryId === remote.id) {
      actions.push({ key: record.key, action: "noop", memoryId: remote.id });
      continue;
    }

    actions.push({ key: record.key, action: "update", memoryId: remote.id });
  }
  // Prune what the new version dropped. Delete only rows that carry this
  // pack's tags; a ledger-only key can point at a user memory, so it only
  // loses its ledger entry.
  const packKeys = new Set(pack.records.map((record) => record.key));
  for (const [key, remote] of existingByKey) {
    if (!packKeys.has(key)) actions.push({ key, action: "delete", memoryId: remote.id });
  }
  for (const key of Object.keys(ledger?.records ?? {})) {
    if (!packKeys.has(key) && !existingByKey.has(key)) actions.push({ key, action: "delete" });
  }
  return actions;
}

function indexExistingByRecordTag(rows: PackMemoryRow[], packId: string): Map<string, PackMemoryRow> {
  const map = new Map<string, PackMemoryRow>();
  for (const row of rows) {
    const tags = filterSupersededTags(row.tags);
    const recordTag = tags.find((t) => t.startsWith("pack:record:"));
    const idTag = tags.find((t) => t === `pack:id:${packId}`);
    if (!recordTag || !idTag) continue;
    const key = recordTag.slice("pack:record:".length);
    map.set(key, { id: row.id, content: row.content, tags });
  }
  return map;
}

function buildPackLedgerRecord(
  memoryId: string,
  record: MemoryPackRecord,
  contentFingerprint: string,
): PackLedgerRecordState {
  return {
    memoryId,
    revision: record.revision,
    sourceFingerprint: record.sourceFingerprint,
    contentFingerprint,
    sourceTags: record.tags,
  };
}

function isMemoryNotFound(error: unknown): boolean {
  return error instanceof McpToolError && /^\s*Error:\s*Memory not found\b/i.test(error.toolText);
}

async function storePackRecord(
  client: MemoryMcpClient,
  record: MemoryPackRecord,
  tags: string[],
  fingerprint: string,
): Promise<PackLedgerRecordState | MemoryStoreSimilarError> {
  let memoryId: string | undefined;
  try {
    memoryId = await client.memoryStore(record.content, tags, record.conversationId);
  } catch (error) {
    if (error instanceof MemoryStoreSimilarError) return error;
    throw error;
  }
  if (!memoryId) throw new Error(`memory_store failed for ${record.key}`);
  return buildPackLedgerRecord(memoryId, record, fingerprint);
}

async function updatePackRecord(
  client: MemoryMcpClient,
  record: MemoryPackRecord,
  action: PackReconcileAction,
  tags: { source: string[]; desired: string[] },
  fingerprint: string,
): Promise<PackLedgerRecordState | MemoryStoreSimilarError | undefined> {
  if (!action.memoryId) return undefined;
  // Pack reconciliation repairs pack metadata in place so an existing local
  // memory keeps its identity and is not hidden behind a superseded row.
  let memoryId: string | undefined;
  try {
    memoryId = await client.memoryUpdate(action.memoryId, record.content, tags.desired, { versioned: false });
  } catch (error) {
    // The user deleted the row after the list read it: store the record again
    // and report the action as a store.
    if (!isMemoryNotFound(error)) throw error;
    action.action = "store";
    delete action.memoryId;
    return storePackRecord(client, record, tags.source, fingerprint);
  }
  if (!memoryId) throw new Error(`memory_update failed for ${record.key}`);
  return buildPackLedgerRecord(memoryId, record, fingerprint);
}

async function applyPackRecordAction(
  client: MemoryMcpClient,
  record: MemoryPackRecord,
  action: PackReconcileAction,
  tags: { source: string[]; desired: string[] },
  fingerprint: string,
): Promise<PackLedgerRecordState | MemoryStoreSimilarError | undefined> {
  if (action.action === "store") return storePackRecord(client, record, tags.source, fingerprint);
  if (action.action === "update") return updatePackRecord(client, record, action, tags, fingerprint);
  if (action.action === "noop" && action.memoryId) {
    return buildPackLedgerRecord(action.memoryId, record, fingerprint);
  }
  return undefined;
}

export async function fetchPackExistingRows(client: MemoryMcpClient, packId: string): Promise<PackMemoryRow[]> {
  const rows = await client.tagMatch([`pack:id:${packId}`], true);
  return rows.map((row) => ({ id: row.id, content: row.content, tags: row.tags }));
}

async function applyPackRecordActions(
  client: MemoryMcpClient,
  pack: ParsedMemoryPack,
  actions: PackReconcileAction[],
  ledger: PackInstallLedger | undefined,
  existingByKey: Map<string, PackMemoryRow>,
): Promise<{ records: Record<string, PackLedgerRecordState>; actions: PackReconcileAction[] }> {
  const nextRecords: Record<string, PackLedgerRecordState> = { ...(ledger?.records ?? {}) };
  const applied: PackReconcileAction[] = [];
  for (const action of actions) {
    if (action.action === "delete") {
      // memoryDelete returns false for a row that is already gone and throws
      // on a real failure, which keeps the old ledger for the next update.
      if (action.memoryId) await client.memoryDelete(action.memoryId);
      delete nextRecords[action.key];
      applied.push(action);
      continue;
    }
    const record = pack.records.find((r) => r.key === action.key);
    if (!record) {
      applied.push(action);
      continue;
    }
    const tags = recordTags(pack, record);
    const fp = contentFingerprint(record.content, tags);
    const desired = reconcileTags(tags, fp, existingByKey.get(action.key), ledger?.records[action.key]);
    const nextState = await applyPackRecordAction(client, record, action, { source: tags, desired }, fp);
    if (nextState instanceof MemoryStoreSimilarError) {
      // Not stored: never map the record to the similar memory in the ledger.
      delete nextRecords[record.key];
      applied.push({ key: record.key, action: "skip", similarTo: nextState.similarTo });
      continue;
    }
    if (nextState) nextRecords[record.key] = nextState;
    applied.push(action);
  }
  return { records: nextRecords, actions: applied };
}

/** Keeps an install and an uninstall of a pack from changing its rows at the same time. */
async function withStoreLock<T>(work: () => Promise<T>): Promise<T> {
  const release = acquireMemoryDbLock();
  if (!release) throw new Error(MEMORY_DB_BUSY);
  try {
    return await work();
  } finally {
    release();
  }
}

type ReconcileOptions = { dryRun?: boolean; ledger?: PackInstallLedger };

export async function reconcileInstalledPack(
  client: MemoryMcpClient,
  packDir: string,
  options: ReconcileOptions = {},
): Promise<PackReconcileResult> {
  const reconcile = () => reconcilePack(client, packDir, options);
  return options.dryRun ? reconcile() : withStoreLock(reconcile);
}

async function reconcilePack(
  client: MemoryMcpClient,
  packDir: string,
  options: ReconcileOptions,
): Promise<PackReconcileResult> {
  const pack = loadMemoryPackFromDir(packDir);
  const ledger = options.ledger ?? readPackLedger(pack.manifest.id);
  if (ledger && ledger.packId !== pack.manifest.id) {
    throw new Error(`Expected installed pack ${ledger.packId}, found ${pack.manifest.id}. Restore the original pack.`);
  }
  const existingRows = await fetchPackExistingRows(client, pack.manifest.id);
  const existingByKey = indexExistingByRecordTag(existingRows, pack.manifest.id);
  const actions = planPackReconcile(pack, existingByKey, ledger);

  if (options.dryRun) {
    return { packId: pack.manifest.id, actions, applied: false };
  }

  const { records: nextRecords, actions: appliedActions } = await applyPackRecordActions(
    client,
    pack,
    actions,
    ledger,
    existingByKey,
  );

  writePackLedger({
    packId: pack.manifest.id,
    version: pack.manifest.version,
    fingerprint: pack.manifest.fingerprint,
    packPath: pack.rootDir,
    installedAt: ledger?.installedAt ?? new Date().toISOString(),
    records: nextRecords,
  });

  return { packId: pack.manifest.id, actions: appliedActions, applied: true };
}

export async function reconcileAllInstalledPacks(client: MemoryMcpClient): Promise<PackReconcileResult[]> {
  if (listInstalledPackLedgers().length === 0) return [];
  return withStoreLock(async () => {
    const results: PackReconcileResult[] = [];
    // Listed again under the lock: an uninstall may have removed one.
    for (const ledger of listInstalledPackLedgers()) {
      if (!existsSync(ledger.packPath)) continue;
      results.push(await reconcileInstalledPack(client, ledger.packPath, { ledger }));
    }
    return results;
  });
}

export function discoverPacks(searchPaths: string[]): DiscoveredPack[] {
  const discovered: DiscoveredPack[] = [];
  const seen = new Set<string>();
  for (const rawPath of searchPaths) {
    const dir = resolve(rawPath);
    const manifestPath = join(dir, "pack.yaml");
    if (!existsSync(manifestPath)) continue;
    let pack: ReturnType<typeof loadMemoryPackFromDir>;
    try {
      pack = loadMemoryPackFromDir(dir);
    } catch {
      continue; // skip invalid pack dirs
    }
    if (seen.has(pack.manifest.id)) continue;
    seen.add(pack.manifest.id);
    discovered.push({
      id: pack.manifest.id,
      path: dir,
      title: pack.manifest.title,
      version: pack.manifest.version,
      privacy: pack.manifest.privacy,
      // Outside the try: a ledger that does not parse must surface, not hide the pack.
      installed: readPackLedger(pack.manifest.id) !== undefined,
    });
  }
  return discovered;
}

export async function uninstallPack(
  client: MemoryMcpClient,
  packId: string,
  options: { confirm?: boolean; dryRun?: boolean } = {},
): Promise<{ deleted: number; dryRun: boolean }> {
  // A ledger that does not parse stops the command here, before any row is deleted.
  readPackLedger(packId);
  const remove = () => removePackRows(client, packId, options);
  return options.dryRun || !options.confirm ? remove() : withStoreLock(remove);
}

async function removePackRows(
  client: MemoryMcpClient,
  packId: string,
  options: { confirm?: boolean; dryRun?: boolean },
): Promise<{ deleted: number; dryRun: boolean }> {
  // The ledger is written last, so an install that stopped halfway has rows and no ledger (#3063).
  const rows = await fetchPackExistingRows(client, packId);
  const toDelete = rows.filter((row) => {
    const tags = filterSupersededTags(row.tags);
    return tags.includes(`pack:id:${packId}`) && tags.some((t) => t.startsWith("pack:record:"));
  });

  if (options.dryRun || !options.confirm) {
    return { deleted: toDelete.length, dryRun: true };
  }

  let deleted = 0;
  for (const row of toDelete) {
    const ok = await client.memoryDelete(row.id);
    if (ok) deleted++;
  }
  const remaining = await fetchPackExistingRows(client, packId);
  if (remaining.some((row) => row.tags.includes(`pack:id:${packId}`))) {
    throw new Error(`Pack-tagged rows remain for ${packId}. Kept the install ledger for retry.`);
  }
  deletePackLedger(packId);
  return { deleted, dryRun: false };
}

export function resolvePackDir(packId: string, searchPaths: string[]): string | undefined {
  return discoverPacks(searchPaths).find((p) => p.id === packId)?.path;
}

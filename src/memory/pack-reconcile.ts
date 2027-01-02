import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { acquireMemoryDbLock, MEMORY_DB_BUSY } from "./db-guard.js";
import { McpToolError, type MemoryMcpClient, MemoryStoreSimilarError } from "./mcp-client.js";
import {
  assertPackTagLimit,
  filterSupersededTags,
  loadMemoryPackFromDir,
  type MemoryPackRecord,
  normalizePackSourceTag,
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
  const sourceTags = record.tags.map(normalizePackSourceTag).filter(Boolean);
  return [...new Set([...sourceTags, ...packTagsForRecord(pack.manifest.id, pack.manifest.version, record.key)])];
}

function tagsMatch(left: string[], right: string[]): boolean {
  return left.length === right.length && right.every((tag) => left.includes(tag));
}

function reconcileTags(
  sourceTags: string[],
  packedFingerprint: string,
  record: MemoryPackRecord,
  remote: PackMemoryRow | undefined,
  previous: PackLedgerRecordState | undefined,
): string[] {
  // A versioned write may have completed before verification and ledger write.
  // A current, owned row with the intended body can carry the same user tags.
  if (!remote || !previous || (previous.memoryId !== remote.id && remote.content !== record.content)) {
    return sourceTags;
  }
  const priorTags = previous.sourceTags;
  // An older ledger can identify the prior pack tags when the packed content and tags still match.
  const previousSource =
    Array.isArray(priorTags) && priorTags.every((tag) => typeof tag === "string")
      ? priorTags.map(normalizePackSourceTag)
      : previous.contentFingerprint === packedFingerprint ||
          previous.contentFingerprint ===
            contentFingerprint(record.content, [
              ...new Set([...record.tags, ...sourceTags.filter((tag) => tag.startsWith("pack:"))]),
            ])
        ? sourceTags
        : undefined;
  if (!previousSource) return sourceTags;
  const retained = filterSupersededTags(remote.tags.map(normalizePackSourceTag)).filter(
    (tag) => tag && !tag.startsWith("pack:") && !previousSource.includes(tag),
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
    const desiredTags = reconcileTags(tags, fp, record, remote, ledgerState);
    assertPackTagLimit(desiredTags, record.key);

    if (!remote) {
      actions.push({ key: record.key, action: "store" });
      continue;
    }

    const remoteTags = filterSupersededTags(remote.tags);
    const sameBody =
      remote.content === record.content &&
      tagsMatch(remoteTags, desiredTags) &&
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

function ownedRecordKey(row: Pick<PackMemoryRow, "tags">, packId: string): string | undefined {
  const idTag = `pack:id:${packId}`;
  if (!row.tags.includes(idTag)) return undefined;
  const recordPrefix = "pack:record:";
  const idTags = row.tags.filter((tag) => tag.startsWith("pack:id:"));
  const recordTags = row.tags.filter((tag) => tag.startsWith(recordPrefix));
  if (idTags.length !== 1 || recordTags.length > 1) {
    throw new Error(`Ambiguous pack ownership for ${packId}. Kept the record and install ledger.`);
  }
  return recordTags[0]?.slice(recordPrefix.length);
}

function indexExistingByRecordTag(rows: PackMemoryRow[], packId: string): Map<string, PackMemoryRow> {
  const map = new Map<string, PackMemoryRow>();
  for (const row of rows) {
    const key = ownedRecordKey(row, packId);
    if (!key || row.tags.length !== filterSupersededTags(row.tags).length) continue;
    if (map.has(key)) throw new Error(`Ambiguous pack ownership for ${packId}/${key}: multiple current rows.`);
    map.set(key, row);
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
    sourceTags: record.tags.map(normalizePackSourceTag).filter(Boolean),
  };
}

function isMemoryNotFound(error: unknown): boolean {
  return (
    error instanceof McpToolError &&
    /^\s*(?:Error:\s*Memory not found\b|Failed versioned update:\s*Memory [a-f0-9]+ not found\b)/i.test(error.toolText)
  );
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

type PackRecordWrite = {
  record: MemoryPackRecord;
  action: PackReconcileAction;
  sourceTags: string[];
  desiredTags: string[];
  fingerprint: string;
};

async function applyPackRecordAction(
  client: MemoryMcpClient,
  packId: string,
  { record, action, sourceTags, desiredTags, fingerprint }: PackRecordWrite,
  remote: PackMemoryRow | undefined,
  rememberPredecessor: (id: string) => void,
): Promise<PackLedgerRecordState | MemoryStoreSimilarError | undefined> {
  if (action.action === "store") return storePackRecord(client, record, sourceTags, fingerprint);
  if (!remote) return undefined;
  const versioned = remote.content !== record.content;
  if (action.action === "noop" || (!versioned && tagsMatch(remote.tags, desiredTags))) {
    return buildPackLedgerRecord(remote.id, record, fingerprint);
  }
  if (versioned) rememberPredecessor(remote.id);
  let memoryId: string | undefined;
  try {
    memoryId = await client.memoryUpdate(remote.id, record.content, desiredTags, { versioned });
  } catch (error) {
    // The user deleted the row after the list read it: store the record again
    // and report the action as a store.
    if (!isMemoryNotFound(error)) throw error;
    action.action = "store";
    delete action.memoryId;
    return storePackRecord(client, record, sourceTags, fingerprint);
  }
  if (!memoryId) throw new Error(`memory_update failed for ${record.key}`);
  if (versioned) {
    const rows = await client.tagMatch([`pack:id:${packId}`, `pack:record:${record.key}`], true);
    const persisted = indexExistingByRecordTag(rows, packId).get(record.key);
    if (
      memoryId === remote.id ||
      persisted?.id !== memoryId ||
      persisted.content !== record.content ||
      !tagsMatch(persisted.tags, desiredTags)
    ) {
      throw new Error(`Could not verify the new memory version for ${record.key}. Kept the install ledger for retry.`);
    }
    action.memoryId = memoryId;
  }
  return buildPackLedgerRecord(memoryId, record, fingerprint);
}

export async function fetchPackExistingRows(client: MemoryMcpClient, packId: string): Promise<PackMemoryRow[]> {
  const rows = await client.tagMatch([`pack:id:${packId}`], true);
  return rows.map((row) => ({ id: row.id, content: row.content, tags: row.tags }));
}

async function applyPackRecordActions(
  client: MemoryMcpClient,
  pack: ParsedMemoryPack,
  actions: PackReconcileAction[],
  existingByKey: Map<string, PackMemoryRow>,
  { ledger, rememberPredecessor }: { ledger: PackInstallLedger | undefined; rememberPredecessor: (id: string) => void },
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
    const remote = existingByKey.get(action.key);
    const desired = reconcileTags(tags, fp, record, remote, ledger?.records[action.key]);
    const nextState = await applyPackRecordAction(
      client,
      pack.manifest.id,
      { record, action, sourceTags: tags, desiredTags: desired, fingerprint: fp },
      remote,
      rememberPredecessor,
    );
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

  const nextLedger: PackInstallLedger = {
    packId: pack.manifest.id,
    version: pack.manifest.version,
    fingerprint: pack.manifest.fingerprint,
    packPath: pack.rootDir,
    installedAt: ledger?.installedAt ?? new Date().toISOString(),
    records: ledger?.records ?? {},
  };
  const predecessors = new Set(packPredecessors(ledger));
  const { records: nextRecords, actions: appliedActions } = await applyPackRecordActions(
    client,
    pack,
    actions,
    existingByKey,
    {
      ledger,
      rememberPredecessor(id) {
        if (predecessors.has(id)) return;
        predecessors.add(id);
        // A remote update may commit before its reply arrives. Keep the previous
        // install metadata and record the ID before trying the update.
        writePackLedger({ ...(ledger ?? nextLedger), predecessorIds: [...predecessors] });
      },
    },
  );

  writePackLedger({
    ...nextLedger,
    records: nextRecords,
    ...(predecessors.size && { predecessorIds: [...predecessors] }),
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

function packPredecessors(ledger: PackInstallLedger | undefined): string[] {
  const ids = ledger?.predecessorIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string" && /^[a-f0-9]+$/.test(id)) : [];
}

async function completePackPreview(
  previewTagDeletion: NonNullable<MemoryMcpClient["previewTagDeletion"]>,
  packTag: string,
  keys: Set<string | undefined>,
  count: number,
  ids: Set<string>,
): Promise<void> {
  // The service shows at most five IDs per preview. Narrow by known record key.
  for (const key of keys) {
    if (ids.size >= count) break;
    if (!key) continue;
    const preview = await previewTagDeletion([packTag, `pack:record:${key}`]);
    for (const id of preview.ids) ids.add(id);
  }
}

async function findHiddenPackRows(
  {
    previewTagDeletion,
    readOwnershipTags,
  }: Required<Pick<MemoryMcpClient, "previewTagDeletion" | "readOwnershipTags">>,
  packId: string,
  owned: Map<string, string | undefined>,
): Promise<string[]> {
  const packTag = `pack:id:${packId}`;
  const preview = await previewTagDeletion([packTag]);
  const ids = new Set([...owned.keys(), ...preview.ids]);
  const ledger = readPackLedger(packId);
  const keys = new Set([...owned.values(), ...Object.keys(ledger?.records ?? {})]);
  await completePackPreview(previewTagDeletion, packTag, keys, preview.count, ids);
  const hidden = [...ids].filter((id) => !owned.has(id));
  for (const id of hidden) {
    if (!ownedRecordKey({ tags: await readOwnershipTags(id) }, packId)) {
      throw new Error(`Could not verify pack ownership for ${packId}. Kept the install ledger.`);
    }
  }
  // Ledger IDs are hints. Prior attempts may have left missing or foreign rows.
  for (const id of packPredecessors(ledger)) {
    if (ids.size >= preview.count) break;
    if (ids.has(id) || !ownedRecordKey({ tags: await readOwnershipTags(id) }, packId)) continue;
    ids.add(id);
    hidden.push(id);
  }
  if (ids.size !== preview.count) {
    throw new Error(`Could not verify all pack-tagged rows for ${packId}. Kept the install ledger.`);
  }
  return hidden;
}

async function removePackRows(
  client: MemoryMcpClient,
  packId: string,
  options: { confirm?: boolean; dryRun?: boolean },
): Promise<{ deleted: number; dryRun: boolean }> {
  // An interrupted install can leave rows before it writes a ledger (#3063).
  const rows = await fetchPackExistingRows(client, packId);
  const owned = new Map(rows.map((row) => [row.id, ownedRecordKey(row, packId)]));
  if (!client.previewTagDeletion || !client.readOwnershipTags) {
    throw new Error("The memory client cannot verify pack history. Kept the install ledger.");
  }
  if ([...owned.values()].some((key) => !key)) {
    throw new Error(`Pack-tagged rows remain for ${packId} without a record tag. Kept the install ledger.`);
  }

  const hidden = await findHiddenPackRows(
    { previewTagDeletion: client.previewTagDeletion, readOwnershipTags: client.readOwnershipTags },
    packId,
    owned,
  );
  const ids = [...hidden, ...owned.keys()];

  if (options.dryRun || !options.confirm) {
    return { deleted: ids.length, dryRun: true };
  }

  let deleted = 0;
  for (const id of ids) {
    const ok = await client.memoryDelete(id);
    if (ok) deleted++;
  }
  const packTag = `pack:id:${packId}`;
  const remaining = await fetchPackExistingRows(client, packId);
  if (remaining.some((row) => row.tags.includes(packTag)) || (await client.previewTagDeletion([packTag])).count > 0) {
    throw new Error(`Pack-tagged rows remain for ${packId}. Kept the install ledger for retry.`);
  }
  deletePackLedger(packId);
  return { deleted, dryRun: false };
}

export function resolvePackDir(packId: string, searchPaths: string[]): string | undefined {
  return discoverPacks(searchPaths).find((p) => p.id === packId)?.path;
}

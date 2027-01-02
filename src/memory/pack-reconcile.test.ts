import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ledgers = new Map<string, unknown>();

vi.mock("./pack-ledger.js", () => ({
  readPackLedger: vi.fn((packId: string) => ledgers.get(packId)),
  writePackLedger: vi.fn((ledger: { packId: string }) => {
    ledgers.set(ledger.packId, ledger);
  }),
  deletePackLedger: vi.fn((packId: string) => ledgers.delete(packId)),
  listInstalledPackLedgers: vi.fn(() => [...ledgers.values()]),
}));

import { MEMORY_DB_BUSY } from "./db-guard.js";
import { createFetchMemoryMcpClient, type MemoryMcpClient } from "./mcp-client.js";
import { computeRecordsFingerprint, loadMemoryPackFromDir } from "./pack-contract.js";
import { readPackLedger, writePackLedger } from "./pack-ledger.js";
import {
  contentFingerprint,
  planPackReconcile,
  reconcileAllInstalledPacks,
  reconcileInstalledPack,
  recordTags,
  uninstallPack,
} from "./pack-reconcile.js";
import { memoryDbLockPath } from "./paths.js";

const fixtureDir = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures/example-pack");

beforeEach(() => {
  ledgers.clear();
  vi.clearAllMocks();
});

function tagDeletionPreview(ids: string[]): string {
  const count = ids.length;
  const summary = `Would delete ${count} memories`;
  if (!count) return `${summary}\n\n${summary}`;
  const omitted = count > 5 ? ` ... and ${count - 5} more` : "";
  return `${summary}\n\n${summary}\nHashes: ${ids.slice(0, 5).join(", ")}${omitted}`;
}

function mockClient(rows: Array<{ id: string; content: string; tags: string[] }> = []): MemoryMcpClient {
  const store = new Map(rows.map((r) => [r.id, r]));
  return {
    initialize: vi.fn(async () => true),
    bootstrapProfileEnabled: vi.fn(async () => true),
    tagMatch: vi.fn(async () => [...store.values()]),
    memorySearch: vi.fn(async () => []),
    requireMemoryStore: vi.fn(async () => {}),
    memoryStore: vi.fn(async (content, tags) => {
      const id = `mem-${store.size + 1}`;
      store.set(id, { id, content, tags });
      return id;
    }),
    memoryUpdate: vi.fn(async (id, content, tags, options) => {
      if (options?.versioned === true) {
        store.set(`${id}-version`, { id: `${id}-version`, content, tags });
      } else {
        store.set(id, { id, content, tags });
      }
      return id;
    }),
    previewTagDeletion: vi.fn<NonNullable<MemoryMcpClient["previewTagDeletion"]>>(async (tags) => {
      const ids = [...store.values()].filter((row) => tags.every((tag) => row.tags.includes(tag))).map((row) => row.id);
      return { count: ids.length, ids: ids.slice(0, 5) };
    }),
    readOwnershipTags: vi.fn(async (id) => store.get(id)?.tags ?? []),
    memoryDelete: vi.fn(async (id) => {
      store.delete(id);
      return true;
    }),
  };
}

describe("pack reconciliation planning", () => {
  it("plans store for missing records", () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const actions = planPackReconcile(pack, new Map());
    expect(actions.every((a) => a.action === "store")).toBe(true);
    expect(actions).toHaveLength(pack.records.length);
  });

  it("plans noop when body tags and ledger match", () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const record = pack.records[0];
    const tags = recordTags(pack, record);
    const fp = contentFingerprint(record.content, tags);
    const existing = new Map([
      [
        record.key,
        {
          id: "mem-1",
          content: record.content,
          tags,
        },
      ],
    ]);
    const actions = planPackReconcile(pack, existing, {
      packId: pack.manifest.id,
      version: pack.manifest.version,
      fingerprint: pack.manifest.fingerprint,
      packPath: fixtureDir,
      installedAt: new Date().toISOString(),
      records: {
        [record.key]: {
          memoryId: "mem-1",
          revision: record.revision,
          sourceFingerprint: record.sourceFingerprint,
          contentFingerprint: fp,
        },
      },
    });
    const first = actions.find((a) => a.key === record.key);
    expect(first?.action).toBe("noop");
  });

  it("plans delete for pack rows and ledger keys that the new version dropped", () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const existing = new Map([["dropped", { id: "mem-dropped", content: "old", tags: [] }]]);
    const ledgerState = { memoryId: "x", revision: 1, sourceFingerprint: "s", contentFingerprint: "c" };
    const actions = planPackReconcile(pack, existing, {
      packId: pack.manifest.id,
      version: "0.9.0",
      fingerprint: "sha256:old",
      packPath: fixtureDir,
      installedAt: "2026-01-01T00:00:00.000Z",
      records: { dropped: { ...ledgerState, memoryId: "mem-dropped" }, "ledger-only": ledgerState },
    });
    expect(actions.filter((a) => a.action === "delete")).toEqual([
      { key: "dropped", action: "delete", memoryId: "mem-dropped" },
      { key: "ledger-only", action: "delete" },
    ]);
  });
});

describe("pack update that drops a record", () => {
  it("deletes the dropped row and ledger entry and leaves the kept records and user memories alone", async () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const kept = pack.records.map((record) => ({
      id: `mem-${record.key}`,
      content: record.content,
      tags: recordTags(pack, record),
    }));
    const dropped = {
      id: "mem-dropped",
      content: "a record that v2 removed",
      tags: [`pack:id:${pack.manifest.id}`, "pack:version:0.9.0", "pack:record:dropped"],
    };
    const userMemory = { id: "user-note", content: "my own note", tags: ["mine"] };
    const client = mockClient([...kept, dropped, userMemory]);
    const state = (memoryId: string) => ({ memoryId, revision: 1, sourceFingerprint: "s", contentFingerprint: "c" });
    ledgers.set(pack.manifest.id, {
      packId: pack.manifest.id,
      version: "0.9.0",
      fingerprint: "sha256:old",
      packPath: fixtureDir,
      installedAt: "2026-01-01T00:00:00.000Z",
      records: {
        ...Object.fromEntries(pack.records.map((record) => [record.key, state(`mem-${record.key}`)])),
        dropped: state("mem-dropped"),
        // An older client mapped this removed key to a user memory: prune the entry, keep the memory.
        "ledger-only": state("user-note"),
      },
    });

    const result = await reconcileInstalledPack(client, fixtureDir);

    expect(result.actions.filter((a) => a.action === "delete").map((a) => a.key)).toEqual(["dropped", "ledger-only"]);
    expect(client.memoryDelete).toHaveBeenCalledTimes(1);
    expect(client.memoryDelete).toHaveBeenCalledWith("mem-dropped");
    const rows = await client.tagMatch([], true);
    expect(rows.map((row) => row.id).sort()).toEqual([...kept.map((row) => row.id), "user-note"].sort());
    const next = ledgers.get(pack.manifest.id) as { version: string; records: Record<string, unknown> };
    expect(Object.keys(next.records).sort()).toEqual(pack.records.map((record) => record.key).sort());
    expect(next.version).toBe(pack.manifest.version);
  });

  it("plans the delete without calling memory_delete in a dry run", async () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const client = mockClient([
      { id: "mem-dropped", content: "old", tags: [`pack:id:${pack.manifest.id}`, "pack:record:dropped"] },
    ]);
    const result = await reconcileInstalledPack(client, fixtureDir, { dryRun: true });
    expect(result.actions.find((a) => a.key === "dropped")).toEqual({
      key: "dropped",
      action: "delete",
      memoryId: "mem-dropped",
    });
    expect(client.memoryDelete).not.toHaveBeenCalled();
  });

  it("keeps the ledger when memory_delete fails, so the next update retries", async () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const client = mockClient([
      { id: "mem-dropped", content: "old", tags: [`pack:id:${pack.manifest.id}`, "pack:record:dropped"] },
    ]);
    vi.mocked(client.memoryDelete).mockRejectedValueOnce(new Error("memory_delete failed: database is locked"));
    const ledger = {
      packId: pack.manifest.id,
      version: "0.9.0",
      fingerprint: "sha256:old",
      packPath: fixtureDir,
      installedAt: "2026-01-01T00:00:00.000Z",
      records: { dropped: { memoryId: "mem-dropped", revision: 1, sourceFingerprint: "s", contentFingerprint: "c" } },
    };
    ledgers.set(pack.manifest.id, ledger);
    const before = JSON.stringify(ledger);
    await expect(reconcileInstalledPack(client, fixtureDir)).rejects.toThrow(/database is locked/);
    expect(JSON.stringify(ledgers.get(pack.manifest.id))).toBe(before);
  });
});

describe("reconcileInstalledPack", () => {
  it("lifecycle regression: refuses a different pack at the saved path", async () => {
    const client = mockClient();
    const original = { packId: "alpha", packPath: fixtureDir, records: {} };
    ledgers.set("alpha", original);

    await expect(reconcileAllInstalledPacks(client)).rejects.toThrow(/alpha/);

    expect(client.tagMatch).not.toHaveBeenCalled();
    expect(client.memoryStore).not.toHaveBeenCalled();
    expect([...ledgers.values()]).toEqual([original]);
  });

  it("stores all records on first install", async () => {
    const client = mockClient();
    const result = await reconcileInstalledPack(client, fixtureDir);
    expect(result.applied).toBe(true);
    expect(result.actions.filter((a) => a.action === "store")).toHaveLength(2);
    expect(client.memoryStore).toHaveBeenCalledTimes(2);
  });

  it("dry-run does not call memory_store", async () => {
    const client = mockClient();
    const result = await reconcileInstalledPack(client, fixtureDir, { dryRun: true });
    expect(result.applied).toBe(false);
    expect(client.memoryStore).not.toHaveBeenCalled();
  });

  it("updates existing pack records in place while repairing tags", async () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const record = pack.records[0];
    const client = mockClient([
      {
        id: "mem-existing",
        content: record.content,
        tags: [...record.tags, `pack:id:${pack.manifest.id}`, `pack:record:${record.key}`],
      },
    ]);
    const ledger = {
      packId: pack.manifest.id,
      version: pack.manifest.version,
      fingerprint: pack.manifest.fingerprint,
      packPath: fixtureDir,
      installedAt: "2026-01-01T00:00:00.000Z",
      records: {
        [record.key]: {
          memoryId: "mem-existing",
          revision: record.revision,
          sourceFingerprint: record.sourceFingerprint,
          contentFingerprint: "sha256:stale",
        },
      },
    };

    const result = await reconcileInstalledPack(client, fixtureDir, { ledger });

    expect(result.actions.find((action) => action.key === record.key)?.action).toBe("update");
    expect(client.memoryUpdate).toHaveBeenCalledWith(
      "mem-existing",
      record.content,
      expect.arrayContaining([`pack:id:${pack.manifest.id}`]),
      { versioned: false },
    );
  });
});

describe("paged memory packs", () => {
  const pack = loadMemoryPackFromDir(fixtureDir);
  const packId = pack.manifest.id;
  const packTag = `pack:id:${packId}`;

  function pagedServer(size: number) {
    // Put the current manifest records last, after rows from older versions.
    const rows = Array.from({ length: size }, (_, i) => {
      const record = pack.records[i - size + pack.records.length];
      return {
        content_hash: `mem-${i}`,
        content: record?.content ?? "old",
        tags: record ? recordTags(pack, record) : [packTag, `pack:record:old-${i}`],
      };
    });
    const pages: number[] = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        const { name, arguments: args } = JSON.parse(String(init?.body)).params;
        if (name === "memory_delete" && args.dry_run) {
          expect(args).toEqual({ tags: [packTag], tag_match: "all", dry_run: true });
          const text = tagDeletionPreview(rows.map((row) => row.content_hash));
          return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
        }
        if (name === "memory_delete") {
          const index = rows.findIndex((row) => row.content_hash === args.content_hash);
          expect(index).toBeGreaterThanOrEqual(0);
          rows.splice(index, 1);
          return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [] } });
        }
        expect(name).toBe("memory_list");
        expect(args).toMatchObject({ tags: [packTag], tag_match: "all", page_size: 100 });
        const { page = 1, page_size: limit } = args;
        pages.push(page);
        const memories = rows.slice((page - 1) * limit, page * limit);
        const text = JSON.stringify({ memories });
        return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });
      },
    });
    return { client, rows, pages };
  }

  it("finds records on the last page without a ledger and plans no duplicate stores", async () => {
    const { client, pages } = pagedServer(250);
    const { actions } = await reconcileInstalledPack(client, fixtureDir, { dryRun: true });
    expect(actions.filter((action) => action.action === "store")).toHaveLength(0);
    const kept = actions.filter((action) => action.action !== "delete");
    expect(kept.map((action) => action.memoryId)).toEqual(["mem-248", "mem-249"]);
    // Rows from older versions whose keys the current pack dropped.
    expect(actions.filter((action) => action.action === "delete")).toHaveLength(248);
    expect(pages).toEqual([1, 2, 3]);
  });

  it("reads through an empty page for an exact multiple without deleting in dry run", async () => {
    const { client, rows, pages } = pagedServer(200);
    ledgers.set(packId, { packId });
    expect(await uninstallPack(client, packId)).toEqual({ deleted: 200, dryRun: true });
    expect(pages).toEqual([1, 2, 3]);
    expect(rows).toHaveLength(200);
    expect(ledgers.has(packId)).toBe(true);
  });

  it("deletes all pages and verifies the pack is empty before removing its ledger", async () => {
    const { client, rows, pages } = pagedServer(250);
    ledgers.set(packId, { packId });
    const result = await uninstallPack(client, packId, { confirm: true });
    expect(rows).toHaveLength(0);
    expect(result).toEqual({ deleted: 250, dryRun: false });
    expect(pages).toEqual([1, 2, 3, 1]);
    expect(ledgers.has(packId)).toBe(false);
  });

  it("removes the rows of a half-finished install that has no ledger (#3063)", async () => {
    const { client, rows } = pagedServer(3);
    expect(await uninstallPack(client, packId)).toEqual({ deleted: 3, dryRun: true });
    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 3, dryRun: false });
    expect(rows).toHaveLength(0);
  });

  it("deletes nothing when the ledger does not parse", async () => {
    const { client, rows } = pagedServer(3);
    vi.mocked(readPackLedger).mockImplementationOnce(() => {
      throw new Error("ledger does not parse");
    });
    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow("ledger does not parse");
    expect(rows).toHaveLength(3);
  });

  it("changes nothing while another process holds the database lock", async () => {
    const { client, rows } = pagedServer(3);
    const store = vi.spyOn(client, "memoryStore");
    mkdirSync(dirname(memoryDbLockPath()), { recursive: true });
    symlinkSync(String(process.ppid), memoryDbLockPath());
    try {
      await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(MEMORY_DB_BUSY);
      await expect(reconcileInstalledPack(client, fixtureDir)).rejects.toThrow(MEMORY_DB_BUSY);
      expect(rows).toHaveLength(3);
      expect(store).not.toHaveBeenCalled();
      expect(await uninstallPack(client, packId)).toEqual({ deleted: 3, dryRun: true });
    } finally {
      rmSync(memoryDbLockPath(), { force: true });
    }
  });

  it("keeps the ledger without deleting a pack-tagged row missing its record tag", async () => {
    const client = mockClient([{ id: "one", content: "test", tags: [packTag] }]);
    ledgers.set(packId, { packId });
    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(/remain/);
    expect(client.memoryDelete).not.toHaveBeenCalled();
    expect(ledgers.has(packId)).toBe(true);
  });

  it("keeps the ledger for retry when a reported deletion leaves a row", async () => {
    const client = mockClient([{ id: "one", content: "test", tags: [packTag, "pack:record:one"] }]);
    ledgers.set(packId, { packId });
    vi.mocked(client.memoryDelete).mockResolvedValueOnce(true);
    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(/remain/);
    expect(ledgers.has(packId)).toBe(true);
    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 1, dryRun: false });
    expect(ledgers.has(packId)).toBe(false);
  });
});

describe("pack writes that the memory tool rejects", () => {
  type ToolAnswer = { text: string; isError?: boolean };

  function fetchClient(
    answers: Record<string, ToolAnswer | ((args: Record<string, unknown>) => ToolAnswer)>,
  ): MemoryMcpClient {
    return createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        const { name, arguments: args } = JSON.parse(String(init?.body)).params as {
          name: string;
          arguments: Record<string, unknown>;
        };
        const entry = answers[name] ?? { text: "ok" };
        const answer = typeof entry === "function" ? entry(args) : entry;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: answer.text }], ...(answer.isError ? { isError: true } : {}) },
          }),
          { status: 200 },
        );
      },
    });
  }

  function deadLedger() {
    const pack = loadMemoryPackFromDir(fixtureDir);
    return {
      packId: pack.manifest.id,
      version: pack.manifest.version,
      fingerprint: pack.manifest.fingerprint,
      packPath: fixtureDir,
      installedAt: "2026-01-01T00:00:00.000Z",
      records: Object.fromEntries(
        pack.records.map((record) => [
          record.key,
          {
            memoryId: `dead-${record.key}`,
            revision: record.revision,
            sourceFingerprint: record.sourceFingerprint,
            contentFingerprint: "sha256:stale",
          },
        ]),
      ),
    };
  }

  it("stores again, never updates, when a ledger row has no pack tag, and keeps the ledger on failure", async () => {
    const ledger = deadLedger();
    ledgers.set(ledger.packId, ledger);
    const before = JSON.stringify(ledgers.get(ledger.packId));
    const client = fetchClient({
      memory_list: { text: "[]" },
      memory_store: { text: "database is locked", isError: true },
    });

    await expect(reconcileInstalledPack(client, fixtureDir)).rejects.toThrow("memory_store failed: database is locked");
    expect(JSON.stringify(ledgers.get(ledger.packId))).toBe(before);
  });

  it("stores a deleted record again and writes its new ID to the ledger", async () => {
    const ledger = deadLedger();
    ledgers.set(ledger.packId, ledger);
    const client = fetchClient({
      memory_list: { text: "[]" },
      memory_update: { text: "Error: Memory not found", isError: true },
      memory_store: { text: "Memory stored successfully (hash: feed00000001)" },
    });

    const result = await reconcileInstalledPack(client, fixtureDir);

    expect(result.actions.every((action) => action.action === "store")).toBe(true);
    const next = ledgers.get(ledger.packId) as { records: Record<string, { memoryId: string }> };
    for (const key of Object.keys(ledger.records)) expect(next.records[key].memoryId).toBe("feed00000001");
  });

  it("stores again when memory_update answers not found for a listed row", async () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const ledger = deadLedger();
    ledgers.set(ledger.packId, ledger);
    // The list still shows the deleted rows (a stale page), so the plan is update.
    const memories = pack.records.map((record) => ({
      content_hash: `dead-${record.key}`,
      content: "old body",
      tags: recordTags(pack, record),
    }));
    const client = fetchClient({
      memory_list: { text: JSON.stringify({ memories }) },
      memory_update: { text: "Error: Memory not found", isError: true },
      memory_store: { text: "Memory stored successfully (hash: feed00000002)" },
    });

    const result = await reconcileInstalledPack(client, fixtureDir);

    expect(result.actions.map((action) => action.action)).toEqual(pack.records.map(() => "store"));
    const next = ledgers.get(ledger.packId) as { records: Record<string, { memoryId: string }> };
    for (const record of pack.records) expect(next.records[record.key].memoryId).toBe("feed00000002");
  });

  it("keeps the loud failure when memory_update fails for another reason", async () => {
    const pack = loadMemoryPackFromDir(fixtureDir);
    const ledger = deadLedger();
    ledgers.set(ledger.packId, ledger);
    const before = JSON.stringify(ledgers.get(ledger.packId));
    const memories = pack.records.map((record) => ({
      content_hash: `dead-${record.key}`,
      content: "old body",
      tags: recordTags(pack, record),
    }));
    const client = fetchClient({
      memory_list: { text: JSON.stringify({ memories }) },
      memory_update: { text: "database is locked", isError: true },
    });

    await expect(reconcileInstalledPack(client, fixtureDir)).rejects.toThrow(
      "memory_update failed: database is locked",
    );
    expect(JSON.stringify(ledgers.get(ledger.packId))).toBe(before);
  });

  it("keeps the ledger when memory_list returns a plain-text error", async () => {
    const ledger = deadLedger();
    ledgers.set(ledger.packId, ledger);
    const client = fetchClient({ memory_list: { text: "Error listing memories: database is locked" } });
    await expect(uninstallPack(client, ledger.packId, { confirm: true })).rejects.toThrow(
      /memory_list failed: Error listing memories/,
    );
    expect(ledgers.has(ledger.packId)).toBe(true);
  });

  it("fails pack uninstall on a refused delete and keeps the ledger", async () => {
    const ledger = deadLedger();
    ledgers.set(ledger.packId, ledger);
    const client = fetchClient({
      memory_list: {
        text: JSON.stringify({
          memories: [{ content_hash: "live-1", content: "x", tags: [`pack:id:${ledger.packId}`, "pack:record:one"] }],
        }),
      },
      memory_delete: (args) =>
        args.dry_run ? { text: tagDeletionPreview(["live-1"]) } : { text: "database is locked", isError: true },
    });

    await expect(uninstallPack(client, ledger.packId, { confirm: true })).rejects.toThrow(
      "memory_delete failed: database is locked",
    );
    expect(ledgers.has(ledger.packId)).toBe(true);
  });
});

describe("reconciling an adopted duplicate", () => {
  const record = {
    key: "one",
    content: "An exact duplicate of an example note.",
    tags: ["topic:old-source"],
    revision: 1,
    sourceFingerprint: "sha256:fixture-v1",
  };
  const packId = "adoption-fixture";
  const userId = "abcde000000000001";
  const adoptedId = "abcde000000000002";
  const updatedId = "abcde000000000003";
  const userTopic = "topic:user";
  let packDir: string;

  function writePack(version: string, source = record, additional = [] as (typeof record)[]) {
    const records = [source, ...additional];
    writeFileSync(
      join(packDir, "pack.yaml"),
      JSON.stringify({
        id: packId,
        version,
        title: "Adoption fixture",
        fingerprint: computeRecordsFingerprint(records),
      }),
    );
    writeFileSync(join(packDir, "records.jsonl"), records.map((entry) => JSON.stringify(entry)).join("\n"));
  }

  beforeEach(() => {
    packDir = mkdtempSync(join(tmpdir(), "agentbrew-pack-adoption-"));
    writePack("1.0.0");
  });

  afterEach(() => rmSync(packDir, { recursive: true }));

  function exactDuplicateServer(suppliedTags = [userTopic], reportedUpdateId = updatedId, historyLimit = Infinity) {
    const rows = new Map([
      [userId, { content_hash: userId, content: record.content, tags: suppliedTags, superseded: false }],
    ]);
    const writes: Array<{ name: string; args: Record<string, unknown> }> = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        const { name, arguments: args } = JSON.parse(String(init?.body)).params as {
          name: string;
          arguments: Record<string, unknown>;
        };
        const reply = (text: string, isError = false) =>
          Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
          });
        if (name === "memory_list") {
          const wanted = (args.tags as string[] | undefined) ?? [];
          const memories = [...rows.values()].filter(
            (row) => !row.superseded && wanted.every((tag) => row.tags.includes(tag)),
          );
          return reply(JSON.stringify({ memories, has_more: false }));
        }
        if (name === "memory_delete" && args.dry_run === true) {
          expect(args).toMatchObject({ tag_match: "all", dry_run: true });
          const wanted = args.tags as string[];
          expect(wanted[0]).toBe(`pack:id:${packId}`);
          const hashes = [...rows.values()]
            .reverse()
            .filter((row) => wanted.every((tag) => row.tags.includes(tag)))
            .map((row) => row.content_hash);
          return reply(tagDeletionPreview(hashes));
        }
        if (name === "memory_search") {
          if (args.include_superseded === true) {
            expect(args).toMatchObject({ tags: [`pack:id:${packId}`], tag_match: "all", max_response_chars: 0 });
            expect(Number(args.limit)).toBeLessThanOrEqual(100);
            const wanted = args.tags as string[];
            const matches = [...rows.values()]
              .reverse()
              .filter((row) => wanted.every((tag) => row.tags.includes(tag)))
              .slice(0, Math.min(Number(args.limit), historyLimit));
            const records = matches.map(
              (row, index) =>
                `${index + 1}. ${row.content}\n   Origin: direct\n   Hash: ${row.content_hash}\n` +
                `   Created: 2026-01-01T00:00:00 [${row.tags.join(", ")}]` +
                (row.superseded ? "\n   Status: superseded" : "\n   Status: current"),
            );
            return reply(
              matches.length
                ? [`Found ${matches.length} memories (mode: semantic)`, ...records].join("\n\n")
                : "No memories found",
            );
          }
          const id = String(args.content_hash);
          const row = rows.get(id);
          if (!row) return reply(`No memories found for content hash: '${id}'`);
          return reply(
            `Found 1 memories (mode: hash) for content hash: '${id}'\n\n1. ${row.content}` +
              `\n   Origin: direct\n   Hash: ${id}\n   Created: 2026-01-01T00:00:00 [${row.tags.join(", ")}]`,
          );
        }
        writes.push({ name, args });
        if (name === "memory_store") return reply("Duplicate content detected (exact match)", true);
        const id = String(args.content_hash);
        if (name === "memory_update") {
          const updates = args.updates as { content: string; tags: string[] };
          const row = rows.get(id);
          if (!row) return reply("Error: Memory not found", true);
          const tags = [
            ...new Set(
              updates.tags
                .map((tag) => tag.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, ""))
                .map((tag) => Array.from(tag.replaceAll(",", "-")).slice(0, 100).join("").toLowerCase())
                .filter(Boolean),
            ),
          ].slice(0, 100);
          if (!args.versioned) {
            row.tags = tags;
            return reply(`Successfully updated memory metadata for hash ${id}.`);
          }
          const targetId = id === userId ? adoptedId : `abcde${String(rows.size + 1).padStart(12, "0")}`;
          row.superseded = true;
          rows.set(targetId, { content_hash: targetId, content: updates.content, tags, superseded: false });
          const reportedId = id === adoptedId ? reportedUpdateId : targetId;
          return reply(`Versioned update successful. New hash: ${reportedId}, parent hash: ${id}.`);
        }
        if (name === "memory_delete") {
          rows.delete(id);
          return reply("Successfully deleted memory.");
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    });
    return { client, rows, writes };
  }

  it("keeps an adopted topic through a second reconcile and preserves the user version on uninstall", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    expect(readPackLedger(packId)?.records.one.memoryId).toBe(adoptedId);
    expect(rows.get(adoptedId)?.tags).toContain(userTopic);
    expect(writes[1]).toMatchObject({ name: "memory_update", args: { content_hash: userId, versioned: true } });

    writes.length = 0;
    const next = await reconcileInstalledPack(client, packDir);
    expect({ actions: next.actions, writes, tags: rows.get(adoptedId)?.tags }).toEqual({
      actions: [{ key: "one", action: "noop", memoryId: adoptedId }],
      writes: [],
      tags: expect.arrayContaining([userTopic, "topic:old-source"]),
    });

    await uninstallPack(client, packId, { confirm: true });
    expect(rows.has(adoptedId)).toBe(false);
    expect(rows.get(userId)).toEqual({
      content_hash: userId,
      content: record.content,
      tags: [userTopic],
      superseded: true,
    });
  });

  it("drops a removed source tag and keeps the user topic on an in-place source update", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    writes.length = 0;
    writePack("2.0.0", { ...record, tags: ["topic:new-source"], revision: 2 });

    await reconcileInstalledPack(client, packDir);

    expect(writes).toEqual([
      expect.objectContaining({
        name: "memory_update",
        args: expect.objectContaining({ content_hash: adoptedId, versioned: false }),
      }),
    ]);
    expect(rows.get(adoptedId)).toMatchObject({
      content: record.content,
      tags: expect.arrayContaining([userTopic, "topic:new-source", "pack:version:2.0.0"]),
    });
    expect(rows.get(adoptedId)?.tags).not.toContain("topic:old-source");
  });

  it("verifies a new current version after a body change and leaves the prior user row on uninstall", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    const changed = { ...record, content: "Updated fixture note.", tags: ["topic:new-source"], revision: 2 };
    writePack("2.0.0", changed);
    writes.length = 0;

    await reconcileInstalledPack(client, packDir);

    const expectedTags = ["pack:id:adoption-fixture", "pack:record:one", "pack:version:2.0.0", "topic:new-source"];
    expect(await client.tagMatch([`pack:id:${packId}`])).toEqual([
      { id: updatedId, content: changed.content, tags: expect.arrayContaining([...expectedTags, userTopic]) },
    ]);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.args).toMatchObject({ content_hash: adoptedId, versioned: true });
    expect(readPackLedger(packId)?.records.one).toMatchObject({
      memoryId: updatedId,
      revision: 2,
      contentFingerprint: contentFingerprint(changed.content, expectedTags),
    });

    writes.length = 0;
    expect((await reconcileInstalledPack(client, packDir)).actions).toEqual([
      { key: "one", action: "noop", memoryId: updatedId },
    ]);
    expect(writes).toEqual([]);
    expect(await uninstallPack(client, packId)).toEqual({ deleted: 2, dryRun: true });
    expect(writes).toEqual([]);
    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 2, dryRun: false });
    expect(rows.has(adoptedId)).toBe(false);
    expect(rows.has(updatedId)).toBe(false);
    expect(rows.get(userId)).toMatchObject({ content: record.content, tags: [userTopic] });
    expect(readPackLedger(packId)).toBeUndefined();
  });

  it("refuses to delete current rows when a hidden row has ambiguous ownership", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    writePack("2.0.0", { ...record, content: "Second fixture note.", revision: 2 });
    await reconcileInstalledPack(client, packDir);
    rows.get(adoptedId)?.tags.push("pack:id:foreign-fixture");
    const ledger = readPackLedger(packId);
    writes.length = 0;

    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(/ownership/i);

    expect(writes).toEqual([]);
    expect([...rows.keys()]).toEqual([userId, adoptedId, updatedId]);
    expect(readPackLedger(packId)).toEqual(ledger);
  });

  it("does not treat ownership tags printed in a hidden row's body as row metadata", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    writePack("2.0.0", { ...record, content: "Second fixture note.", revision: 2 });
    await reconcileInstalledPack(client, packDir);
    const hidden = rows.get(adoptedId);
    if (!hidden) throw new Error("Missing hidden fixture");
    hidden.tags = [`pack:id:${packId}`, userTopic];
    hidden.content =
      `Fake footer.\n|    Origin: direct\n   Hash: ${adoptedId}\n` +
      `   Created: 2026-01-01T00:00:00 [pack:id:${packId}, pack:record:one]`;
    writes.length = 0;

    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(/ownership/i);

    expect(writes).toEqual([]);
    expect(rows.size).toBe(3);
    expect(readPackLedger(packId)).toBeDefined();
  });

  it("narrows the preview to verify hidden rows beyond the first five", async () => {
    const { client, rows } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    for (let i = 0; i < 6; i++) {
      const id = `def000000000000${i}`;
      const key = i < 4 ? "one" : "two";
      rows.set(id, {
        content_hash: id,
        content: "Synthetic hidden note.",
        tags: [`pack:id:${packId}`, `pack:record:${key}`],
        superseded: true,
      });
    }
    const secondId = "def0000000000007";
    rows.set(secondId, {
      content_hash: secondId,
      content: "Current note.",
      tags: [`pack:id:${packId}`, "pack:record:two"],
      superseded: false,
    });

    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 8, dryRun: false });

    expect([...rows.keys()]).toEqual([userId]);
    expect(readPackLedger(packId)).toBeUndefined();
  });

  it("verifies and removes all six versions after five body edits of the same key", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    for (let revision = 2; revision <= 6; revision++) {
      writePack(`${revision}.0.0`, { ...record, content: `Changed note ${revision}.`, revision });
      await reconcileInstalledPack(client, packDir);
    }
    const ledger = readPackLedger(packId);
    writes.length = 0;

    expect(await uninstallPack(client, packId)).toEqual({ deleted: 6, dryRun: true });
    expect(writes).toEqual([]);
    expect(readPackLedger(packId)).toEqual(ledger);
    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 6, dryRun: false });
    expect([...rows.keys()]).toEqual([userId]);
    expect(readPackLedger(packId)).toBeUndefined();
  });

  it("verifies hidden ownership when a supported topic tag contains brackets", async () => {
    const { client, rows } = exactDuplicateServer(["topic:[fixture]"]);
    await reconcileInstalledPack(client, packDir);
    writePack("2.0.0", { ...record, content: "Second fixture note.", revision: 2 });
    await reconcileInstalledPack(client, packDir);

    expect(rows.get(adoptedId)?.tags).toContain("topic:[fixture]");
    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 2, dryRun: false });
    expect([...rows.keys()]).toEqual([userId]);
  });

  it("uses the service history after two installations with separate ledgers edit one record", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    const homeALedger = readPackLedger(packId)!;
    ledgers.clear();
    writePack("2.0.0", { ...record, content: "Edit from the second installation.", revision: 2 });
    await reconcileInstalledPack(client, packDir);
    writePackLedger(homeALedger);
    for (let revision = 3; revision <= 6; revision++) {
      writePack(`${revision}.0.0`, { ...record, content: `Edit ${revision} from the first installation.`, revision });
      await reconcileInstalledPack(client, packDir);
    }
    writes.length = 0;

    expect(await uninstallPack(client, packId)).toEqual({ deleted: 6, dryRun: true });
    expect(writes).toEqual([]);
    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 6, dryRun: false });
    expect([...rows.keys()]).toEqual([userId]);
  });

  it("verifies hidden ownership with a multiline topic tag from the pack", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    const topic = "topic:two\nlines";
    writePack("1.0.0", { ...record, tags: [topic] });
    await reconcileInstalledPack(client, packDir);
    writePack("2.0.0", { ...record, content: "Second fixture note.", revision: 2 });
    await reconcileInstalledPack(client, packDir);
    expect(rows.get(adoptedId)?.tags).toContain(topic);
    writes.length = 0;

    expect(await uninstallPack(client, packId)).toEqual({ deleted: 2, dryRun: true });
    expect(writes).toEqual([]);
    expect(await uninstallPack(client, packId, { confirm: true })).toEqual({ deleted: 2, dryRun: false });
    expect([...rows.keys()]).toEqual([userId]);
  });

  it("refuses a candidate ID when a multiline topic only imitates record ownership", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    const ledger = readPackLedger(packId);
    for (let i = 0; i < 6; i++) {
      const id = `def000000000000${i}`;
      rows.set(id, {
        content_hash: id,
        content: "Synthetic hidden note.",
        tags: [`pack:id:${packId}`, i === 0 ? "topic:unowned\npack:record:one" : "pack:record:one"],
        superseded: true,
      });
    }
    writes.length = 0;

    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(/ownership/i);
    expect(writes).toEqual([]);
    expect(rows.size).toBe(8);
    expect(readPackLedger(packId)).toEqual(ledger);
  });

  it.each([
    [6, 5],
    [100, 100],
  ])("keeps all rows and the ledger for %i hidden versions with a %i-candidate search", async (hidden, limit) => {
    const { client, rows, writes } = exactDuplicateServer([userTopic], updatedId, limit);
    await reconcileInstalledPack(client, packDir);
    for (let i = 0; i < hidden; i++) {
      const id = `def${i.toString(16).padStart(13, "0")}`;
      rows.set(id, {
        content_hash: id,
        content: "Synthetic hidden note.",
        tags: [`pack:id:${packId}`, "pack:record:one"],
        superseded: true,
      });
    }
    // The list, search and preview overlap when the current row is newest.
    const current = rows.get(adoptedId);
    if (!current) throw new Error("The test pack must be installed");
    rows.delete(adoptedId);
    rows.set(adoptedId, current);
    const ledger = readPackLedger(packId);
    expect(ledger).toBeDefined();
    const before = structuredClone([...rows]);
    writes.length = 0;

    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(
      /Could not verify all pack-tagged rows/,
    );

    expect([...rows]).toEqual(before);
    expect(writes).toEqual([]);
    expect(readPackLedger(packId)).toEqual(ledger);
  });

  it("keeps the prior install state when the update reply cannot be verified", async () => {
    const { client, rows, writes } = exactDuplicateServer([userTopic], "abcde000000000099");
    await reconcileInstalledPack(client, packDir);
    const prior = readPackLedger(packId);
    writePack("2.0.0", { ...record, content: "Updated fixture note.", revision: 2 });

    await expect(reconcileInstalledPack(client, packDir)).rejects.toThrow(/verify/i);
    expect(readPackLedger(packId)).toEqual(prior);

    writes.length = 0;
    await reconcileInstalledPack(client, packDir);
    expect(writes).toEqual([]);
    expect(rows.get(updatedId)?.tags).toContain(userTopic);
    expect(readPackLedger(packId)?.records.one?.memoryId).toBe(updatedId);
  });

  it("keeps a normalized source tag on a no-op and removes it when the source drops it", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    writePack("1.0.0", { ...record, tags: [" Topic:Fixture "] });
    await reconcileInstalledPack(client, packDir);
    writes.length = 0;

    const second = await reconcileInstalledPack(client, packDir);
    const secondWrites = writes.splice(0);
    writePack("2.0.0", { ...record, tags: [], revision: 2 });
    await reconcileInstalledPack(client, packDir);

    expect({ actions: second.actions, secondWrites, tagsAfterRemoval: rows.get(adoptedId)?.tags }).toEqual({
      actions: [{ key: "one", action: "noop", memoryId: adoptedId }],
      secondWrites: [],
      tagsAfterRemoval: [`pack:id:${packId}`, "pack:version:2.0.0", "pack:record:one", userTopic],
    });
  });

  it("preserves user topics when an unchanged older ledger has the original source spelling", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    const source = { ...record, tags: [" Topic:Fixture "] };
    writePack("1.0.0", source);
    await reconcileInstalledPack(client, packDir);
    const ledger = readPackLedger(packId)!;
    const originalTags = [...source.tags, `pack:id:${packId}`, "pack:version:1.0.0", "pack:record:one"];
    ledger.records.one = {
      ...ledger.records.one,
      sourceTags: undefined,
      contentFingerprint: contentFingerprint(source.content, originalTags),
    };
    writes.length = 0;

    await reconcileInstalledPack(client, packDir);

    expect(writes).toEqual([]);
    expect(rows.get(adoptedId)?.tags).toContain(userTopic);
    expect(readPackLedger(packId)?.records.one?.sourceTags).toEqual(["topic:fixture"]);
  });

  const topicTags = (length: number) => Array.from({ length }, (_, index) => `topic:fixture-${index}`);

  it("rejects an oversized later record before updating an earlier record", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    const prior = readPackLedger(packId);
    const priorRow = { ...rows.get(adoptedId) };
    writes.length = 0;
    writePack("2.0.0", { ...record, content: "Changed fixture body." }, [
      { ...record, key: "two", content: "Second fixture body.", tags: topicTags(98) },
    ]);

    await expect(reconcileInstalledPack(client, packDir)).rejects.toThrow(/100 tags/i);
    expect(writes).toEqual([]);
    expect(readPackLedger(packId)).toEqual(prior);
    expect(rows.get(adoptedId)).toEqual(priorRow);
  });

  it("counts retained topics before updating an installed record", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    const prior = readPackLedger(packId);
    writes.length = 0;
    writePack("2.0.0", { ...record, content: "Changed fixture body.", tags: topicTags(97) });

    await expect(reconcileInstalledPack(client, packDir)).rejects.toThrow(/100 tags/i);
    expect(writes).toEqual([]);
    expect(readPackLedger(packId)).toEqual(prior);
    expect(rows.get(adoptedId)?.superseded).toBe(false);
  });

  it("counts the exact duplicate's topics before creating an adopted version", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    writePack("1.0.0", { ...record, tags: topicTags(97) });

    await expect(reconcileInstalledPack(client, packDir)).rejects.toThrow(/100 tags/i);
    expect(writes.map(({ name }) => name)).toEqual(["memory_store"]);
    expect(rows.get(userId)).toMatchObject({ superseded: false, tags: [userTopic] });
    expect(readPackLedger(packId)).toBeUndefined();
  });

  it.each([
    " PACK:RECORD:other ",
    " PACK:VERSION:1.0.1 ",
  ])("rejects conflicting normalized reserved tag %s before sending any write", async (tag) => {
    const { client, writes } = exactDuplicateServer();
    writePack("1.0.0", { ...record, tags: [tag] });

    await expect(reconcileInstalledPack(client, packDir)).rejects.toThrow(/reserved tag/i);
    expect(writes).toEqual([]);
    expect(readPackLedger(packId)).toBeUndefined();
  });

  it("version-writes and reads back exactly 100 normalized tags, then does no work on repeat", async () => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    const version = "3.0.0-RC.1";
    const tags = [...topicTags(96), " Topic:Fixture-0 ", " PACK:RECORD:ONE ", " PACK:VERSION:3.0.0-RC.1 "];
    writePack(version, { ...record, content: "Changed fixture body.", tags, revision: 2 });
    writes.length = 0;

    await reconcileInstalledPack(client, packDir);

    expect(writes).toHaveLength(1);
    expect([...(rows.get(updatedId)?.tags ?? [])].sort()).toEqual(
      [...topicTags(96), userTopic, `pack:id:${packId}`, "pack:record:one", "pack:version:3.0.0-rc.1"].sort(),
    );
    expect(readPackLedger(packId)).toMatchObject({ version, records: { one: { memoryId: updatedId } } });
    writes.length = 0;
    expect((await reconcileInstalledPack(client, packDir)).actions).toEqual([
      { key: "one", memoryId: updatedId, action: "noop" },
    ]);
    expect(writes).toEqual([]);
  });

  it.each([
    ["space at the limit", `${"A".repeat(99)} B`, "a".repeat(99)],
    ["lowercase expansion at the limit", `${"A".repeat(99)}İ`, `${"a".repeat(99)}i`],
    ["Python-only whitespace", "\u0085TOPIC,ONE\u001f", "topic-one"],
  ])("reads back the sent tag after a version write with %s", async (_case, source, expected) => {
    const { client, rows, writes } = exactDuplicateServer();
    await reconcileInstalledPack(client, packDir);
    writePack("2.0.0", { ...record, content: "Changed fixture body.", tags: [source], revision: 2 });

    await reconcileInstalledPack(client, packDir);

    expect(rows.get(updatedId)?.tags).toContain(expected);
    expect(rows.get(updatedId)?.tags).toContain(userTopic);
    expect(readPackLedger(packId)?.records.one?.memoryId).toBe(updatedId);
    writes.length = 0;
    expect((await reconcileInstalledPack(client, packDir)).actions[0]?.action).toBe("noop");
    expect(writes).toEqual([]);
  });

  it("refuses a listed row with both requested and foreign pack ownership before writing", async () => {
    const tags = [userTopic, `pack:id:${packId}`, "pack:id:foreign-fixture", "pack:record:one", "pack:version:1.0.0"];
    const { client, rows, writes } = exactDuplicateServer(tags);

    await expect(reconcileInstalledPack(client, packDir)).rejects.toThrow(/ownership/i);
    await expect(uninstallPack(client, packId, { confirm: true })).rejects.toThrow(/ownership/i);
    expect(writes).toEqual([]);
    expect(rows.get(userId)?.tags).toEqual(tags);
    expect(readPackLedger(packId)).toBeUndefined();
  });

  it("leaves an exact duplicate owned by another pack untouched", async () => {
    const tags = [userTopic, "pack:id:foreign-fixture", "pack:record:one", "pack:version:1.0.0"];
    const { client, rows, writes } = exactDuplicateServer(tags);

    await expect(reconcileInstalledPack(client, packDir)).rejects.toThrow("memory_store failed for one");
    expect(writes.map(({ name }) => name)).toEqual(["memory_store"]);
    expect(rows.get(userId)?.tags).toEqual(tags);
    expect(readPackLedger(packId)).toBeUndefined();
  });
});

describe("pack records that upstream refuses as similar to a user memory", () => {
  const pack = loadMemoryPackFromDir(fixtureDir);
  const refused = pack.records[0];
  const userMemory = { content_hash: "deadbeef00112233", content: "My own note about the same topic.", tags: ["mine"] };

  // A fake memory service: semantic dedup refuses the first pack record as
  // similar to the user's memory and stores every other record.
  function similarServer() {
    const rows = [{ ...userMemory, tags: [...userMemory.tags] }];
    const writes: Array<{ name: string; args: Record<string, unknown> }> = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        const { name, arguments: args } = JSON.parse(String(init?.body)).params as {
          name: string;
          arguments: Record<string, unknown>;
        };
        const reply = (text: string, isError = false) =>
          Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) },
          });
        if (name === "memory_list") {
          const wanted = args.tags as string[];
          const memories = rows.filter((row) => wanted.every((tag) => row.tags.includes(tag)));
          return reply(JSON.stringify({ memories }));
        }
        writes.push({ name, args });
        if (name === "memory_store") {
          if (args.content === refused.content) {
            return reply(
              `Error storing memory: Duplicate content detected (semantically similar to ${userMemory.content_hash})`,
              true,
            );
          }
          const hash = `feed${String(rows.length).padStart(12, "0")}`;
          const tags = (args.metadata as { tags: string[] }).tags;
          rows.push({ content_hash: hash, content: String(args.content), tags });
          return reply(`Memory stored successfully (hash: ${hash})`);
        }
        if (name === "memory_update") {
          const row = rows.find((candidate) => candidate.content_hash === args.content_hash);
          if (!row) return reply("Error: Memory not found", true);
          const updates = args.updates as { content: string; tags: string[] };
          row.content = updates.content;
          row.tags = updates.tags;
          return reply("Successfully updated memory metadata.");
        }
        return reply("[]");
      },
    });
    return { client, rows, writes };
  }

  it("reports the record as not stored and leaves the user memory byte-identical across install and update", async () => {
    const { client, rows, writes } = similarServer();

    const install = await reconcileInstalledPack(client, fixtureDir);
    expect(install.actions.find((action) => action.key === refused.key)).toEqual({
      key: refused.key,
      action: "skip",
      similarTo: userMemory.content_hash,
    });
    const ledger = ledgers.get(pack.manifest.id) as { records: Record<string, unknown> };
    expect(ledger.records[refused.key]).toBeUndefined();

    const update = await reconcileInstalledPack(client, fixtureDir);
    expect(update.actions.find((action) => action.key === refused.key)?.action).toBe("skip");

    expect(rows[0]).toEqual(userMemory);
    expect(writes.filter((write) => write.args.content_hash === userMemory.content_hash)).toEqual([]);
  });

  it("drops a ledger entry that an older client mapped to the user memory, without updating it", async () => {
    const { client, rows, writes } = similarServer();
    ledgers.set(pack.manifest.id, {
      packId: pack.manifest.id,
      version: pack.manifest.version,
      fingerprint: pack.manifest.fingerprint,
      packPath: fixtureDir,
      installedAt: "2026-01-01T00:00:00.000Z",
      records: {
        [refused.key]: {
          memoryId: userMemory.content_hash,
          revision: refused.revision,
          sourceFingerprint: refused.sourceFingerprint,
          contentFingerprint: "sha256:stale",
        },
      },
    });

    await reconcileInstalledPack(client, fixtureDir);

    expect(rows[0]).toEqual(userMemory);
    expect(writes.some((write) => write.name === "memory_update")).toBe(false);
    const ledger = ledgers.get(pack.manifest.id) as { records: Record<string, unknown> };
    expect(ledger.records[refused.key]).toBeUndefined();
  });
});

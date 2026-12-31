import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFetchMemoryMcpClient, McpToolError, type MemoryMcpClient } from "./mcp-client.js";
import {
  checkProjectMemorySync,
  claudeProjectDirToSlug,
  discoverClaudeProjectMemoryStores,
  forgetAllMissingProjectMemoryStores,
  forgetMissingProjectMemoryStore,
  projectMemorySourceTag,
  resolveClaudeProjectsDir,
  syncClaudeProjectMemories,
} from "./project-sync.js";
import * as syncLedger from "./project-sync-ledger.js";
import {
  acquireStoreSyncLock,
  type ProjectMemorySyncLedger,
  readProjectMemorySyncLedger,
  writeProjectMemorySyncLedger,
} from "./project-sync-ledger.js";

const tempDirs: string[] = [];

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "agentbrew-project-memory-"));
  tempDirs.push(root);
  return root;
}

function writeStore(projectsDir: string, projectName: string, files: Record<string, string>): string {
  const store = join(projectsDir, projectName, "memory");
  mkdirSync(store, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(store, name), content, "utf-8");
  }
  return store;
}

function client(options: { initialize?: boolean; onSave?: (tags: string[]) => Promise<void> } = {}): MemoryMcpClient {
  const rows: Awaited<ReturnType<MemoryMcpClient["tagMatch"]>> = [];
  return {
    initialize: vi.fn(async () => options.initialize ?? true),
    requireMemoryStore: vi.fn(async () => {}),
    bootstrapProfileEnabled: vi.fn(async () => true),
    tagMatch: vi.fn(async (tags: string[]) => rows.filter((row) => tags.every((tag) => row.tags.includes(tag)))),
    memorySearch: vi.fn(async () => []),
    memoryStore: vi.fn<MemoryMcpClient["memoryStore"]>(async (content, tags, _, metadata) => {
      await options.onSave?.(tags);
      rows.push({ id: content, content, tags, metadata });
      return content;
    }),
    memoryUpdate: vi.fn(async () => undefined),
    memoryDelete: vi.fn(async () => true),
  };
}

// The ledger keeps other roots' entries, so no test may see another test's ledger.
beforeEach(() => {
  vi.stubEnv("XDG_STATE_HOME", join(fixtureRoot(), "state"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("#3132 keeps a long-running store owner and protects its successor from a late release", () => {
  const path = join(fixtureRoot(), "ledger");
  const release = acquireStoreSyncLock("store", path)!;
  const old = new Date(Date.now() - 3_700_000);
  utimesSync(`${path}.store.sync.lock`, old, old);
  expect(acquireStoreSyncLock("store", path)).toBeUndefined();
  release();
  const next = acquireStoreSyncLock("store", path)!;
  release();
  expect(acquireStoreSyncLock("store", path)).toBeUndefined();
  next();
});

describe("Claude project-memory discovery", () => {
  it("keeps the historical Claude project slug convention", () => {
    expect(claudeProjectDirToSlug("-proj-alpha")).toBe("proj-alpha");
    expect(claudeProjectDirToSlug("-Users-alice-apps-example-app")).toBe("example-app");
    expect(claudeProjectDirToSlug("-")).toBe("unknown");
  });

  it("discovers populated direct markdown stores and skips empty or nested files", () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha", "MEMORY.md": "index" });
    writeStore(projects, "-proj-empty", {});
    const nested = join(projects, "-proj-alpha", "memory", "nested");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "ignored.md"), "ignored", "utf-8");

    const stores = discoverClaudeProjectMemoryStores(projects);

    expect(stores).toHaveLength(1);
    expect(stores[0]).toMatchObject({ slug: "proj-alpha", fileCount: 2 });
    expect(stores[0]?.fingerprint).toMatch(/^sha256:/u);
    expect(stores[0]?.id).toMatch(/^sha256:/u);
  });

  it("honors AgentBrew and compatibility project-root environment names", () => {
    expect(resolveClaudeProjectsDir({ AGENTBREW_CLAUDE_PROJECTS_DIR: "/agentbrew" }, "/home/test")).toBe("/agentbrew");
    expect(resolveClaudeProjectsDir({ DOTFILES_CLAUDE_PROJECTS_DIR: "/dotfiles" }, "/home/test")).toBe("/dotfiles");
  });
});

describe("syncClaudeProjectMemories", () => {
  it("plans populated stores without writing in dry-run mode", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });
    const memoryClient = client();

    const result = await syncClaudeProjectMemories({ projectsDir: projects, dryRun: true, client: memoryClient });

    expect(result).toMatchObject({ stores: 1, synced: 1, skipped: 0, status: "ok" });
    expect(result.results).toEqual([{ slug: "proj-alpha", files: 1, status: "would-sync" }]);
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
  });

  it("uses the managed client schema and records non-content sync evidence", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const store = writeStore(projects, "-proj-alpha", { "fact.md": "alpha fact" });
    const memoryClient = client();
    let ledger: ProjectMemorySyncLedger | undefined;

    const result = await syncClaudeProjectMemories({
      projectsDir: projects,
      client: memoryClient,
      now: () => new Date("2026-09-24T12:00:00.000Z"),
      writeLedger: (next) => {
        ledger = next;
      },
    });

    expect(result).toMatchObject({ stores: 1, synced: 1, skipped: 0, status: "ok" });
    expect(memoryClient.memoryStore).toHaveBeenCalledWith(
      "alpha fact",
      ["claude-project-memory", expect.stringMatching(/^project-source:sha256:/u), "project:proj-alpha"],
      expect.any(String),
      expect.objectContaining({ source: join(store, "fact.md"), position: 0 }),
    );
    expect(ledger).toMatchObject({
      version: 1,
      status: "ok",
      lastSuccessfulAt: "2026-09-24T12:00:00.000Z",
    });
    expect(JSON.stringify(ledger)).not.toContain(store);
    expect(JSON.stringify(ledger)).not.toContain("alpha fact");
  });

  it("skips unchanged stores without contacting the daemon and force resends them", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });
    writeStore(projects, "-proj-beta", { "fact.md": "beta" });
    let ledger: ProjectMemorySyncLedger | undefined;

    await syncClaudeProjectMemories({
      projectsDir: projects,
      client: client(),
      writeLedger: (next) => {
        ledger = next;
      },
    });

    const idleClient = client();
    const unchanged = await syncClaudeProjectMemories({
      projectsDir: projects,
      ledger,
      client: idleClient,
      writeLedger: () => undefined,
    });

    expect(unchanged).toMatchObject({ stores: 2, synced: 0, skipped: 0, unchanged: 2, status: "ok" });
    expect(unchanged.results.map((result) => result.status)).toEqual(["unchanged", "unchanged"]);
    expect(idleClient.requireMemoryStore).not.toHaveBeenCalled();
    expect(idleClient.memoryStore).not.toHaveBeenCalled();

    const forcedClient = client();
    const forced = await syncClaudeProjectMemories({
      projectsDir: projects,
      ledger,
      force: true,
      client: forcedClient,
      writeLedger: () => undefined,
    });

    expect(forced).toMatchObject({ stores: 2, synced: 2, skipped: 0, unchanged: 0, status: "ok" });
    expect(forcedClient.memoryStore).toHaveBeenCalledTimes(2);
  });

  it("uses distinct hashed provenance tags when readable project labels collide", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const aliceStore = writeStore(projects, "-Users-alice-apps-shared", { "fact.md": "alice fact" });
    const bobStore = writeStore(projects, "-Users-bob-apps-shared", { "fact.md": "bob fact" });
    const saved: { tags: string[] }[] = [];
    let ledger: ProjectMemorySyncLedger | undefined;

    await syncClaudeProjectMemories({
      projectsDir: projects,
      client: client({
        onSave: async (tags) => {
          saved.push({ tags });
        },
      }),
      writeLedger: (next) => {
        ledger = next;
      },
    });

    const sourceTags = saved.map((options) => options.tags.find((tag) => tag.startsWith("project-source:")));
    expect(saved.map((options) => options.tags.at(-1))).toEqual(["project:shared", "project:shared"]);
    expect(sourceTags[0]).toMatch(/^project-source:sha256:/u);
    expect(sourceTags[1]).toMatch(/^project-source:sha256:/u);
    expect(sourceTags[0]).not.toBe(sourceTags[1]);
    expect(projectMemorySourceTag(discoverClaudeProjectMemoryStores(projects)[0]!)).toBe(sourceTags[0]);

    const evidence = JSON.stringify({ ledger, tags: saved.map((options) => options.tags) });
    expect(evidence).not.toContain(aliceStore);
    expect(evidence).not.toContain(bobStore);
    expect(evidence).not.toContain("alice fact");
    expect(evidence).not.toContain("bob fact");
  });

  it("degrades without throwing when the daemon is unavailable", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });
    let ledger: ProjectMemorySyncLedger | undefined;

    const result = await syncClaudeProjectMemories({
      projectsDir: projects,
      client: client({ initialize: false }),
      now: () => new Date("2026-09-24T12:00:00.000Z"),
      writeLedger: (next) => {
        ledger = next;
      },
    });

    expect(result).toMatchObject({ stores: 1, synced: 0, skipped: 1, status: "degraded" });
    expect(result.results[0]).toMatchObject({ status: "skipped", detail: "daemon-unavailable" });
    expect(ledger).toMatchObject({ status: "degraded" });
  });

  it("reports a memory_store tool error as a failure and does not advance the ledger", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });
    let ledger: ProjectMemorySyncLedger | undefined;
    const memoryClient = createFetchMemoryMcpClient({
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(String(init?.body)) as { id?: number; method?: string; params?: { name?: string } };
        const answer =
          request.method === "tools/list"
            ? { tools: [{ name: "memory_store" }] }
            : request.params?.name === "memory_store"
              ? { content: [{ type: "text", text: "embedding model failed to load" }], isError: true }
              : { content: [{ type: "text", text: JSON.stringify({ memories: [] }) }] };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id ?? 1, result: answer }), { status: 200 });
      },
    });

    const result = await syncClaudeProjectMemories({
      projectsDir: projects,
      client: memoryClient,
      now: () => new Date("2026-09-24T12:00:00.000Z"),
      writeLedger: (next) => {
        ledger = next;
      },
    });

    expect(result).toMatchObject({ stores: 1, synced: 0, skipped: 1, status: "degraded" });
    expect(result.results[0]).toMatchObject({
      status: "skipped",
      detail: "tool-error",
      error: "memory_store failed: embedding model failed to load",
    });
    expect(ledger).toMatchObject({ status: "degraded" });
    // The store is remembered, but nothing is recorded as synced.
    expect(Object.values(ledger!.stores)).toEqual([
      {
        fingerprint: "",
        fileCount: 1,
        chunksStored: 0,
        projectFolder: expect.any(String),
        projectsRoot: realpathSync(projects),
        lastSyncedAt: new Date(0).toISOString(),
      },
    ]);
    expect(ledger?.lastSuccessfulAt).toBeUndefined();
  });

  it("does not make a successful save fail when sync evidence cannot be written", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });

    await expect(
      syncClaudeProjectMemories({
        projectsDir: projects,
        client: client(),
        writeLedger: () => {
          throw new Error("read-only state directory");
        },
      }),
    ).resolves.toMatchObject({ status: "ok", synced: 1 });
  });

  it("retains partial success evidence and leaves failed stores eligible for retry", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const alphaStore = writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });
    const betaStore = writeStore(projects, "-proj-beta", { "fact.md": "beta" });
    let ledger: ProjectMemorySyncLedger | undefined;

    await syncClaudeProjectMemories({
      projectsDir: projects,
      client: client(),
      now: () => new Date("2026-09-24T12:00:00.000Z"),
      writeLedger: (next) => {
        ledger = next;
      },
    });
    const previous = ledger!;
    writeFileSync(join(alphaStore, "fact.md"), "changed alpha", "utf-8");
    writeFileSync(join(betaStore, "fact.md"), "changed beta", "utf-8");

    let call = 0;
    await syncClaudeProjectMemories({
      projectsDir: projects,
      ledger: previous,
      now: () => new Date("2026-09-24T13:00:00.000Z"),
      client: client({
        onSave: async () => {
          call += 1;
          if (call === 2) throw new Error("daemon unavailable");
        },
      }),
      writeLedger: (next) => {
        ledger = next;
      },
    });

    expect(ledger).toMatchObject({
      status: "degraded",
      lastSuccessfulAt: "2026-09-24T12:00:00.000Z",
    });
    expect(checkProjectMemorySync({ projectsDir: projects, ledger })).toMatchObject({ status: "drifted", stale: 1 });
  });

  it("marks changed or failed project stores as drifted without reading memory content", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const store = writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });
    let ledger: ProjectMemorySyncLedger | undefined;

    await syncClaudeProjectMemories({
      projectsDir: projects,
      client: client(),
      now: () => new Date("2026-09-24T12:00:00.000Z"),
      writeLedger: (next) => {
        ledger = next;
      },
    });
    expect(ledger).toBeDefined();
    expect(checkProjectMemorySync({ projectsDir: projects, ledger })).toMatchObject({ status: "ok", stale: 0 });

    writeFileSync(join(store, "fact.md"), "changed alpha fact", "utf-8");
    expect(checkProjectMemorySync({ projectsDir: projects, ledger })).toMatchObject({ status: "drifted", stale: 1 });
  });

  it("does not mark unchanged stores stale after a later degraded attempt", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });
    let ledger: ProjectMemorySyncLedger | undefined;

    await syncClaudeProjectMemories({
      projectsDir: projects,
      client: client(),
      writeLedger: (next) => {
        ledger = next;
      },
    });

    expect(ledger).toBeDefined();
    expect(
      checkProjectMemorySync({
        projectsDir: projects,
        ledger: { ...ledger!, status: "degraded" },
      }),
    ).toMatchObject({ status: "ok", stale: 0 });
  });

  it("uses force as the same metadata-only selection rule for sync checks", () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": "alpha" });

    expect(checkProjectMemorySync({ projectsDir: projects, force: true })).toMatchObject({
      stores: 1,
      stale: 1,
      status: "drifted",
    });
  });

  it("keeps both stores when two syncs write the shared ledger at once", async () => {
    // Each round starts two syncs that read the same ledger, then lets them
    // finish in the opposite order to their start. The cross-process race is
    // covered in project-sync-ledger.test.ts.
    for (let round = 0; round < 20; round += 1) {
      const root = fixtureRoot();
      vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
      const firstProjects = join(root, "first");
      const secondProjects = join(root, "second");
      writeStore(firstProjects, "-proj-alpha", { "fact.md": "alpha" });
      writeStore(secondProjects, "-proj-beta", { "fact.md": "beta", "more.md": "other" });
      let releaseFirst: () => void = () => undefined;
      const firstGate = new Promise<void>((resolveGate) => {
        releaseFirst = resolveGate;
      });
      const first = syncClaudeProjectMemories({
        projectsDir: firstProjects,
        client: client({
          onSave: async () => {
            await firstGate;
          },
        }),
      });
      const second = await syncClaudeProjectMemories({
        projectsDir: secondProjects,
        client: client(),
      });
      releaseFirst();
      const firstResult = await first;

      expect([firstResult.status, second.status]).toEqual(["ok", "ok"]);
      const ledger = readProjectMemorySyncLedger();
      expect(Object.values(ledger?.stores ?? {}).map((store) => store.chunksStored)).toEqual(
        expect.arrayContaining([1, 2]),
      );
      expect(Object.keys(ledger?.stores ?? {})).toHaveLength(2);
    }
  });
});

describe("stale file versions", () => {
  type Row = { id: string; content: string; tags: string[]; metadata: { source: string } };
  /** Long enough that the service's chunker keeps it (its minimum is 100 characters). */
  const long = (label: string) => `${label} ${"durable project fact ".repeat(6)}`.trim();

  /** A synthetic memory service: one row per distinct file text. Saving never retires old rows. */
  function fakeService() {
    const rows = new Map<string, Row>();
    const save = (directory: string, name: string, tags: string[]) => {
      const source = join(directory, name);
      const content = readFileSync(source, "utf-8");
      if (!rows.has(content)) rows.set(content, { id: content, content, tags, metadata: { source } });
    };
    const memoryClient: MemoryMcpClient = {
      ...client(),
      memoryStore: async (content, tags, _, metadata) => {
        if (!rows.has(content)) rows.set(content, { id: content, content, tags, metadata: metadata! });
        return content;
      },
      tagMatch: async (tags) => [...rows.values()].filter((row) => tags.every((tag) => row.tags.includes(tag))),
      memoryDelete: vi.fn(async (id: string) => rows.delete(id)),
    };
    return { rows, memoryClient, save };
  }

  async function sync(projectsDir: string, memoryClient: MemoryMcpClient, ledger?: ProjectMemorySyncLedger) {
    let next: ProjectMemorySyncLedger | undefined;
    const result = await syncClaudeProjectMemories({
      projectsDir,
      client: memoryClient,
      ...(ledger ? { ledger } : {}),
      writeLedger: (written) => {
        next = written;
      },
    });
    return { result, ledger: next! };
  }

  /** Sync once, then edit `fact.md`. */
  async function edited(files: Record<string, string>, next = long("alpha v2")) {
    const projects = join(fixtureRoot(), "projects");
    const store = writeStore(projects, "-proj-alpha", files);
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    writeFileSync(join(store, "fact.md"), next, "utf-8");
    return { projects, store, service, first };
  }

  const contents = (rows: Map<string, Row>) => [...rows.keys()].sort();

  function httpService(mode: "missing" | "supported" | "rpc" | "partial" | "unsupported-copy", hidden: string[] = []) {
    const calls: string[] = [];
    const writes: { content: string; metadata: { source: string; position?: number; tags: string[] } }[] = [];
    const rows = new Map<string, (typeof writes)[number]>();
    const memoryClient = createFetchMemoryMcpClient({
      fetchImpl: async (_, init) => {
        const { id, method, params } = JSON.parse(String(init?.body));
        calls.push(params?.name ?? method);
        const reply = (result: unknown, error?: unknown) => Response.json({ jsonrpc: "2.0", id, result, error });
        if (method === "initialize") return reply({ serverInfo: { version: "14.1.0" } });
        if (method === "tools/list") return reply({ tools: mode === "missing" ? [] : [{ name: "memory_store" }] });
        if (params?.name === "memory_list")
          return reply({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  memories: [...rows].map(([content_hash, { content, metadata }]) => ({
                    content_hash,
                    content,
                    tags: metadata.tags,
                    metadata,
                  })),
                }),
              },
            ],
          });
        if (params?.name === "memory_delete") {
          rows.delete(params.arguments.content_hash);
          return reply({ content: [{ type: "text", text: "Memory deleted successfully" }] });
        }
        if (params?.name === "memory_store" && mode !== "rpc") {
          const piece = params.arguments;
          writes.push(piece);
          if (mode === "partial" && writes.length === 2)
            return reply({ isError: true, content: [{ type: "text", text: "write failed" }] });
          const existing = [...rows].find(
            ([, row]) => row.content.trim().toLowerCase() === piece.content.trim().toLowerCase(),
          );
          const hash = existing?.[0] ?? String(writes.length).padStart(64, "a");
          if (existing || hidden.includes(piece.content) || mode === "unsupported-copy")
            return reply({
              isError: true,
              content: [{ type: "text", text: "Duplicate content detected (exact match)" }],
            });
          rows.set(hash, piece);
          return reply({ content: [{ type: "text", text: `Memory stored successfully (hash: ${hash})` }] });
        }
        if (method === "tools/call")
          return reply(undefined, { code: -32601, message: `Method not found: ${params.name}` });
        return reply({});
      },
    });
    return { memoryClient, calls, writes, rows };
  }

  it.each([
    "missing",
    "supported",
    "rpc",
  ] as const)("checks once and protects a missing folder when HTTP storage is %s", async (mode) => {
    const projects = fixtureRoot();
    const missing = writeStore(projects, "gone", { "old.md": "old" });
    const first = await sync(projects, fakeService().memoryClient);
    rmSync(missing, { recursive: true });
    for (const name of ["alpha", "beta"]) writeStore(projects, name, { "fact.md": long(name) });
    const { memoryClient, calls, writes } = httpService(mode);
    const { result, ledger } = await sync(projects, memoryClient, first.ledger);
    expect(calls.filter((x) => x === "tools/list")).toHaveLength(1);
    expect(calls).not.toContain("memory_ingest");
    expect(calls).not.toContain("memory_delete");
    expect(result.synced).toBe(mode === "supported" ? 2 : 0);
    expect(checkProjectMemorySync({ projectsDir: projects, ledger })).toMatchObject({
      stale: mode === "supported" ? 1 : 3,
      missingFolders: ["gone"],
    });
    expect(result.results.filter((r) => r.detail === "daemon-unavailable")).toHaveLength(0);
    const errors = result.results.flatMap((r) => r.error ?? []);
    if (mode === "supported") {
      expect(writes).toHaveLength(2);
      expect(writes[0]).toMatchObject({
        conversation_id: expect.any(String),
        auto_extract: false,
        metadata: { type: "reference", position: 0 },
      });
    } else {
      expect(errors).toEqual([expect.stringContaining(mode === "rpc" ? "Method not found: memory_store" : "14.1.0")]);
      expect(errors[0]).toContain("memory_store");
      expect(calls.filter((x) => x === "memory_store")).toHaveLength(mode === "rpc" ? 1 : 0);
    }
  });
  it("sends no requests to a remote service even with pending edits", async () => {
    const projectsDir = fixtureRoot();
    for (const name of ["alpha", "beta"]) writeStore(projectsDir, name, { "fact.md": "private fixture" });
    const { memoryClient, calls } = httpService("supported");
    const result = await syncClaudeProjectMemories({
      projectsDir,
      client: memoryClient,
      env: { AGENTBREW_MEMORY_MCP_URL: "https://remote.example.com/mcp" },
    });
    expect(calls).toEqual([]);
    expect(result.results.flatMap((r) => r.error ?? [])).toEqual([expect.stringContaining("on this machine")]);
    expect(result.synced).toBe(0);
  });

  it.each(["case", "move", "edit"] as const)("keeps exactly one saved copy after a %s change", async (mode) => {
    const projects = fixtureRoot();
    const { memoryClient, rows, calls } = httpService("supported");
    const original = "use the queue";
    const store = writeStore(projects, "alpha", { "fact.md": original });
    const first = await sync(projects, memoryClient);
    const path = join(store, "fact.md");
    if (mode === "move") rmSync(path);
    const next = mode === "edit" ? "use a different queue" : mode === "case" ? "Use The Queue" : "  Use The Queue  ";
    writeFileSync(mode === "move" ? join(store, "other.md") : path, next);
    if (mode === "case") utimesSync(path, 100, 100);
    const second = await sync(projects, memoryClient, first.ledger);
    expect([...rows.values()].map((row) => row.content)).toEqual([mode === "edit" ? next : original]);
    expect(second.result.synced).toBe(1);
    expect(calls.includes("memory_delete")).toBe(mode === "edit");
  });

  it("does not accept a duplicate refusal without a surviving matching row", async () => {
    const projects = fixtureRoot();
    writeStore(projects, "alpha", { "fact.md": "missing copy" });
    const service = httpService("unsupported-copy");
    const { result } = await sync(projects, service.memoryClient);
    expect(result.synced).toBe(0);
    expect(result.results[0]?.unsaved).toEqual(["fact.md"]);
  });

  const halves = [`${"A".repeat(999)} `, "B".repeat(1000)];
  const hidden = halves.join("");

  it("keeps readable halves through unchanged, forced and partial edits until their text changes", async () => {
    const projects = fixtureRoot();
    const dir = writeStore(projects, "alpha", { "fact.md": hidden + long("tail") });
    const { memoryClient, writes, rows } = httpService("supported", [hidden]);
    const first = await sync(projects, memoryClient);
    expect(first.result.synced).toBe(1);
    expect(writes.slice(2).map((w) => w.content)).toEqual(halves);
    for (const part of writes.slice(2)) {
      expect(part.metadata.source).toBe(writes[0].metadata.source);
      expect(part.metadata.tags).toEqual(writes[0].metadata.tags);
    }
    expect((await sync(projects, memoryClient, first.ledger)).result.unchanged).toBe(1);
    const forced = await syncClaudeProjectMemories({
      projectsDir: projects,
      client: memoryClient,
      ledger: first.ledger,
      force: true,
      writeLedger: () => {},
    });
    expect(forced.results[0]).toMatchObject({ status: "synced" });
    expect(forced.results[0]?.deleted ?? 0).toBe(0);
    writeFileSync(join(dir, "fact.md"), hidden + long("changed tail"));
    const edited = await sync(projects, memoryClient, first.ledger);
    expect(edited.result.synced).toBe(1);
    expect(writes.filter((w) => halves.includes(w.content))).toHaveLength(2);
    expect([...rows.values()].map((r) => r.content).sort()).toEqual([...halves, long("changed tail")].sort());
    writeFileSync(join(dir, "fact.md"), long("replacement"));
    const last = await sync(projects, memoryClient, edited.ledger);
    expect(last.result.synced).toBe(1);
    expect([...rows.values()].map((r) => r.content)).toEqual([long("replacement")]);
  });

  it("restores a missing half without splitting a surrogate pair or rewriting the surviving half", async () => {
    const projects = fixtureRoot();
    const text = "abc🌱def";
    writeStore(projects, "alpha", { "fact.md": text });
    const { memoryClient, writes, rows } = httpService("supported", [text]);
    const first = await sync(projects, memoryClient);
    expect(first.result.synced).toBe(1);
    expect(writes.slice(1).map((w) => w.content)).toEqual(["abc🌱", "def"]);
    rows.delete([...rows.keys()][0]);
    const next = await sync(projects, memoryClient);
    expect(next.result.synced).toBe(1);
    expect(writes.slice(3).map((w) => w.content)).toEqual([text, "abc🌱"]);
    expect(rows.size).toBe(2);
  });

  it("keeps both halves when another file still uses the hidden text", async () => {
    const projects = fixtureRoot();
    const dir = writeStore(projects, "alpha", { "fact.md": hidden });
    const { memoryClient, rows } = httpService("supported", [hidden]);
    const first = await sync(projects, memoryClient);
    writeFileSync(join(dir, "shared.md"), hidden);
    writeFileSync(join(dir, "fact.md"), long("replacement"));
    const next = await sync(projects, memoryClient, first.ledger);
    expect(next.result.synced).toBe(1);
    expect([...rows.values()].map((r) => r.content)).toEqual(expect.arrayContaining(halves));
  });

  it.each(["exact", "similar"])("stops after one split when a half has a missing %s match", async (mode) => {
    const projects = fixtureRoot();
    writeStore(projects, "alpha", { "fact.md": hidden });
    const { memoryClient, writes } = httpService("supported", [hidden, halves[1]]);
    const save = memoryClient.memoryStore;
    if (mode === "similar")
      memoryClient.memoryStore = async (...args) => (args[0] === halves[1] ? undefined : save(...args));
    const { result } = await sync(projects, memoryClient);
    expect(result.results[0]).toMatchObject({
      status: "skipped",
      unsaved: ["fact.md"],
      unsavedReasons: { "fact.md": expect.stringMatching(/replaced copy.*edit.*sync/i) },
    });
    expect(writes.map((w) => w.content)).toEqual(mode === "exact" ? [hidden, ...halves] : [hidden, halves[0]]);
  });

  it("does not blame readable halves when a different piece is refused as similar", async () => {
    const projects = fixtureRoot();
    const tail = long("similar tail");
    writeStore(projects, "alpha", { "fact.md": hidden + tail });
    const { memoryClient, rows } = httpService("supported", [hidden]);
    const save = memoryClient.memoryStore;
    memoryClient.memoryStore = async (...args) => (args[0] === tail ? undefined : save(...args));
    const { result } = await sync(projects, memoryClient);
    expect(result.results[0]).toMatchObject({
      status: "skipped",
      unsaved: ["fact.md"],
      unsavedReasons: { "fact.md": "could not confirm saved text" },
    });
    expect([...rows.values()].map((row) => row.content)).toEqual(halves);
  });

  it("keeps the same service calls for a readable duplicate", async () => {
    const projects = fixtureRoot();
    writeStore(projects, "alpha", { "fact.md": hidden });
    const { memoryClient, calls } = httpService("supported");
    const expected = [
      "initialize",
      "notifications/initialized",
      "tools/list",
      "memory_list",
      "memory_store",
      "memory_list",
    ];
    await sync(projects, memoryClient);
    expect(calls.splice(0)).toEqual(expected);
    const { ledger } = await sync(projects, memoryClient);
    expect(calls.splice(0)).toEqual(expected);
    const { result } = await sync(projects, memoryClient, ledger);
    expect(result.unchanged).toBe(1);
    expect(calls).toEqual([]);
  });

  it("confirms a new readable blank note without sending it", async () => {
    const projects = fixtureRoot();
    writeStore(projects, "alpha", { "empty.md": " \n " });
    const { memoryClient, writes } = httpService("supported");
    const first = await sync(projects, memoryClient);
    expect(first.result.synced).toBe(1);
    expect(checkProjectMemorySync({ projectsDir: projects, ledger: first.ledger }).stale).toBe(0);
    expect(writes).toEqual([]);
  });

  it("explains why a blank edit keeps old rows and stays pending", async () => {
    const { projects, first, service } = await edited({ "fact.md": "keep this" }, "");
    const second = await sync(projects, service.memoryClient, first.ledger);
    expect(second.result.results[0]).toMatchObject({
      detail: "not-saved",
      unsaved: ["fact.md"],
      unsavedReasons: { "fact.md": "blank file, old rows kept" },
    });
    expect(contents(service.rows)).toEqual(["keep this"]);
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  it("retires old pieces across shifted boundaries only after complete coverage", async () => {
    const projects = fixtureRoot();
    const { memoryClient, rows, writes } = httpService("supported");
    const original = ["a", "b", "c", "d", "e"].map((c) => c.repeat(1000)).join("");
    const store = writeStore(projects, "alpha", { "fact.md": original });
    const first = await sync(projects, memoryClient);
    expect(rows.size).toBe(3);
    const next = original.slice(0, 10) + "x".repeat(300) + original.slice(10);
    writeFileSync(join(store, "fact.md"), next);
    const second = await sync(projects, memoryClient, first.ledger);
    expect(second.result.synced).toBe(1);
    expect([...rows.values()].map((row) => row.content)).toEqual(writes.slice(3).map((row) => row.content));
    expect([...rows.values()].map((row) => row.content).join("")).toBe(next);
    expect(rows.size).toBe(3);
  });

  it("keeps every previous piece if shifted replacements have a gap", async () => {
    const projects = fixtureRoot();
    const service = fakeService();
    const original = ["a", "b", "c", "d", "e"].map((c) => c.repeat(1000)).join("");
    const store = writeStore(projects, "alpha", { "fact.md": original });
    const first = await sync(projects, service.memoryClient);
    const previous = contents(service.rows);
    writeFileSync(join(store, "fact.md"), `${"x".repeat(300)}${original}`);
    const incomplete: MemoryMcpClient = {
      ...service.memoryClient,
      memoryStore: async (...args) => (args[3]?.position === 1 ? undefined : service.memoryClient.memoryStore(...args)),
    };
    const second = await sync(projects, incomplete, first.ledger);
    expect(contents(service.rows)).toEqual(expect.arrayContaining(previous));
    expect(second.result.synced).toBe(0);
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  it("keeps an unreadable file pending and sends no replacement", async () => {
    const { projects, store, first, service } = await edited({ "fact.md": long("old") });
    const save = vi.spyOn(service.memoryClient, "memoryStore");
    const client = {
      ...service.memoryClient,
      tagMatch: async (tags: string[]) => {
        rmSync(join(store, "fact.md"), { force: true });
        return service.memoryClient.tagMatch(tags);
      },
    };
    const second = await sync(projects, client, first.ledger);
    expect(save).not.toHaveBeenCalled();
    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(second.result.results[0]).toMatchObject({ unsavedReasons: { "fact.md": "could not read file" } });
    expect(second.result.results[0]?.unsaved).toEqual(["fact.md"]);
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  it("accepts exact text held under other tags without changing its owner", async () => {
    const projects = fixtureRoot();
    const { memoryClient, rows, calls } = httpService("supported");
    for (const name of ["alpha", "beta"]) writeStore(projects, name, { "fact.md": long("shared") });
    const { result } = await sync(projects, memoryClient);
    expect(result.synced).toBe(2);
    expect(rows.size).toBe(1);
    expect(calls).not.toContain("memory_update");
  });

  it("does not mark a short note saved when the new row is absent", async () => {
    const projects = fixtureRoot();
    writeStore(projects, "alpha", { "fact.md": "tiny" });
    const { result } = await sync(projects, { ...client(), tagMatch: async () => [] });
    expect(result.results[0]?.unsaved).toEqual(["fact.md"]);
  });

  it("keeps every line and the old row through a second-piece failure, then retries without duplicates", async () => {
    const text = `${"a".repeat(1999)}🎈${"b".repeat(1700)}\n\n## Last\n${"c".repeat(800)}\n\nend`;
    const { projects, store, first } = await edited({ "fact.md": long("old"), "same.md": "unchanged" }, text);
    const { memoryClient, rows, writes, calls } = httpService("partial");
    const source = join(store, "fact.md");
    const tags = [
      "claude-project-memory",
      projectMemorySourceTag(discoverClaudeProjectMemoryStores(projects)[0]!),
      "project:proj-alpha",
    ];
    // Legacy memory_ingest rows had a source path but no piece position.
    rows.set("abc", { content: long("old"), metadata: { source, tags } });
    const partial = await sync(projects, memoryClient, first.ledger);
    expect(writes).toHaveLength(2);
    expect(rows.has("abc")).toBe(true);
    expect(partial.ledger.stores).toEqual(first.ledger.stores);
    const retry = await sync(projects, memoryClient, partial.ledger);
    expect(retry.result.synced).toBe(1);
    expect(calls).not.toContain("memory_update");
    expect(rows.has("abc")).toBe(false);
    const pieces = [...rows.values()];
    expect(pieces).toHaveLength(3);
    for (const [position, piece] of pieces.entries()) {
      expect(piece.metadata).toMatchObject({ source, tags, position });
      expect(piece.content.length).toBeLessThanOrEqual(2000);
      expect(piece.content).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
    }
    expect(pieces.map((p) => p.content).join("")).toBe(text);
  });

  it("leaves one version per file and counts the deleted rows", async () => {
    const appended = `${long("alpha v1")} appended`;
    const { projects, service, first } = await edited(
      { "fact.md": long("alpha v1"), "other.md": long("untouched") },
      appended,
    );

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(contents(service.rows)).toEqual([appended, long("untouched")]);
    expect(second.result.results[0]).toMatchObject({ status: "synced", deleted: 1 });
  });

  it("cleans old versions once when the ledger predates per-file evidence", async () => {
    const { projects, store, service, first } = await edited({ "fact.md": long("alpha v1") });
    service.save(store, "fact.md", service.rows.get(long("alpha v1"))!.tags);
    for (const entry of Object.values(first.ledger.stores)) delete entry.files;

    await sync(projects, service.memoryClient, first.ledger);

    expect(contents(service.rows)).toEqual([long("alpha v2")]);
  });

  it("deletes nothing when a save times out", async () => {
    const { projects, service, first } = await edited({ "fact.md": long("alpha v1") });
    const slow: MemoryMcpClient = {
      ...service.memoryClient,
      memoryStore: async () => {
        throw new Error("MCP request timed out after 120000ms");
      },
    };

    const second = await sync(projects, slow, first.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  it.each([
    ["zero chunks are saved", [], []],
    ["only another file is saved", ["other.md"], [[long("beta v1")]]],
  ])("cleans only confirmed files and stays stale when %s", async (_case, saved, deleted) => {
    const { projects, store, service, first } = await edited({
      "fact.md": long("alpha v1"),
      "other.md": long("beta v1"),
    });
    writeFileSync(join(store, "other.md"), long("beta v2"), "utf-8");
    const partial: MemoryMcpClient = {
      ...service.memoryClient,
      memoryStore: async (...args) =>
        saved.some((name) => args[3]?.source === join(store, name))
          ? service.memoryClient.memoryStore(...args)
          : undefined,
    };

    const second = await sync(projects, partial, first.ledger);

    expect(vi.mocked(service.memoryClient.memoryDelete).mock.calls).toEqual(deleted);
    expect(second.result.results[0]).toMatchObject({ status: "skipped", detail: "not-saved" });
    expect(second.result.results[0]?.unsaved).toContain("fact.md");
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  it("deletes nothing when a changed file goes missing during the sync", async () => {
    const { projects, store, service, first } = await edited({ "fact.md": long("alpha v1") });
    const vanishing: MemoryMcpClient = {
      ...service.memoryClient,
      memoryStore: async (...args) => {
        const stored = await service.memoryClient.memoryStore(...args);
        rmSync(join(store, "fact.md"));
        return stored;
      },
    };

    const second = await sync(projects, vanishing, first.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(second.result.results[0]).toMatchObject({ detail: "not-saved", unsaved: ["fact.md"] });
  });

  it("does not confirm a save when only punctuation differs", async () => {
    const { projects, service, first } = await edited({ "fact.md": long("API version 1.2") }, long("API version 12"));
    const rejecting: MemoryMcpClient = { ...service.memoryClient, memoryStore: async () => undefined };

    const second = await sync(projects, rejecting, first.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(second.result.results[0]).toMatchObject({ detail: "not-saved", unsaved: ["fact.md"] });
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  function sectionService(service = fakeService()) {
    const memoryClient: MemoryMcpClient = {
      ...service.memoryClient,
      memoryStore: async (content, tags, conversation, metadata) => {
        for (const section of content.split(/^(?=## )/mu)) {
          if (section.trim().length >= 100)
            await service.memoryClient.memoryStore(section.trim(), tags, conversation, metadata);
        }
        return content;
      },
    };
    return { rows: service.rows, memoryClient };
  }

  it("keeps split rows confirmed across unrelated file changes", async () => {
    const projects = join(fixtureRoot(), "projects");
    const sections = [`## A\n${long("first")}`, `## B\n${long("second")}`];
    const store = writeStore(projects, "alpha", { "split.md": sections.join("\n\n") });
    const { memoryClient, rows } = sectionService();
    let { ledger } = await sync(projects, memoryClient);
    expect(contents(rows)).toEqual(sections);

    const other = long("unrelated");
    for (const text of [other, `${other}\n`]) {
      writeFileSync(join(store, "other.md"), text);
      const next = await sync(projects, memoryClient, ledger);
      expect(next.result.results[0].status).toBe("synced");
      expect(next.result.results[0].unsaved).toBeUndefined();
      expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
      ledger = next.ledger;
    }
  });

  it("deletes nothing when a shortened section is not in any saved row", async () => {
    const projects = join(fixtureRoot(), "projects");
    const kept = `## A\n${long("alpha")}`;
    const old = `## B\n${long("beta listens on port 5")}`;
    const store = writeStore(projects, "-proj-alpha", { "fact.md": `${kept}\n\n${old}` });
    const service = fakeService();
    // Simulate legacy rows and a service that loses short sections.
    const bySection = sectionService(service).memoryClient;
    const first = await sync(projects, bySection);
    writeFileSync(join(store, "fact.md"), `${kept}\n\n## B\nport 5`, "utf-8");

    const second = await sync(projects, bySection, first.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(contents(service.rows)).toEqual([kept, old]);
    expect(second.result.results[0]).toMatchObject({ detail: "not-saved", notSure: 1 });
  });

  describe("text that two files share", () => {
    const part = (title: string, label: string) => `## ${title}\n${long(label)}`;
    const shared = part("S", "shared fact");

    it("keeps a row another file of the store still holds, and stays current", async () => {
      const projects = join(fixtureRoot(), "projects");
      const store = writeStore(projects, "-proj-alpha", {
        "a.md": `${part("A", "alpha v1")}\n\n${shared}`,
        "b.md": shared,
      });
      const service = sectionService();
      const first = await sync(projects, service.memoryClient);
      writeFileSync(join(store, "a.md"), part("A", "alpha v2"), "utf-8");

      const second = await sync(projects, service.memoryClient, first.ledger);

      expect(contents(service.rows)).toEqual([part("A", "alpha v2"), shared]);
      expect(second.result.results[0]).toMatchObject({ status: "synced", deleted: 1 });
    });

    it("lifecycle regression: drops an edited file's shared row after the last copy disappears", async () => {
      const projects = join(fixtureRoot(), "projects");
      const store = writeStore(projects, "-proj-alpha", { "a.md": shared, "b.md": shared });
      const service = sectionService();
      const first = await sync(projects, service.memoryClient);
      const replacement = part("A", "replacement");
      writeFileSync(join(store, "a.md"), replacement);
      const second = await sync(projects, service.memoryClient, first.ledger);
      expect(service.rows.has(shared)).toBe(true);
      expect(checkProjectMemorySync({ projectsDir: projects, ledger: second.ledger }).stale).toBe(0);

      expect(checkProjectMemorySync({ projectsDir: projects, ledger: second.ledger }).cleanupWaiting ?? 0).toBe(0);

      rmSync(join(store, "b.md"));
      const third = await sync(projects, service.memoryClient, second.ledger);
      expect(contents(service.rows)).toEqual([replacement]);
      expect(third.result.results[0]).toMatchObject({ status: "synced", deleted: 1 });
    });

    async function twoStores() {
      const projects = join(fixtureRoot(), "projects");
      const alpha = writeStore(projects, "-proj-alpha", { "a.md": `${part("A", "alpha v1")}\n\n${shared}` });
      const beta = writeStore(projects, "-proj-beta", { "b.md": shared });
      const service = sectionService();
      const first = await sync(projects, service.memoryClient);
      writeFileSync(join(alpha, "a.md"), part("A", "alpha v2"), "utf-8");
      return { projects, beta, service, first };
    }

    it("keeps a row a file of another store still holds", async () => {
      const { projects, service, first } = await twoStores();

      const second = await sync(projects, service.memoryClient, first.ledger);

      expect(contents(service.rows)).toEqual([part("A", "alpha v2"), shared]);
      expect(second.result.results[0]).toMatchObject({ slug: "proj-alpha", status: "synced", deleted: 1 });
    });

    it("deletes nothing when a file of another store cannot be read", async () => {
      const { projects, beta, service, first } = await twoStores();
      const vanishing: MemoryMcpClient = {
        ...service.memoryClient,
        memoryStore: async (...args) => {
          const stored = await service.memoryClient.memoryStore(...args);
          rmSync(join(beta, "b.md"), { force: true });
          return stored;
        },
      };

      const second = await sync(projects, vanishing, first.ledger);

      expect(service.rows.has(part("A", "alpha v1"))).toBe(true);
      expect(service.rows.has(shared)).toBe(true);
      expect(second.result.results[0]).toMatchObject({ detail: "not-saved" });
    });
  });

  it("deletes only rows with both tags and the same path, even when the list filter is wrong", async () => {
    const { projects, store, service, first } = await edited({ "fact.md": long("alpha v1") });
    const tags = service.rows.get(long("alpha v1"))!.tags;
    const source = join(store, "fact.md");
    const foreign: Row[] = [
      { id: "archived", content: "archived", tags, metadata: { source: join(store, "archive", "fact.md") } },
      { id: "no-source-tag", content: "no-source-tag", tags: [tags[0]!], metadata: { source } },
      { id: "no-ingest-tag", content: "no-ingest-tag", tags: [tags[1]!], metadata: { source } },
      { id: "base-name", content: "base-name", tags, metadata: { source: "fact.md" } },
    ];
    for (const row of foreign) service.rows.set(row.id, row);
    const unfiltered: MemoryMcpClient = { ...service.memoryClient, tagMatch: async () => [...service.rows.values()] };

    const second = await sync(projects, unfiltered, first.ledger);

    expect(vi.mocked(service.memoryClient.memoryDelete).mock.calls).toEqual([[long("alpha v1")]]);
    expect(second.result.results[0]).toMatchObject({ deleted: 1, notSure: 1 });
  });

  it("runs one sync at a time for a store, from the list to the ledger write", async () => {
    const { projects, service, first } = await edited({ "fact.md": long("alpha v1") });
    const overlapping: string[] = [];
    const attempt = async () => {
      const other = await sync(projects, service.memoryClient, first.ledger);
      overlapping.push(other.result.results[0]?.detail ?? other.result.results[0]!.status);
    };
    await syncClaudeProjectMemories({
      projectsDir: projects,
      ledger: first.ledger,
      client: {
        ...service.memoryClient,
        memoryStore: async (...args) => {
          await attempt();
          return service.memoryClient.memoryStore(...args);
        },
      },
      writeLedger: () => undefined,
    });

    expect(overlapping).toEqual(["busy"]);
    await attempt();
    expect(overlapping).toEqual(["busy", "synced"]);
  });

  it("shows what a dry run would delete without writing", async () => {
    const { projects, service, first } = await edited({ "fact.md": long("alpha v1") });
    const save = vi.spyOn(service.memoryClient, "memoryStore");

    const result = await syncClaudeProjectMemories({
      projectsDir: projects,
      ledger: first.ledger,
      client: service.memoryClient,
      dryRun: true,
    });

    expect(result.results[0]?.wouldDelete).toEqual([`fact.md: ${long("alpha v1")}`]);
    expect(save).not.toHaveBeenCalled();
    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
  });

  it("reconciles removal of the last file from an existing memory directory", async () => {
    const projects = join(fixtureRoot(), "projects");
    const text = long("last fact");
    const store = writeStore(projects, "-proj-alpha", { "fact.md": text });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    rmSync(join(store, "fact.md"));
    const options = { projectsDir: projects, ledger: first.ledger, client: service.memoryClient };
    const writeLedger = vi.fn();

    expect(checkProjectMemorySync(options)).toMatchObject({ stale: 1, status: "drifted" });
    const preview = await syncClaudeProjectMemories({ ...options, dryRun: true, writeLedger });
    expect(preview.results[0]?.wouldDelete).toEqual([`fact.md: ${text}`]);
    expect(writeLedger).not.toHaveBeenCalled();
    expect(contents(service.rows)).toEqual([text]);

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(second.result.results[0]).toMatchObject({ status: "synced", deleted: 1 });
    expect(contents(service.rows)).toEqual([]);
    expect(checkProjectMemorySync({ projectsDir: projects, ledger: second.ledger }).stale).toBe(0);
  });

  it("keeps rows when a known memory directory goes missing", async () => {
    const projects = join(fixtureRoot(), "projects");
    const text = long("last fact");
    const store = writeStore(projects, "-proj-alpha", { "fact.md": text });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    rmSync(store, { recursive: true });

    const preview = await syncClaudeProjectMemories({
      projectsDir: projects,
      client: service.memoryClient,
      ledger: first.ledger,
      dryRun: true,
    });
    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(contents(service.rows)).toEqual([text]);
    expect(second.result.results[0]).toMatchObject({
      status: "skipped",
      detail: "directory-missing",
      notSure: 1,
      missingProjectFolder: "-proj-alpha",
    });
    expect(second.ledger.stores).toEqual(first.ledger.stores);
    expect(preview.results[0]).toMatchObject({
      detail: "directory-missing",
      notSure: 1,
      missingProjectFolder: "-proj-alpha",
    });
    expect(preview.results[0]?.wouldDelete).toBeUndefined();
  });

  it.each(["empty", "legacy", "legacy with rows"])("handles a missing %s directory", async (kind) => {
    const projects = join(fixtureRoot(), "projects");
    const alpha = writeStore(projects, "alpha", { "fact.md": long("old") });
    const beta = writeStore(projects, "beta", {});
    const { memoryClient } = fakeService();
    const first = await sync(projects, memoryClient);
    const entry = Object.values(first.ledger.stores).find((item) => item.projectFolder === "beta")!;
    expect(entry.empty).toBe(true);
    if (kind !== "empty") delete entry.empty;
    if (kind === "legacy with rows") entry.chunksStored = 1;
    rmSync(beta, { recursive: true });
    writeFileSync(join(alpha, "fact.md"), long("updated"));
    const second = await sync(projects, memoryClient, first.ledger);
    const waiting = kind !== "empty";
    expect(second.result.results[0].status).toBe("synced");
    expect(memoryClient.memoryDelete).toHaveBeenCalledTimes(waiting ? 0 : 1);
    expect(checkProjectMemorySync({ projectsDir: projects, ledger: second.ledger }).stale).toBe(waiting ? 1 : 0);
  });

  it("protects an unmarked links-only folder after upgrade and lists it for recovery", async () => {
    const projectsDir = join(fixtureRoot(), "projects");
    const shared = long("shared");
    const alpha = writeStore(projectsDir, "alpha", { "fact.md": shared });
    const beta = writeStore(projectsDir, "beta", {});
    const gamma = writeStore(projectsDir, "gamma", {});
    const target = join(projectsDir, "outside.md");
    writeFileSync(target, shared);
    symlinkSync(target, join(beta, "linked.md"));
    const { memoryClient, rows } = fakeService();
    const { ledger } = await sync(projectsDir, memoryClient);
    const entry = Object.values(ledger.stores).find((item) => item.projectFolder === "beta")!;
    entry.fileCount = 0;
    expect(entry.empty).toBeUndefined();
    expect(entry.chunksStored).toBe(0);
    writeProjectMemorySyncLedger(ledger);
    rmSync(beta, { recursive: true });
    rmSync(gamma, { recursive: true });
    writeFileSync(join(alpha, "fact.md"), long("replacement"));
    await syncClaudeProjectMemories({ projectsDir, client: memoryClient });
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(rows.has(shared)).toBe(true);
    expect(checkProjectMemorySync({ projectsDir }).missingFolders).toEqual(["beta"]);
    expect(forgetAllMissingProjectMemoryStores({ projectsDir, dryRun: true }).missing).toEqual(["beta"]);
    writeStore(projectsDir, "beta", {});
    await syncClaudeProjectMemories({ projectsDir, client: memoryClient });
    expect(
      Object.values(readProjectMemorySyncLedger()!.stores).find((item) => item.projectFolder === "beta")?.empty,
    ).toBe(true);
    rmSync(beta, { recursive: true });
    expect(checkProjectMemorySync({ projectsDir }).missingFolders).toBeUndefined();
  });

  async function waitingProject() {
    const projectsDir = join(fixtureRoot(), "projects");
    const alpha = writeStore(projectsDir, "alpha", { "fact.md": long("old") });
    const beta = writeStore(projectsDir, "beta", { "own.md": long("other") });
    const gamma = writeStore(projectsDir, "gamma", { "third.md": long("third") });
    const { memoryClient, rows } = fakeService();
    const options = { projectsDir, client: memoryClient };
    await syncClaudeProjectMemories(options);
    rmSync(beta, { recursive: true });
    writeFileSync(join(alpha, "fact.md"), long("replacement"));
    await syncClaudeProjectMemories(options);
    expect(checkProjectMemorySync({ projectsDir })).toMatchObject({ stale: 1, cleanupWaiting: 1 });
    return { options, rows, gamma };
  }

  it("retries unconfirmed waiting text without force", async () => {
    const { options, rows } = await waitingProject();
    rows.delete(long("replacement"));
    const failed = await syncClaudeProjectMemories({
      ...options,
      force: true,
      client: { ...options.client, memoryStore: async () => "lost" },
    });
    expect(failed.results[0]).toMatchObject({ detail: "not-saved", unsaved: ["fact.md"] });
    const check = checkProjectMemorySync(options);
    expect(check.stale).toBe(2);
    expect(check.cleanupWaiting).toBeUndefined();
    const retry = await syncClaudeProjectMemories(options);
    expect(retry.results[0]).toMatchObject({ status: "synced", cleanupWaiting: true });
    expect(rows.has(long("replacement"))).toBe(true);
    expect(options.client.memoryDelete).not.toHaveBeenCalled();
  });

  it.each(["save", "verification read"])("retries a waiting store after a thrown %s", async (stage) => {
    const { options, rows } = await waitingProject();
    rows.delete(long("replacement"));
    let saved = false;
    const client: MemoryMcpClient = {
      ...options.client,
      memoryStore: async (...args) => {
        if (args[0] === long("replacement")) {
          if (stage === "save") throw new Error("save failed");
          saved = true;
        }
        return options.client.memoryStore(...args);
      },
      tagMatch: async (...args) => {
        if (saved) {
          saved = false;
          throw new Error("verification failed");
        }
        return options.client.tagMatch(...args);
      },
    };
    const failed = await syncClaudeProjectMemories({ ...options, client, force: true });
    expect(failed.results[0]).toMatchObject({ slug: "alpha", status: "skipped", detail: "daemon-unavailable" });
    expect(rows.has(long("replacement"))).toBe(stage === "verification read");
    const check = checkProjectMemorySync(options);
    expect(check.stale).toBe(2);
    expect(check.cleanupWaiting).toBeUndefined();
    const save = vi.spyOn(options.client, "memoryStore");
    const retry = await syncClaudeProjectMemories(options);
    expect(retry.results[0]).toMatchObject({ status: "synced", cleanupWaiting: true });
    expect(save.mock.calls.map(([text]) => text)).toEqual([long("replacement")]);
    expect(rows.has(long("replacement"))).toBe(true);
    expect(options.client.memoryDelete).not.toHaveBeenCalled();
  });

  it("revisits an old row first seen after saving", async () => {
    const projectsDir = join(fixtureRoot(), "projects");
    const oldA = long("old A");
    const alpha = writeStore(projectsDir, "alpha", { "a.md": oldA, "b.md": long("old B") });
    const beta = writeStore(projectsDir, "beta", { "own.md": long("other") });
    const { memoryClient, rows } = fakeService();
    const options = { projectsDir, client: memoryClient };
    await syncClaudeProjectMemories(options);
    rmSync(beta, { recursive: true });
    writeFileSync(join(alpha, "a.md"), long("replacement A"));
    writeFileSync(join(alpha, "b.md"), long("replacement B"));
    const list = memoryClient.tagMatch;
    vi.spyOn(memoryClient, "tagMatch").mockImplementationOnce(async (...args) =>
      (await list(...args)).filter((row) => row.id !== oldA),
    );
    const waiting = await syncClaudeProjectMemories(options);
    expect(waiting.results[0]).toMatchObject({ status: "synced", cleanupWaiting: true });
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(rows.has(oldA)).toBe(true);

    writeStore(projectsDir, "beta", { "own.md": long("other") });
    const save = vi.spyOn(memoryClient, "memoryStore");
    await syncClaudeProjectMemories(options);
    expect(save.mock.calls.map(([text]) => text)).toContain(long("replacement A"));
    expect(vi.mocked(memoryClient.memoryDelete).mock.calls.filter(([id]) => id === oldA)).toHaveLength(1);
    expect(contents(rows)).toEqual([long("replacement A"), long("replacement B"), long("other")].sort());
  });

  it("reports waiting cleanup after forget until the lock clears and sync succeeds", async () => {
    const { options, rows } = await waitingProject();
    forgetMissingProjectMemoryStore("beta", options);
    const alpha = discoverClaudeProjectMemoryStores(options.projectsDir).find((store) => store.slug === "alpha")!;
    const release = acquireStoreSyncLock(alpha.id)!;
    try {
      const busy = await syncClaudeProjectMemories(options);
      expect(busy.results[0].detail).toBe("busy");
      expect(checkProjectMemorySync(options)).toMatchObject({ stale: 0, cleanupWaiting: 1 });
      expect(busy.cleanupWaiting).toBe(1);
      expect(rows.has(long("old"))).toBe(true);
    } finally {
      release();
    }
    await syncClaudeProjectMemories(options);
    expect(rows.has(long("old"))).toBe(false);
    expect(checkProjectMemorySync(options).cleanupWaiting ?? 0).toBe(0);
  });

  it("counts a locked waiting store after an unrelated edit", async () => {
    const { options, gamma } = await waitingProject();
    writeFileSync(join(gamma, "added.md"), long("new note"));
    const alpha = discoverClaudeProjectMemoryStores(options.projectsDir).find((store) => store.slug === "alpha")!;
    const release = acquireStoreSyncLock(alpha.id)!;
    try {
      const result = await syncClaudeProjectMemories(options);
      expect(result.results[0]).toMatchObject({ slug: "alpha", status: "skipped", detail: "busy" });
      const check = checkProjectMemorySync(options);
      expect(check.cleanupWaiting).toBe(1);
      expect(result.cleanupWaiting).toBe(check.cleanupWaiting);
      expect(result.results[0].cleanupWaiting).toBe(true);
      expect(options.client.memoryDelete).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it("keeps confirmed text current across unrelated edits and retries cleanup", async () => {
    const { options, gamma, rows } = await waitingProject();
    writeFileSync(join(gamma, "third.md"), long("edited third"));
    expect(checkProjectMemorySync(options)).toMatchObject({ stale: 2, cleanupWaiting: 1 });
    const retry = await syncClaudeProjectMemories(options);
    expect(retry.results[0]).toMatchObject({ status: "synced", cleanupWaiting: true });
    expect(options.client.memoryDelete).not.toHaveBeenCalled();
    forgetMissingProjectMemoryStore("beta", options);
    expect(checkProjectMemorySync(options).stale).toBe(0);
    await syncClaudeProjectMemories(options);
    expect(rows.has(long("old"))).toBe(false);
    expect(rows.has(long("replacement"))).toBe(true);
  });

  it("explains unconfirmed pieces even while cleanup waits", async () => {
    const projectsDir = join(fixtureRoot(), "projects");
    const alpha = writeStore(projectsDir, "alpha", { "fact.md": long("old"), "saved.md": long("previous") });
    const beta = writeStore(projectsDir, "beta", { "own.md": long("other") });
    const { memoryClient } = fakeService();
    const { ledger } = await sync(projectsDir, memoryClient);
    rmSync(beta, { recursive: true });
    writeFileSync(join(alpha, "fact.md"), "a".repeat(2400));
    writeFileSync(join(alpha, "saved.md"), long("confirmed replacement"));
    const save = memoryClient.memoryStore;
    memoryClient.memoryStore = async (...args) => (args[3]?.position ? "lost" : save(...args));
    const next = await sync(projectsDir, memoryClient, ledger);
    expect(next.result.results[0]).toMatchObject({
      status: "skipped",
      detail: "not-saved",
      unsaved: ["fact.md"],
      unsavedReasons: { "fact.md": "could not confirm saved text" },
    });
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(checkProjectMemorySync({ projectsDir, ledger: next.ledger }).stale).toBe(2);
  });

  it("retries after a lost ledger write and cleans once when the missing folder returns empty", async () => {
    const projectsDir = join(fixtureRoot(), "projects");
    const alpha = writeStore(projectsDir, "alpha", { "fact.md": long("old") });
    const beta = writeStore(projectsDir, "beta", { "own.md": long("other") });
    const { memoryClient, rows } = fakeService();
    const { ledger } = await sync(projectsDir, memoryClient);
    rmSync(beta, { recursive: true });
    writeFileSync(join(alpha, "fact.md"), long("replacement"));
    const options = { projectsDir, ledger, client: memoryClient };
    await syncClaudeProjectMemories({
      ...options,
      writeLedger: () => {
        throw new Error("interrupted");
      },
    });
    expect(contents(rows)).toEqual([long("old"), long("other"), long("replacement")].sort());
    const retry = await sync(projectsDir, memoryClient, ledger);
    expect(retry.result).toMatchObject({ synced: 1, cleanupWaiting: 1 });
    const next = await sync(projectsDir, memoryClient, retry.ledger);
    expect(next.result).toMatchObject({ unchanged: 1, cleanupWaiting: 1 });
    expect(checkProjectMemorySync({ projectsDir, ledger: next.ledger })).toMatchObject({
      stale: 1,
      cleanupWaiting: 1,
      missingFolders: ["beta"],
    });
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
    writeStore(projectsDir, "beta", {});
    const back = await sync(projectsDir, memoryClient, next.ledger);
    await sync(projectsDir, memoryClient, back.ledger);
    expect(vi.mocked(memoryClient.memoryDelete).mock.calls.filter(([id]) => id === long("old"))).toHaveLength(1);
    expect(contents(rows)).toEqual([long("replacement")]);
  });

  it("resumes cleanup after explicitly forgetting a missing project", async () => {
    const root = fixtureRoot();
    const projectsDir = join(root, "projects");
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    const oldText = long("shared by both projects");
    const newText = long("updated in alpha");
    const missingText = long("owned by beta");
    const alpha = writeStore(projectsDir, "-proj-alpha", { "fact.md": oldText });
    const beta = writeStore(projectsDir, "-proj-beta", { "own.md": missingText });
    const [{ id: alphaId }, { id: betaId }] = discoverClaudeProjectMemoryStores(projectsDir);
    const { rows, memoryClient } = fakeService();
    const options = { projectsDir, client: memoryClient };
    await syncClaudeProjectMemories(options);
    expect(readProjectMemorySyncLedger()?.stores[betaId]).toBeDefined();
    expect(rows.get(oldText)?.metadata.source).toBe(join(alpha, "fact.md"));

    writeFileSync(join(beta, "copy.md"), oldText);
    rmSync(beta, { recursive: true });
    writeFileSync(join(alpha, "fact.md"), newText);
    const deferred = await syncClaudeProjectMemories(options);
    expect(deferred.results[0]).toMatchObject({ status: "synced", cleanupWaiting: true });
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(rows.has(oldText)).toBe(true);
    const before = readProjectMemorySyncLedger()!;
    expect(() => forgetMissingProjectMemoryStore("-proj-alpha", { projectsDir })).toThrow(/still exists/u);
    expect(readProjectMemorySyncLedger()).toEqual(before);

    forgetMissingProjectMemoryStore("-proj-beta", { projectsDir });
    const after = readProjectMemorySyncLedger()!;
    expect(after).toEqual({ ...before, stores: { [alphaId]: before.stores[alphaId] } });
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(contents(rows)).toEqual([missingText, oldText, newText].sort());

    const resumed = await syncClaudeProjectMemories(options);
    expect(resumed.results).toMatchObject([{ slug: "proj-alpha", status: "synced", deleted: 1 }]);
    expect(vi.mocked(memoryClient.memoryDelete).mock.calls).toEqual([[oldText]]);
    expect(contents(rows)).toEqual([newText, missingText].sort());

    writeStore(projectsDir, "-proj-beta", { "own.md": missingText });
    await syncClaudeProjectMemories(options);
    expect(readProjectMemorySyncLedger()?.stores[betaId]).toBeDefined();
    expect(rows.has(missingText)).toBe(true);
  });

  it("keeps shared rows while a missing project parent is unacknowledged", async () => {
    const root = fixtureRoot();
    const projectsDir = join(root, "projects");
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    const shared = long("shared by both projects");
    const updated = long("updated in alpha");
    const own = long("owned by beta");
    const alpha = writeStore(projectsDir, "-proj-alpha", { "fact.md": shared });
    const beta = writeStore(projectsDir, "-proj-beta", { "own.md": own });
    const [{ id: alphaId }, { id: betaId }] = discoverClaudeProjectMemoryStores(projectsDir);
    const { rows, memoryClient } = fakeService();
    const options = { projectsDir, client: memoryClient };
    await syncClaudeProjectMemories(options);
    const saved = readProjectMemorySyncLedger()!.stores[betaId];

    writeFileSync(join(beta, "copy.md"), shared);
    renameSync(join(projectsDir, "-proj-beta"), join(root, "moved-beta"));
    writeFileSync(join(alpha, "fact.md"), updated);
    expect(checkProjectMemorySync({ projectsDir })).toMatchObject({
      stores: 2,
      status: "drifted",
      missingFolders: ["-proj-beta"],
    });
    expect(statSync(join(root, "state", "agentbrew", "memory-project-sync.json")).mode & 0o777).toBe(0o600);
    const deferred = await syncClaudeProjectMemories(options);

    expect(deferred.results).toMatchObject([
      { status: "synced", cleanupWaiting: true },
      { status: "skipped", detail: "directory-missing", missingProjectFolder: "-proj-beta" },
    ]);
    expect(memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(readProjectMemorySyncLedger()?.stores[betaId]).toEqual(saved);

    forgetMissingProjectMemoryStore("-proj-beta", { projectsDir });
    expect(Object.keys(readProjectMemorySyncLedger()!.stores)).toEqual([alphaId]);
    expect(contents(rows)).toEqual([own, shared, updated].sort());

    await syncClaudeProjectMemories(options);
    expect(contents(rows)).toEqual([own, updated].sort());
  });

  it.each(["working", "dangling"])("a shared row survives a %s symlink where the project was", async (link) => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const shared = long("shared by both projects");
    const updated = long("updated in alpha");
    const alpha = writeStore(projects, "-proj-alpha", { "fact.md": shared });
    const beta = writeStore(projects, "-proj-beta", { "own.md": long("owned by beta") });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    writeFileSync(join(beta, "copy.md"), shared, "utf-8");
    const moved = join(root, "moved-beta");
    renameSync(join(projects, "-proj-beta"), moved);
    symlinkSync(link === "working" ? moved : join(root, "nowhere"), join(projects, "-proj-beta"));
    writeFileSync(join(alpha, "fact.md"), updated, "utf-8");

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(service.rows.has(shared)).toBe(true);
    expect(second.result.results[1]).toMatchObject({ detail: "directory-missing" });

    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    writeProjectMemorySyncLedger(second.ledger);
    forgetMissingProjectMemoryStore("-proj-beta", { projectsDir: projects });
    expect(Object.keys(readProjectMemorySyncLedger()!.stores)).toHaveLength(1);
  });

  it("a shared row survives a moved project whose texts all exist in another project", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const shared = long("shared by both projects");
    const alpha = writeStore(projects, "-proj-alpha", { "fact.md": shared });
    writeStore(projects, "-proj-beta", { "copy.md": shared });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    expect(first.result.results[1]).toMatchObject({ detail: "not-saved" });
    renameSync(join(projects, "-proj-beta"), join(root, "moved-beta"));
    writeFileSync(join(alpha, "fact.md"), long("updated in alpha"), "utf-8");

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(second.result.results[1]).toMatchObject({ detail: "directory-missing" });
  });

  it("a shared row survives a full sync with another projects root", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const otherRoot = join(root, "other-projects");
    const shared = long("shared by both projects");
    const alpha = writeStore(projects, "-proj-alpha", { "fact.md": shared });
    const beta = writeStore(projects, "-proj-beta", { "own.md": long("owned by beta") });
    writeStore(otherRoot, "-proj-gamma", { "own.md": long("owned by gamma") });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    const other = await sync(otherRoot, service.memoryClient, first.ledger);
    writeFileSync(join(beta, "copy.md"), shared, "utf-8");
    renameSync(join(projects, "-proj-beta"), join(root, "moved-beta"));
    writeFileSync(join(alpha, "fact.md"), long("updated in alpha"), "utf-8");

    const back = await sync(projects, service.memoryClient, other.ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(back.result.results[1]).toMatchObject({ detail: "directory-missing" });
  });

  it("does not pause cleanup for a deleted project that had no memory files", async () => {
    const projects = join(fixtureRoot(), "projects");
    const alpha = writeStore(projects, "-proj-alpha", { "fact.md": long("alpha v1") });
    writeStore(projects, "-proj-beta", {});
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    rmSync(join(projects, "-proj-beta"), { recursive: true });
    writeFileSync(join(alpha, "fact.md"), long("alpha v2"), "utf-8");

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(contents(service.rows)).toEqual([long("alpha v2")]);
    expect(second.result).toMatchObject({ stores: 1, status: "ok" });
  });

  it.each(["links-only", "empty-then-shared"])("keeps the shared row of a moved %s project", async (kind) => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const shared = long("shared by both projects");
    const alpha = writeStore(projects, "-proj-alpha", { "fact.md": shared });
    const beta = writeStore(projects, "-proj-beta", {});
    const outside = join(root, "outside.md");
    writeFileSync(outside, shared, "utf-8");
    if (kind === "links-only") symlinkSync(outside, join(beta, "copy.md"));
    const service = fakeService();
    let { ledger } = await sync(projects, service.memoryClient);
    if (kind === "empty-then-shared") {
      writeFileSync(join(beta, "copy.md"), shared, "utf-8");
      ({ ledger } = await sync(projects, service.memoryClient, ledger));
    }
    renameSync(join(projects, "-proj-beta"), join(root, "moved-beta"));
    writeFileSync(join(alpha, "fact.md"), long("updated in alpha"), "utf-8");

    const second = await sync(projects, service.memoryClient, ledger);

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(second.result.results[1]).toMatchObject({ detail: "directory-missing" });
  });

  it("forgets every missing folder at once, and other roots when asked", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const otherRoot = join(root, "other-projects");
    writeStore(projects, "-proj-alpha", { "fact.md": long("alpha") });
    writeStore(projects, "-proj-beta", { "fact.md": long("beta") });
    writeStore(projects, "-proj-gamma", { "fact.md": long("gamma") });
    writeStore(otherRoot, "-tmp-delta", { "fact.md": long("delta") });
    const { memoryClient } = fakeService();
    await syncClaudeProjectMemories({ projectsDir: projects, client: memoryClient });
    await syncClaudeProjectMemories({ projectsDir: otherRoot, client: memoryClient });
    rmSync(join(projects, "-proj-beta"), { recursive: true });
    rmSync(join(projects, "-proj-gamma", "memory"), { recursive: true });
    rmSync(otherRoot, { recursive: true });
    const before = readProjectMemorySyncLedger()!;
    const otherRootSaved = join(realpathSync(root), "other-projects");
    const listed = {
      missing: expect.arrayContaining(["-proj-gamma", "-proj-beta"]),
      otherRoots: [{ folder: "-tmp-delta", root: otherRootSaved }],
      busy: [],
    };

    expect(() => forgetAllMissingProjectMemoryStores({ projectsDir: join(root, "nowhere") })).toThrow(/not there/u);
    mkdirSync(join(root, "wrong"));
    expect(() => forgetAllMissingProjectMemoryStores({ projectsDir: join(root, "wrong") })).toThrow(/belongs/u);
    expect(
      forgetAllMissingProjectMemoryStores({ projectsDir: projects, dryRun: true, includeOtherRoots: true }),
    ).toEqual(listed);
    expect(readProjectMemorySyncLedger()).toEqual(before);

    expect(forgetAllMissingProjectMemoryStores({ projectsDir: projects, includeOtherRoots: true })).toEqual(listed);

    expect(Object.values(readProjectMemorySyncLedger()!.stores).map((store) => store.projectFolder)).toEqual([
      "-proj-alpha",
    ]);
    expect(checkProjectMemorySync({ projectsDir: projects }).missingFolders).toBeUndefined();
  });

  it.each(["main", "temporary"])("keeps another root's moved project when forget-all runs from %s", async (from) => {
    const root = fixtureRoot();
    const main = join(root, "projects");
    const temporary = join(root, "temporary");
    const [here, there] = from === "main" ? [main, temporary] : [temporary, main];
    const shared = long("shared by both projects");
    writeStore(here, "-proj-here", { "fact.md": long("owned here") });
    const alpha = writeStore(there, "-proj-alpha", { "fact.md": shared });
    const beta = writeStore(there, "-proj-beta", { "own.md": long("owned by beta") });
    const service = fakeService();
    await syncClaudeProjectMemories({ projectsDir: there, client: service.memoryClient });
    await syncClaudeProjectMemories({ projectsDir: here, client: service.memoryClient });
    writeFileSync(join(beta, "copy.md"), shared, "utf-8");
    renameSync(join(there, "-proj-beta"), join(root, "moved-beta"));
    writeFileSync(join(alpha, "fact.md"), long("updated in alpha"), "utf-8");

    expect(forgetAllMissingProjectMemoryStores({ projectsDir: here })).toEqual({
      missing: [],
      otherRoots: [],
      busy: [],
    });
    await syncClaudeProjectMemories({ projectsDir: there, client: service.memoryClient });

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(service.rows.has(shared)).toBe(true);
  });

  it("treats a link to the projects root as the same root", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": long("alpha") });
    writeStore(projects, "-proj-beta", { "fact.md": long("beta") });
    const linked = join(root, "linked-projects");
    symlinkSync(projects, linked);
    await syncClaudeProjectMemories({ projectsDir: projects, client: fakeService().memoryClient });
    rmSync(join(projects, "-proj-beta"), { recursive: true });

    expect(forgetAllMissingProjectMemoryStores({ projectsDir: linked, includeOtherRoots: true })).toEqual({
      missing: ["-proj-beta"],
      otherRoots: [],
      busy: [],
    });
    expect(Object.values(readProjectMemorySyncLedger()!.stores).map((store) => store.projectFolder)).toEqual([
      "-proj-alpha",
    ]);
  });

  it("keeps root A's entry after the link to the projects root moves to root B", async () => {
    const root = fixtureRoot();
    const rootA = join(root, "a-projects");
    const rootB = join(root, "b-projects");
    writeStore(rootA, "-proj-alpha", { "fact.md": long("alpha") });
    writeStore(rootB, "-proj-beta", { "fact.md": long("beta") });
    const link = join(root, "projects");
    const { memoryClient } = fakeService();
    symlinkSync(rootA, link);
    await syncClaudeProjectMemories({ projectsDir: link, client: memoryClient });
    rmSync(link);
    symlinkSync(rootB, link);
    await syncClaudeProjectMemories({ projectsDir: link, client: memoryClient });

    expect(forgetAllMissingProjectMemoryStores({ projectsDir: link })).toEqual({
      missing: [],
      otherRoots: [],
      busy: [],
    });
    expect(
      Object.values(readProjectMemorySyncLedger()!.stores)
        .map((store) => store.projectFolder)
        .sort(),
    ).toEqual(["-proj-alpha", "-proj-beta"]);
  });

  it("gives the exact list before it removes anything", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": long("alpha") });
    writeStore(projects, "-proj-beta", { "fact.md": long("beta") });
    await syncClaudeProjectMemories({ projectsDir: projects, client: fakeService().memoryClient });
    rmSync(join(projects, "-proj-beta"), { recursive: true });
    const seen: Array<{ missing: string[]; entries: number }> = [];

    forgetAllMissingProjectMemoryStores({
      projectsDir: projects,
      beforeRemove: ({ missing }) => {
        seen.push({ missing, entries: Object.keys(readProjectMemorySyncLedger()!.stores).length });
      },
    });

    expect(seen).toEqual([{ missing: ["-proj-beta"], entries: 2 }]);
    expect(Object.keys(readProjectMemorySyncLedger()!.stores)).toHaveLength(1);
  });

  it.each([
    "no ledger yet",
    "an earlier ledger",
    "an empty memory folder",
    "a ledger without folder names",
  ])("keeps the shared row after a stopped first sync with %s", async (kind) => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const shared = long("shared by both projects");
    const alpha = writeStore(projects, "-proj-alpha", { "fact.md": shared });
    const service = fakeService();
    if (kind === "an empty memory folder") writeStore(projects, "-proj-beta", {});
    if (kind === "a ledger without folder names") writeStore(projects, "-proj-beta", { "own.md": long("beta") });
    if (kind !== "no ledger yet") {
      await syncClaudeProjectMemories({ projectsDir: projects, client: service.memoryClient });
    }
    if (kind === "a ledger without folder names") {
      // The shape written before folder names were saved.
      const old = readProjectMemorySyncLedger()!;
      for (const entry of Object.values(old.stores)) {
        delete entry.projectFolder;
        delete entry.projectsRoot;
      }
      writeProjectMemorySyncLedger(old);
    }
    const beta = writeStore(projects, "-proj-beta", { "copy.md": shared });
    // What is on disk at the first save is all that a killed run leaves.
    let atStop: ProjectMemorySyncLedger | undefined;
    const stopping: MemoryMcpClient = {
      ...service.memoryClient,
      memoryStore: async (...args) => {
        atStop ??= readProjectMemorySyncLedger() ?? {
          version: 1,
          lastAttemptedAt: new Date(0).toISOString(),
          status: "degraded",
          stores: {},
        };
        return service.memoryClient.memoryStore(...args);
      },
    };
    await syncClaudeProjectMemories({ projectsDir: projects, client: stopping, force: true });
    writeProjectMemorySyncLedger(atStop!);
    renameSync(dirname(beta), join(root, "moved-beta"));
    writeFileSync(join(alpha, "fact.md"), long("updated in alpha"), "utf-8");

    await syncClaudeProjectMemories({ projectsDir: projects, client: service.memoryClient });

    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(service.rows.has(shared)).toBe(true);
  });

  it("lists what it forgot by store, not by folder name", async () => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const otherRoot = join(root, "other-projects");
    writeStore(projects, "-proj-beta", { "fact.md": long("beta here") });
    writeStore(otherRoot, "-proj-beta", { "fact.md": long("beta there") });
    const [{ id }] = discoverClaudeProjectMemoryStores(projects);
    const { memoryClient } = fakeService();
    await syncClaudeProjectMemories({ projectsDir: projects, client: memoryClient });
    await syncClaudeProjectMemories({ projectsDir: otherRoot, client: memoryClient });
    rmSync(join(projects, "-proj-beta"), { recursive: true });
    const release = acquireStoreSyncLock(id)!;

    try {
      expect(forgetAllMissingProjectMemoryStores({ projectsDir: projects, includeOtherRoots: true })).toEqual({
        missing: [],
        otherRoots: [{ folder: "-proj-beta", root: realpathSync(otherRoot) }],
        busy: ["-proj-beta"],
      });
    } finally {
      release();
    }
    expect(Object.keys(readProjectMemorySyncLedger()!.stores)).toEqual([id]);
  });

  it("does not let a missing project from another projects root block cleanup", async () => {
    const root = fixtureRoot();
    const oldRoot = join(root, "old-projects");
    const projects = join(root, "projects");
    writeStore(oldRoot, "-proj-beta", { "own.md": long("owned by beta") });
    writeStore(projects, "-proj-alpha", { "fact.md": long("alpha v1") });
    const service = fakeService();
    const first = await sync(oldRoot, service.memoryClient);
    rmSync(oldRoot, { recursive: true });

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(second.result).toMatchObject({ stores: 1, status: "ok" });
  });

  it("names an unchanged store that was saved without its project folder", async () => {
    const projects = join(fixtureRoot(), "projects");
    writeStore(projects, "-proj-alpha", { "fact.md": long("alpha v1") });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    const [[id, { projectFolder, ...legacy }]] = Object.entries(first.ledger.stores);

    const second = await sync(projects, service.memoryClient, { ...first.ledger, stores: { [id]: legacy } });

    expect(projectFolder).toBe("-proj-alpha");
    expect(second.result.results[0]).toMatchObject({ status: "unchanged" });
    expect(second.ledger.stores[id]).toEqual({ ...legacy, projectFolder });
  });

  it("refuses to forget a missing project while it is locked", async () => {
    const root = fixtureRoot();
    const projectsDir = join(root, "projects");
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    const folder = writeStore(projectsDir, "-proj-alpha", { "fact.md": long("alpha") });
    const [{ id }] = discoverClaudeProjectMemoryStores(projectsDir);
    await syncClaudeProjectMemories({ projectsDir, client: fakeService().memoryClient });
    const before = readProjectMemorySyncLedger()!;
    rmSync(folder, { recursive: true });

    const release = acquireStoreSyncLock(id);
    expect(release).toBeDefined();
    try {
      expect(() => forgetMissingProjectMemoryStore("-proj-alpha", { projectsDir })).toThrow(/another sync/iu);
      expect(readProjectMemorySyncLedger()).toEqual(before);
    } finally {
      release?.();
    }
  });

  it("preserves a concurrent ledger update when forgetting a missing project", async () => {
    const root = fixtureRoot();
    const projectsDir = join(root, "projects");
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"));
    writeStore(projectsDir, "-proj-alpha", { "fact.md": long("alpha") });
    const beta = writeStore(projectsDir, "-proj-beta", { "fact.md": long("beta") });
    const [{ id: alphaId }] = discoverClaudeProjectMemoryStores(projectsDir);
    await syncClaudeProjectMemories({ projectsDir, client: fakeService().memoryClient });
    const before = readProjectMemorySyncLedger()!;
    rmSync(beta, { recursive: true });

    const updatedAlpha = { ...before.stores[alphaId], chunksStored: 42 };
    const write = syncLedger.writeProjectMemorySyncLedger;
    const interleaved = vi
      .spyOn(syncLedger, "writeProjectMemorySyncLedger")
      .mockImplementationOnce((next, path, options) => {
        write({ ...before, stores: { ...before.stores, [alphaId]: updatedAlpha } }, path);
        write(next, path, options);
      });
    try {
      forgetMissingProjectMemoryStore("-proj-beta", { projectsDir });
      expect(readProjectMemorySyncLedger()?.stores).toEqual({ [alphaId]: updatedAlpha });
    } finally {
      interleaved.mockRestore();
    }
  });

  it.each([false, true])("protects a removed file's row when another store has a link (broken: %s)", async (broken) => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const text = long("linked fact");
    const store = writeStore(projects, "-proj-alpha", { "fact.md": text });
    const other = writeStore(projects, "-proj-beta", {});
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    const target = join(root, "target.md");
    if (!broken) writeFileSync(target, text, "utf-8");
    symlinkSync(target, join(other, "copy.md"));
    rmSync(join(store, "fact.md"));

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(contents(service.rows)).toEqual([text]);
    expect(service.memoryClient.memoryDelete).not.toHaveBeenCalled();
    expect(second.result.results[0]?.status).toBe(broken ? "skipped" : "synced");
  });

  it("rechecks a removed source before each row delete", async () => {
    const projects = join(fixtureRoot(), "projects");
    const text = long("first section");
    const secondText = long("second section");
    const store = writeStore(projects, "-proj-alpha", { "fact.md": text });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    const row = service.rows.get(text)!;
    service.rows.set(secondText, { ...row, id: secondText, content: secondText });
    rmSync(join(store, "fact.md"));
    const deleteRow = vi.fn(async (id: string) => {
      writeFileSync(join(store, "fact.md"), secondText, "utf-8");
      return service.memoryClient.memoryDelete(id);
    });

    const second = await sync(projects, { ...service.memoryClient, memoryDelete: deleteRow }, first.ledger);

    expect(deleteRow.mock.calls).toEqual([[text]]);
    expect(contents(service.rows)).toEqual([secondText]);
    expect(second.result.results[0]).toMatchObject({ status: "skipped", deleted: 1, unsaved: ["fact.md"] });
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  it.each([
    { project: "new", keepsShared: true },
    { project: "returning", keepsShared: true },
    { project: "symlink", keepsShared: false },
    { project: "unchanged", keepsShared: false },
  ])("rechecks whether a store appears during cleanup ($project)", async ({ project, keepsShared }) => {
    const root = fixtureRoot();
    const projects = join(root, "projects");
    const stale = long("unrelated stale text");
    const shared = long("shared text");
    const store = writeStore(projects, "-proj-alpha", { "first.md": stale, "second.md": shared });
    const other = join(projects, "-proj-beta");
    if (project === "returning") mkdirSync(other);
    const linkedProject = join(root, "linked", "-proj-beta");
    if (project === "symlink") writeStore(join(root, "linked"), "-proj-beta", { "copy.md": shared });
    const service = fakeService();
    const first = await sync(projects, service.memoryClient);
    rmSync(join(store, "first.md"));
    rmSync(join(store, "second.md"));
    const deleteRow = vi
      .fn(async (id: string) => service.memoryClient.memoryDelete(id))
      .mockImplementationOnce(async (id) => {
        const deleted = await service.memoryClient.memoryDelete(id);
        if (keepsShared) writeStore(projects, "-proj-beta", { "copy.md": shared });
        if (project === "symlink") symlinkSync(linkedProject, other);
        return deleted;
      });

    const second = await sync(projects, { ...service.memoryClient, memoryDelete: deleteRow }, first.ledger);

    expect(deleteRow.mock.calls).toEqual(keepsShared ? [[stale]] : [[stale], [shared]]);
    expect(contents(service.rows)).toEqual(keepsShared ? [shared] : []);
    if (keepsShared) {
      expect(second.result.results[0]).toMatchObject({ status: "skipped", deleted: 1, unsaved: ["second.md"] });
      expect(second.ledger.stores).toEqual(first.ledger.stores);

      const third = await sync(projects, service.memoryClient, second.ledger);
      expect(third.result.results).toMatchObject([{ slug: "proj-alpha", status: "synced" }, { slug: "proj-beta" }]);
      expect(contents(service.rows)).toEqual([shared]);
    }
  });

  it("keeps a removed file's row while another project still uses it", async () => {
    const projects = join(fixtureRoot(), "projects");
    const text = long("shared fact");
    const firstStore = writeStore(projects, "-proj-alpha", { "owned.md": text });
    const secondStore = writeStore(projects, "-proj-beta", { "copy.md": text });
    const service = fakeService();
    // The duplicate is already current in the ledger when the source goes away.
    const first = await sync(projects, service.memoryClient);
    const beta = discoverClaudeProjectMemoryStores(projects).find((store) => store.directory === secondStore)!;
    first.ledger.stores[beta.id] = {
      fingerprint: beta.fingerprint,
      fileCount: beta.fileCount,
      files: beta.files,
      reconciled: true,
      lastSyncedAt: first.ledger.lastAttemptedAt,
      chunksStored: 0,
    };
    rmSync(join(firstStore, "owned.md"));

    const second = await sync(projects, service.memoryClient, first.ledger);

    expect(contents(service.rows)).toEqual([text]);
    expect(checkProjectMemorySync({ projectsDir: projects, ledger: second.ledger }).stale).toBe(0);
    rmSync(join(secondStore, "copy.md"));

    const third = await sync(projects, service.memoryClient, second.ledger);

    expect(third.result.results[0]).toMatchObject({ status: "synced", deleted: 1 });
    expect(contents(service.rows)).toEqual([]);
  });

  it("removes an obsolete row while an unrelated edit waits for confirmation", async () => {
    const { projects, store, service, first } = await edited({
      "fact.md": long("alpha v1"),
      "gone.md": long("removed later"),
    });
    rmSync(join(store, "gone.md"));
    const rejecting = { ...service.memoryClient, memoryStore: async () => undefined };

    const second = await sync(projects, rejecting, first.ledger);

    expect(contents(service.rows)).toEqual([long("alpha v1")]);
    expect(second.result.results[0]).toMatchObject({ status: "skipped", unsaved: ["fact.md"], deleted: 1 });
    expect(second.ledger.stores).toEqual(first.ledger.stores);
  });

  it("repairs a legacy capped store and replaces versions beyond the first 100 files", async () => {
    const projects = join(fixtureRoot(), "projects");
    const files = Object.fromEntries(
      Array.from({ length: 102 }, (_, index) => [
        `note-${String(index).padStart(3, "0")}.md`,
        long(`v1 note ${index}`),
      ]),
    );
    const store = writeStore(projects, "-proj-alpha", files);
    const [discovered] = discoverClaudeProjectMemoryStores(projects);
    const service = fakeService();
    const tags = ["claude-project-memory", projectMemorySourceTag(discovered!), "project:proj-alpha"];
    for (const name of Object.keys(files).slice(0, 100)) service.save(store, name, tags);
    const legacy: ProjectMemorySyncLedger = {
      version: 1,
      status: "ok",
      lastAttemptedAt: "2026-12-23T00:00:00Z",
      stores: {
        [discovered!.id]: {
          fingerprint: discovered!.fingerprint,
          fileCount: 102,
          files: discovered!.files,
          lastSyncedAt: "2026-12-23T00:00:00Z",
          chunksStored: 100,
        },
      },
    };

    const repaired = await sync(projects, service.memoryClient, legacy);

    expect(contents(service.rows)).toEqual(Object.values(files).sort());
    expect(repaired.result.results[0]).toMatchObject({ status: "synced" });

    files["note-101.md"] = long("v2 last note");
    writeFileSync(join(store, "note-101.md"), files["note-101.md"], "utf-8");
    const edited = await sync(projects, service.memoryClient, repaired.ledger);

    expect(contents(service.rows)).toEqual(Object.values(files).sort());
    expect(edited.result.results[0]).toMatchObject({ status: "synced", deleted: 1 });
  });

  it("keeps rows on list failure and removes obsolete rows on retry", async () => {
    const { projects, store, service, first } = await edited({
      "fact.md": long("alpha v1"),
      "gone.md": long("removed later"),
    });
    rmSync(join(store, "gone.md"));
    const broken: MemoryMcpClient = {
      ...service.memoryClient,
      tagMatch: async () => {
        throw new McpToolError("memory_list", "Error listing memories: boom");
      },
    };

    const failed = await sync(projects, broken, first.ledger);

    expect(failed.result.results[0]).toMatchObject({ status: "skipped", detail: "tool-error" });
    expect(failed.ledger.stores).toEqual(first.ledger.stores);

    await sync(projects, service.memoryClient, first.ledger);
    expect(contents(service.rows)).toEqual([long("alpha v2")]);
  });
});

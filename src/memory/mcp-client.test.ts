import { describe, expect, it, vi } from "vitest";

function successResponse(text: string, id = 1): Response {
  return new Response(
    `event: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text }] },
    })}\n\n`,
    { status: 200 },
  );
}

function identityPage(...memories: { content_hash: string; content: string; tags: string[] }[]) {
  return JSON.stringify({ memories, has_more: false });
}

async function duplicateFixture(text: string, listReplies: string[] = []) {
  const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
  const updates: unknown[] = [];
  const listPages: number[] = [];
  const client = createFetchMemoryMcpClient({
    url: "https://example.invalid/mcp",
    fetchImpl: async (_input, init) => {
      const { params } = JSON.parse(String(init?.body));
      if (params.name === "memory_store") {
        return toolErrorResponse("Error storing memory: Duplicate content detected (exact match)");
      }
      if (params.name === "memory_search") return successResponse(text);
      if (params.name === "memory_list") {
        listPages.push(params.arguments.page);
        return successResponse(listReplies[params.arguments.page - 1] ?? "Unknown tool: memory_list");
      }
      expect(params.name).toBe("memory_update");
      updates.push(params.arguments);
      return successResponse("Successfully updated memory metadata.");
    },
  });
  return { client, updates, listPages };
}

describe("memory MCP client response parsing", () => {
  it.each([
    "bounded",
    "numbered",
  ] as const)("preserves exact rows with multiline tags from the pinned %s formatter", async (format) => {
    const query = "Synthetic multiline topic";
    const firstBody = "  First line\nHash: deadbeef\nTags: user body\n---\n\n2. A list item\r";
    const secondBody = "Second body\n\n   Hash: badcafe\nFinal line";
    const firstTags = ["topic:[first]\n\n2. tag continuation [kept]", "topic:extra"];
    const secondTags = ["topic:second\nline"];
    const cases = {
      bounded:
        `=== Memory 1 ===\nOrigin: direct\nTimestamp: 2027-01-01\nContent: ${firstBody}\n` +
        `Hash: abcdef01\nTags: ${firstTags.join(", ")}\n---\n` +
        `=== Memory 2 ===\nOrigin: direct\nTimestamp: 2027-01-02\nContent: ${secondBody}\n` +
        `Hash: fedcba02\nTags: ${secondTags[0]}\n---`,
      numbered:
        `1. ${firstBody}\n   Origin: unknown (not recorded)\n` +
        `   Hash: abcdef01\n   Created: 2027-01-01 [${firstTags.join(", ")}]\n\n` +
        `2. ${secondBody}\n   Origin: unknown (not recorded)\n` +
        `   Hash: fedcba02\n   Created: 2027-01-02 [${secondTags[0]}]`,
    };
    const { client } = await duplicateFixture(
      `Found 2 memories (mode: exact) for query: '${query}'\n\n${cases[format]}`,
    );

    await expect(client.memorySearch(query)).resolves.toEqual([
      { id: "abcdef01", content: firstBody, tags: firstTags },
      { id: "fedcba02", content: secondBody, tags: secondTags },
    ]);
  });

  it.each(["bounded", "numbered"] as const)("verifies ambiguous pinned %s records by full hash", async (format) => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const example = "c".repeat(64);
    const first = {
      id: "a".repeat(64),
      content: `Body\nHash: deadbeef\nTags: short example\nHash: ${example}\nTags: full example`,
      tags: ["topic:close]\n\n2. more\n---\ntail"],
    };
    const second = { id: "b".repeat(64), content: "Second body", tags: ["topic:[draft"] };
    const numbered = (row: typeof first, index: number) =>
      `${index}. ${row.content}\n   Origin: direct\n   Hash: ${row.id}\n   Created: 2027-01-01 [${row.tags.join(", ")}]`;
    const bounded = (row: typeof first, index: number) =>
      `=== Memory ${index} ===\nOrigin: direct\nContent: ${row.content}\nHash: ${row.id}\nTags: ${row.tags.join(", ")}\n---`;
    const render = format === "bounded" ? bounded : numbered;
    const reads: string[] = [];
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async (_input, init) => {
        const {
          id,
          params: { arguments: args },
        } = JSON.parse(String(init?.body));
        if (!args.content_hash) {
          return successResponse(
            `Found 2 memories (mode: exact) for query: 'fixture'\n\n${render(first, 1)}${format === "bounded" ? "\n" : "\n\n"}${render(second, 2)}`,
          );
        }
        reads.push(args.content_hash);
        expect(args.max_response_chars).toBe(0);
        if (args.content_hash === example) {
          return successResponse(`No memories found for content hash: '${example}'`, id);
        }
        const row = [first, second].find(({ id }) => id === args.content_hash);
        if (!row) throw new Error("Unexpected exact read");
        return successResponse(
          `Found 1 memories (mode: hash) for content hash: '${row.id}'\n\n${numbered(row, 1)}`,
          id,
        );
      },
    });

    await expect(client.memorySearch("fixture")).resolves.toEqual([first, second]);
    expect(reads.sort()).toEqual(format === "bounded" ? [first.id, example] : [first.id, second.id]);
  });

  it.each([
    "two matching rows",
    "wrong echoed hash",
    "extra Origin",
  ])("refuses ambiguous bounded records with %s", async (failure) => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const first = "a".repeat(64);
    const second = "b".repeat(64);
    const firstFooter = `Hash: ${first}\nTags: topic:one`;
    const secondFooter = `Hash: ${second}\nTags: topic:two`;
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async (_input, init) => {
        const {
          id,
          params: { arguments: args },
        } = JSON.parse(String(init?.body));
        const hash = args.content_hash;
        if (!hash) {
          return successResponse(
            `=== Memory 1 ===\nOrigin: direct\nContent: Body\n${firstFooter}\n${secondFooter}\n---`,
            id,
          );
        }
        const body = hash === first ? "Body" : `Body\n${firstFooter}`;
        const tags = hash === first ? `topic:one\n${secondFooter}` : "topic:two";
        const echo = hash === first && failure === "wrong echoed hash" ? second : hash;
        const extraOrigin = hash === first && failure === "extra Origin" ? "\n   Origin: direct" : "";
        return successResponse(
          `Found 1 memories (mode: hash) for content hash: '${echo}'\n\n1. ${body}${extraOrigin}\n` +
            `   Origin: direct\n   Hash: ${hash}\n   Created: 2027-01-01 [${tags}]`,
          id,
        );
      },
    });

    await expect(client.memorySearch("fixture")).resolves.toEqual([]);
  });

  it("refuses a bounded result with two hashes that reach the same separator", async () => {
    const { client } = await duplicateFixture(
      "=== Memory 1 ===\nOrigin: direct\nContent: Body\nHash: abcdef\nTags: topic:one\n" +
        "Hash: fedcba\nTags: topic:two\n---",
    );

    await expect(client.memorySearch("fixture")).resolves.toEqual([]);
  });

  it("uses the shared legacy hash width without preferring the longer example", async () => {
    const content = "Body\nHash: 0123456789abcdef\nTags: example";
    const { client } = await duplicateFixture(
      `=== Memory 1 ===\nOrigin: direct\nContent: ${content}\nHash: abcdef01\nTags: topic:one\n---\n` +
        "=== Memory 2 ===\nOrigin: direct\nContent: Second body\nHash: fedcba02\n---",
    );

    await expect(client.memorySearch("fixture")).resolves.toEqual([
      { id: "abcdef01", content, tags: ["topic:one"] },
      { id: "fedcba02", content: "Second body", tags: [] },
    ]);
  });

  it("recalls numbered records without the service Origin line", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const content = "  First line\n| Origin: user note\n2. A list item\n=== Memory 9 ===\n   Hash: deadbeef\n";
    const text =
      "Found 2 memories (mode: exact)\n\n" +
      `1. ${content}\n   Origin: direct\n   Hash: 0123456789abcdef\n   Created: 2027-01-01 [user-note]\n\n` +
      "2. Second record\n   Origin: unknown (not recorded)\n   Hash: fedcba9876543210\n   Created: 2027-01-01";
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(text),
    });

    await expect(client.memorySearch("fixture")).resolves.toEqual([
      { id: "0123456789abcdef", content, tags: ["user-note"] },
      { id: "fedcba9876543210", content: "Second record", tags: [] },
    ]);
  });

  it("recalls bounded records with Origin before the body and preserves user field lines", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const query = "First line\n1. A list item";
    const content = "First line\n|    Origin: user note\nHash: deadbeef\nTags: pack:id:lookalike\n2. A list item";
    const text =
      `Found 2 memories (mode: exact) for query: '${query}'\n\n` +
      `=== Memory 1 ===\nOrigin: direct\nTimestamp: 2027-01-01\nContent: ${content}\n` +
      "Hash: 0123456789abcdef\nTags: user-note\n---\n" +
      "=== Memory 2 ===\nOrigin: harvest (not a direct write)\nContent: Second record\n" +
      "Hash: fedcba9876543210\n---";
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(text),
    });

    await expect(client.memorySearch(query)).resolves.toEqual([
      { id: "0123456789abcdef", content, tags: ["user-note"] },
      { id: "fedcba9876543210", content: "Second record", tags: [] },
    ]);
  });

  it("keeps the prior user version when an exact duplicate appears near a longer pack row", async () => {
    const content = "First line\nSecond line";
    const { client, updates } = await duplicateFixture("", [
      identityPage(
        { content_hash: "deadbeef00112233", content: `${content}\nOrigin: user note`, tags: ["pack:id:lookalike"] },
        { content_hash: "0123456789abcdef", content, tags: ["user-note"] },
      ),
    ]);

    await expect(client.memoryStore(content, ["pack:id:example"])).resolves.toBe("0123456789abcdef");
    expect(updates).toEqual([
      {
        content_hash: "0123456789abcdef",
        updates: { content, tags: ["pack:id:example", "user-note"] },
        versioned: true,
      },
    ]);
  });

  it.each([1, 2])("keeps a footer-shaped passage in a bounded reply with %s records", async (count) => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const content = "First line\nHash: deadbeef\nTags: pack:id:lookalike\n---\n\nRemaining text\r";
    const first = `=== Memory 1 ===\nOrigin: direct\nTimestamp: 2027-01-01\nContent: ${content}\nHash: abcdef\nTags: user-note\n---`;
    const second = "=== Memory 2 ===\nOrigin: direct\nContent: Second record\nHash: fedcba\n---";
    const text = `Found ${count} memories\n\n${count === 1 ? first : `${first}\n${second}`}`;
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(text),
    });

    const expected = [{ id: "abcdef", content, tags: ["user-note"] }];
    if (count === 2) expected.push({ id: "fedcba", content: "Second record", tags: [] });
    await expect(client.memorySearch("fixture")).resolves.toEqual(expected);
  });

  it("treats a zero-hit response as empty when the echoed query looks like a record", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const query = "First line\n1. Pretend body\n   Origin: direct\n   Hash: deadbeef\n   Created: yesterday";
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(`No memories found for query: '${query}'`),
    });

    await expect(client.memorySearch(query)).resolves.toEqual([]);
  });

  it("preserves the carriage return before the numbered metadata separator", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const text = "Found 1 memories\n\n1. First line\r\n   Origin: direct\n   Hash: abcdef\n   Created: 2027-01-01";
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(text),
    });

    await expect(client.memorySearch("fixture")).resolves.toEqual([
      { id: "abcdef", content: "First line\r", tags: [] },
    ]);
  });

  it("reads a standalone tag line after the legacy numbered creation date", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const text = "Found 1 memories\n\n1. First line\n   Hash: abcdef\n   Created: 2027-01-01\n   [pack:id:fixture]";
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(text),
    });

    await expect(client.memorySearch("fixture")).resolves.toEqual([
      { id: "abcdef", content: "First line", tags: ["pack:id:fixture"] },
    ]);
  });

  it("reads consecutive legacy bounded records without separators", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const text =
      "=== Memory 1 ===\nContent: First line\nHash: abcdef\nTags: pack:id:fixture\n" +
      "=== Memory 2 ===\nContent: Second line\nHash: fedcba\n";
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(text),
    });

    await expect(client.memorySearch("fixture")).resolves.toEqual([
      { id: "abcdef", content: "First line", tags: ["pack:id:fixture"] },
      { id: "fedcba", content: "Second line", tags: [] },
    ]);
  });

  it("rejects ambiguous legacy bounded replies with competing row headings", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const text =
      "Found 2 memories\n\n=== Memory 1 ===\nContent: First line\nHash: deadbeef\n" +
      "=== Memory 2 ===\nContent: A heading in the body\nHash: abcdef\n" +
      "=== Memory 2 ===\nContent: Second record\nHash: fedcba\n";
    const client = createFetchMemoryMcpClient({
      url: "https://example.invalid/mcp",
      fetchImpl: async () => successResponse(text),
    });

    await expect(client.memorySearch("fixture")).resolves.toEqual([]);
  });

  it.each([true, false])("uses exact duplicate text when the user row is present: %s", async (hasExact) => {
    const content = "First line";
    const rows = [{ content_hash: "deadbeef", content: ` ${content}`, tags: ["pack:id:other"] }];
    if (hasExact) rows.push({ content_hash: "abcdef", content, tags: ["user-note"] });
    const { client, updates } = await duplicateFixture("", [identityPage(...rows)]);
    const tags = ["pack:id:fixture"];

    await expect(client.memoryStore(content, tags)).resolves.toBe(hasExact ? "abcdef" : undefined);
    expect(updates).toEqual(
      hasExact ? [{ content_hash: "abcdef", updates: { content, tags: [...tags, "user-note"] }, versioned: true }] : [],
    );
  });

  it("recalls exact legacy numbered text without using it for a duplicate write", async () => {
    const content = " First line \r";
    const text = `Found 1 memories\n\n1. ${content}\n   Hash: abcdef\n   Created: 2027-01-01`;
    const { client, updates } = await duplicateFixture(text);
    const tags = ["pack:id:fixture"];

    await expect(client.memorySearch(content)).resolves.toEqual([{ id: "abcdef", content, tags: [] }]);
    await expect(client.memoryStore(content, tags)).resolves.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it.each(["", "   Origin: direct\n"])("rejects a quoted numbered footer with prefix %j for writes", async (origin) => {
    const { client, updates } = await duplicateFixture(
      `Found 2 memories\n\n1. First line\n${origin}   Hash: deadbeef\n   Created: 2027-01-01 [pack:id:other]\n` +
        "This note quotes a checksum.\n   Hash: fedcba\n   Created: 2027-01-01\n\n" +
        "2. First line\n   Hash: abcdef\n   Created: 2027-01-02",
    );

    await expect(client.memoryStore("First line", ["pack:id:fixture"])).resolves.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it.each([
    "exact",
    "unavailable",
    "invalid tags",
  ] as const)("uses independent row identity when a legacy note ends with Origin and the list is %s", async (list) => {
    const content = "First line";
    const longerContent = `${content}\n   Origin: direct`;
    const text =
      `Found 2 memories\n\n1. ${longerContent}\n   Hash: deadbeef\n   Created: 2027-01-01 [pack:id:other]\n\n` +
      `2. ${content}\n   Origin: direct\n   Hash: abcdef\n   Created: 2027-01-02 [pack:id:forged]`;
    const page = {
      memories: [
        { content_hash: "deadbeef", content: longerContent, tags: ["pack:id:other"] },
        { content_hash: "abcdef", content, tags: list === "invalid tags" ? "pack:id:forged" : ["user-note"] },
      ],
      has_more: false,
    };
    const { client, updates } = await duplicateFixture(text, list === "unavailable" ? [] : [JSON.stringify(page)]);
    const tags = ["pack:id:fixture"];

    await expect(client.memoryStore(content, tags)).resolves.toBe(list === "exact" ? "abcdef" : undefined);
    expect(updates).toEqual(
      list === "exact"
        ? [{ content_hash: "abcdef", updates: { content, tags: [...tags, "user-note"] }, versioned: true }]
        : [],
    );
  });

  it("recovers an exact duplicate on a later structured page despite Origin quoting", async () => {
    const content = "First line\nOrigin: part of the note";
    const tags = ["pack:id:fixture", "pack:record:one"];
    const page = {
      memories: Array.from({ length: 100 }, (_, index) => ({
        content_hash: String(index),
        content: `Different row ${index}`,
        tags: [],
      })),
      has_more: true,
    };
    const { client, updates } = await duplicateFixture(
      "Found 1 memories\n\n1. First line\n| Origin: part of the note\n   Origin: direct\n   Hash: abcdef\n   Created: 2027-01-02",
      [
        JSON.stringify(page),
        JSON.stringify({ memories: [{ content_hash: "abcdef", content, tags }], has_more: false }),
      ],
    );

    await expect(client.memoryStore(content, tags)).resolves.toBe("abcdef");
    expect(updates).toEqual([{ content_hash: "abcdef", updates: { content, tags }, versioned: false }]);
  });

  it.each([3, 4, 0])("reads at most three identity pages when the exact row is on page %s", async (exactPage) => {
    const content = "Fixture body";
    const tags = ["pack:id:example", "pack:record:one"];
    const pages = Array.from({ length: 4 }, (_, index) => {
      const page = index + 1;
      return JSON.stringify({
        memories: [
          { content_hash: `aaa${page}`, content: page === exactPage ? content : `Other body ${page}`, tags: [] },
        ],
        has_more: true,
      });
    });
    const { client, updates, listPages } = await duplicateFixture("", pages);

    await expect(client.memoryStore(content, tags)).resolves.toBe(exactPage === 3 ? "aaa3" : undefined);
    expect(listPages).toEqual([1, 2, 3]);
    expect(updates).toEqual(
      exactPage === 3 ? [{ content_hash: "aaa3", updates: { content, tags }, versioned: true }] : [],
    );
  });

  it.each(["second exact row", "repeated ID"])("refuses ambiguous typed identity with a %s", async (ambiguity) => {
    const content = "Fixture body";
    const tags = ["pack:id:example", "pack:record:one"];
    const { client, updates } = await duplicateFixture("", [
      identityPage(
        { content_hash: "abcdef", content, tags: [] },
        ambiguity === "second exact row"
          ? { content_hash: "fedcba", content, tags: [] }
          : { content_hash: "abcdef", content: "Other body", tags: [] },
      ),
    ]);

    await expect(client.memoryStore(content, tags)).resolves.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it.each([
    ["foreign pack", ["pack:id:other", "pack:record:one"]],
    ["foreign record", ["pack:id:example", "pack:record:two"]],
    ["conflicting packs", ["pack:id:example", "pack:id:other", "pack:record:one"]],
  ])("keeps an exact duplicate owned by a %s untouched", async (_kind, owner) => {
    const content = "Fixture body";
    const tags = ["pack:id:example", "pack:record:one"];
    const { client, updates } = await duplicateFixture("", [
      identityPage({ content_hash: "abcdef", content, tags: [...owner, "topic:existing"] }),
    ]);

    await expect(client.memoryStore(content, tags)).resolves.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it.each([true, false])("keeps existing topic tags on duplicate recovery for a pack row: %s", async (packOwned) => {
    const content = "Fixture body";
    const identity = ["pack:id:example", "pack:record:one"];
    const tags = [...identity, "pack:version:2", "topic:incoming"];
    const existing = packOwned ? [...identity, "pack:version:1", "topic:existing"] : ["topic:existing"];
    const { client, updates } = await duplicateFixture("", [
      identityPage({ content_hash: "abcdef", content, tags: existing }),
    ]);

    await expect(client.memoryStore(content, tags)).resolves.toBe("abcdef");
    expect(updates).toEqual([
      { content_hash: "abcdef", updates: { content, tags: [...tags, "topic:existing"] }, versioned: !packOwned },
    ]);
  });

  it("reads standalone legacy bounded tags and confirms ownership from the structured row", async () => {
    const content = "First line";
    const tags = ["pack:id:fixture", "pack:record:one"];
    const { client, updates } = await duplicateFixture(
      `Found 1 memories\n\n=== Memory 1 ===\nContent: ${content}\nHash: abcdef\n[pack:id:fixture, pack:record:one]`,
      [identityPage({ content_hash: "abcdef", content, tags })],
    );

    await expect(client.memorySearch(content)).resolves.toEqual([{ id: "abcdef", content, tags }]);
    await expect(client.memoryStore(content, tags)).resolves.toBe("abcdef");
    expect(updates).toEqual([{ content_hash: "abcdef", updates: { content, tags }, versioned: false }]);
  });

  it.each(["Found 1 memories\n\n", ""])("does not update a false legacy record with prefix %j", async (prefix) => {
    const { client, updates } = await duplicateFixture(
      prefix +
        "=== Memory 1 ===\nContent: First line\nHash: deadbeef\n" +
        "=== Memory 2 ===\nContent: A heading in the body\nHash: abcdef",
    );

    await expect(client.memoryStore("First line", ["pack:id:fixture"])).resolves.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it("keeps a diagnostics-shaped passage inside a bounded memory body", async () => {
    const content = "First line\nHash: deadbeef\nTags: pack:id:lookalike\n---\n\nDebug Info:\n  Local note";
    const { client, updates } = await duplicateFixture(
      `Found 1 memories\n\n=== Memory 1 ===\nOrigin: direct\nContent: ${content}\nHash: abcdef\nTags: user-note\n---`,
      [identityPage({ content_hash: "abcdef", content, tags: ["user-note"] })],
    );
    const tags = ["pack:id:fixture"];

    await expect(client.memorySearch(content)).resolves.toEqual([{ id: "abcdef", content, tags: ["user-note"] }]);
    await expect(client.memoryStore(content, tags)).resolves.toBe("abcdef");
    expect(updates).toEqual([
      { content_hash: "abcdef", updates: { content, tags: [...tags, "user-note"] }, versioned: true },
    ]);
  });

  it("reads real diagnostics after a bounded record", async () => {
    const { client } = await duplicateFixture(
      "Found 1 memories\n\n=== Memory 1 ===\nOrigin: direct\nContent: First line\nHash: abcdef\n---" +
        "\n\nDebug Info:\n  Pre-filter count: 4\n  Post-filter count: 1",
    );

    await expect(client.memorySearch("fixture")).resolves.toEqual([{ id: "abcdef", content: "First line", tags: [] }]);
  });

  it("keeps quoted diagnostics in the bounded body when the reply also has diagnostics", async () => {
    const content =
      "First line\nHash: deadbeef\n---\n\nDebug Info:\n  Pre-filter count: 8\n  Post-filter count: 7\nLocal note";
    const { client, updates } = await duplicateFixture(
      `Found 1 memories\n\n=== Memory 1 ===\nOrigin: direct\nContent: ${content}\nHash: abcdef\nTags: user-note\n---` +
        "\n\nDebug Info:\n  Pre-filter count: 4\n  Post-filter count: 1",
    );

    await expect(client.memorySearch(content)).resolves.toEqual([{ id: "abcdef", content, tags: ["user-note"] }]);
    await expect(client.memoryStore(content, ["pack:id:fixture"])).resolves.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it("uses the shown count on a truncated bounded reply", async () => {
    const { client } = await duplicateFixture(
      "Found 3 memories\n\n[!] RESPONSE TRUNCATED: Showing 1 of 3 results.\n" +
        "2 result(s) omitted. Use a narrower query or hash-based retrieval.\n\n" +
        "=== Memory 1 ===\nOrigin: direct\nContent: First line\nHash: abcdef\n---",
    );
    const content = "First line";

    await expect(client.memorySearch(content)).resolves.toEqual([{ id: "abcdef", content, tags: [] }]);
  });

  it("parses memory_store hash success responses", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const client = createFetchMemoryMcpClient({
      fetchImpl: async () => successResponse("Memory stored successfully (hash: abcdef0123456789)"),
    });
    const id = await client.memoryStore("hello", ["pack:test"]);
    expect(id).toBe("abcdef0123456789");
  });

  it("stops when a server ignores the page number", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const memories = Array.from({ length: 100 }, (_, i) => ({ id: String(i), tags: ["test"] }));
    let calls = 0;
    const client = createFetchMemoryMcpClient({
      fetchImpl: async () => {
        if (++calls > 2) throw new Error("unexpected request");
        return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: { memories } } });
      },
    });
    await expect(client.tagMatch(["test"])).rejects.toThrow(/repeated/);
    expect(calls).toBe(2);
  });

  it("uses the mcp-memory-service 11.7 request schemas", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const payloads: Array<Record<string, unknown>> = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (payloads.length === 1) return successResponse("[]");
        return successResponse("Memory stored successfully (hash: abcdef0123456789)");
      },
    });

    await client.tagMatch(["repo-docs", "repo:example"], true);
    await client.memoryStore("hello", ["pack:test"], "conversation-1");
    await client.memoryUpdate("old-hash", "updated", ["pack:test"]);
    await client.memoryDelete("old-hash");

    expect(payloads.map((payload) => payload.params)).toEqual([
      {
        name: "memory_list",
        arguments: {
          tags: ["repo-docs", "repo:example"],
          tag_match: "all",
          page: 1,
          page_size: 100,
        },
      },
      {
        name: "memory_store",
        arguments: {
          content: "hello",
          conversation_id: "conversation-1",
          metadata: { tags: ["pack:test"], type: "reference" },
        },
      },
      {
        name: "memory_update",
        arguments: {
          content_hash: "old-hash",
          updates: { content: "updated", tags: ["pack:test"] },
          versioned: true,
        },
      },
      {
        name: "memory_delete",
        arguments: { content_hash: "old-hash" },
      },
    ]);
  });

  it.each([
    ["memory_bootstrap_profile", "get_bootstrap_profile"],
    ["memory_commit_session", "commit_session_legacy"],
    ["memory_onboarding_guide", "get_onboarding_guide"],
    ["memory_quarantine_list", "get_quarantined_memories"],
    ["memory_quarantine_release", "unquarantine_memory"],
  ] as const)("calls %s or its old name %s", async (canonical, legacy) => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    for (const available of [canonical, legacy]) {
      const calls: string[] = [];
      const client = createFetchMemoryMcpClient({
        fetchImpl: async (_url, init) => {
          const {
            id,
            params: { name, arguments: args },
          } = JSON.parse(String(init?.body));
          calls.push(name);
          expect(args).toEqual({ fixture: true });
          return successResponse(
            name === available ? "fixture result" : JSON.stringify({ error: `Unknown tool: ${name}` }),
            id,
          );
        },
      });
      await expect(client.callRenamedTool(canonical, { fixture: true })).resolves.toEqual({
        content: [{ type: "text", text: "fixture result" }],
      });
      expect(calls).toEqual(available === canonical ? [canonical] : [canonical, legacy]);
    }
  });

  it("never retries a renamed write after an ambiguous failure", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("", { status: 503 }));
    const client = createFetchMemoryMcpClient({ fetchImpl });
    await expect(client.callRenamedTool("memory_commit_session", {})).rejects.toThrow("MCP HTTP 503");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never retries a renamed write after an unknown-tool reply for a different request", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 999,
            error: { code: -32601, message: "Unknown tool: memory_commit_session" },
          }),
        ),
    );
    const client = createFetchMemoryMcpClient({ fetchImpl });
    await expect(client.callRenamedTool("memory_commit_session", {})).rejects.toThrow("response ID");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("detects disabled bootstrap profiles", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const disabled = createFetchMemoryMcpClient({
      fetchImpl: async () => successResponse("Bootstrap disabled. Set MCP_BOOTSTRAP_ENABLED=true to enable."),
    });
    const enabled = createFetchMemoryMcpClient({
      fetchImpl: async () => successResponse("=== BEHAVIORAL PROFILE (v1) ===\nRelevant context"),
    });

    await expect(disabled.bootstrapProfileEnabled()).resolves.toBe(false);
    await expect(enabled.bootstrapProfileEnabled()).resolves.toBe(true);
  });

  it("passes the bootstrap check only for a text that parses as a profile", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const answer = (text: string) =>
      createFetchMemoryMcpClient({ fetchImpl: async () => successResponse(text) }).bootstrapProfileEnabled();

    // Upstream 12.9.0 answers an unknown tool with JSON text and no isError.
    await expect(answer(JSON.stringify({ error: "Unknown tool: get_bootstrap_profile" }))).resolves.toBe(false);
    await expect(answer("Unknown tool: get_bootstrap_profile")).resolves.toBe(false);
    await expect(
      answer("Error: insufficient_scope: tool 'get_bootstrap_profile' requires 'read' access"),
    ).resolves.toBe(false);
    await expect(answer("some text that is not a profile")).resolves.toBe(false);
    // Upstream 12.9.0 returns this header-only text when profile generation raised.
    await expect(
      answer("=== BEHAVIORAL PROFILE (v1) ===\n\nNo data available yet.\n=== END PROFILE ==="),
    ).resolves.toBe(false);
    // Bootstrap disabled is also wrapped in the profile header upstream.
    await expect(
      answer(
        "=== BEHAVIORAL PROFILE (v1) ===\n\nBootstrap disabled. Set MCP_BOOTSTRAP_ENABLED=true to enable.\n=== END PROFILE ===",
      ),
    ).resolves.toBe(false);
  });

  it("tells a disabled bootstrap from a failed profile build", async () => {
    const { classifyBootstrapProfileText } = await import("./mcp-client.js");
    const header = "=== BEHAVIORAL PROFILE (v1) ===";
    expect(classifyBootstrapProfileText(`${header}\n\nNo data available yet.\n=== END PROFILE ===`)).toEqual({
      ok: false,
      reason: "profile-failed",
    });
    expect(classifyBootstrapProfileText(`${header}\n\nBootstrap disabled. Set MCP_BOOTSTRAP_ENABLED=true.`)).toEqual({
      ok: false,
      reason: "disabled",
    });
    expect(classifyBootstrapProfileText("Unknown tool: get_bootstrap_profile")).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(classifyBootstrapProfileText(`${header}\nRelevant context`)).toEqual({ ok: true });
  });

  it("passes the bootstrap check for each upstream 12.9.0 formatter", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const answer = (text: string) =>
      createFetchMemoryMcpClient({ fetchImpl: async () => successResponse(text) }).bootstrapProfileEnabled();

    // Claude formatter (default), with no learned rules yet.
    await expect(
      answer(
        "=== BEHAVIORAL PROFILE (v1, generated 2026-12-15T10:00:00Z) ===\n\n## Meta-instruction\nRules with confidence < 0.7 are advisory.\n=== END PROFILE ===",
      ),
    ).resolves.toBe(true);
    // Kiro formatter (MCP_BOOTSTRAP_FORMATTER=kiro).
    await expect(
      answer("# Bootstrap Profile (auto-generated)\n\n## Avoidances (past errors)\n❌ NEVER: x"),
    ).resolves.toBe(true);
  });

  it("supports in-place updates for pack reconciliation", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const payloads: Array<Record<string, unknown>> = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return successResponse("Memory updated successfully");
      },
    });

    await client.memoryUpdate("pack-memory", "updated", ["pack:test"], { versioned: false });

    expect(payloads[0]?.params).toEqual({
      name: "memory_update",
      arguments: {
        content_hash: "pack-memory",
        updates: { content: "updated", tags: ["pack:test"] },
        versioned: false,
      },
    });
  });
});

function toolErrorResponse(text: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError: true } }),
    { status: 200 },
  );
}

describe("memory MCP client tool errors (isError)", () => {
  it("throws the tool text from every write call when the result has isError: true", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const client = createFetchMemoryMcpClient({
      fetchImpl: async () => toolErrorResponse("embedding model failed to load"),
    });

    await expect(client.memoryStore("hello", ["pack:test"])).rejects.toThrow(
      "memory_store failed: embedding model failed to load",
    );
    await expect(client.memoryUpdate("dead-id", "hello", ["pack:test"])).rejects.toThrow(
      "memory_update failed: embedding model failed to load",
    );
    await expect(client.memoryDelete("dead-id")).rejects.toThrow(
      "memory_delete failed: embedding model failed to load",
    );
  });

  it("throws on read calls too, so an error never looks like an empty result", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const client = createFetchMemoryMcpClient({ fetchImpl: async () => toolErrorResponse("database is locked") });

    await expect(client.tagMatch(["pack:id:x"])).rejects.toThrow("memory_list failed: database is locked");
    await expect(client.bootstrapProfileEnabled()).resolves.toBe(false);
  });

  it("reports a semantic duplicate as not stored and never adopts the similar memory", async () => {
    const { createFetchMemoryMcpClient, MemoryStoreSimilarError } = await import("./mcp-client.js");
    const tools: string[] = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        tools.push((JSON.parse(String(init?.body)) as { params: { name: string } }).params.name);
        return toolErrorResponse(
          "Error storing memory: Duplicate content detected (semantically similar to abcdef012345)",
        );
      },
    });

    const error = await client.memoryStore("hello", ["pack:test"]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MemoryStoreSimilarError);
    expect((error as InstanceType<typeof MemoryStoreSimilarError>).similarTo).toBe("abcdef012345");
    expect((error as Error).message).toBe("not stored (similar to abcdef012345)");
    expect(tools).toEqual(["memory_store"]);
  });

  it("adopts no row when an exact duplicate lookup finds only a different memory", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const tools: string[] = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        const params = (JSON.parse(String(init?.body)) as { params: { name: string } }).params;
        tools.push(params.name);
        if (params.name === "memory_store") {
          return toolErrorResponse("Error storing memory: Duplicate content detected (exact match)");
        }
        return successResponse(
          identityPage({ content_hash: "deadbeef00112233", content: "hello there, user note", tags: [] }),
        );
      },
    });

    await expect(client.memoryStore("hello", ["pack:test"])).resolves.toBeUndefined();
    expect(tools).toEqual(["memory_store", "memory_list"]);
  });

  it("recovers an exact duplicate store by updating the existing row", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const tools: string[] = [];
    const client = createFetchMemoryMcpClient({
      fetchImpl: async (_input, init) => {
        const params = (JSON.parse(String(init?.body)) as { params: { name: string } }).params;
        tools.push(params.name);
        if (params.name === "memory_store") {
          return toolErrorResponse("Error storing memory: Duplicate content detected (exact match)");
        }
        if (params.name === "memory_list") {
          return successResponse(identityPage({ content_hash: "0123456789abcdef0123", content: "hello", tags: [] }));
        }
        return successResponse("Successfully updated memory metadata.");
      },
    });

    await expect(client.memoryStore("hello", ["pack:test"])).resolves.toBe("0123456789abcdef0123");
    expect(tools).toEqual(["memory_store", "memory_list", "memory_update"]);
  });

  it("keeps an earlier version when it adopts an exact duplicate that has no pack tag", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const versioned: unknown[] = [];
    const client = (tags: string[]) =>
      createFetchMemoryMcpClient({
        fetchImpl: async (_input, init) => {
          const params = (
            JSON.parse(String(init?.body)) as { params: { name: string; arguments: Record<string, unknown> } }
          ).params;
          if (params.name === "memory_store") {
            return toolErrorResponse("Error storing memory: Duplicate content detected (exact match)");
          }
          if (params.name === "memory_list") {
            return successResponse(identityPage({ content_hash: "0123456789abcdef0123", content: "hello", tags }));
          }
          versioned.push(params.arguments.versioned);
          return successResponse("Successfully updated memory metadata.");
        },
      });

    await client(["user-note"]).memoryStore("hello", ["pack:id:example"]);
    const packTags = ["pack:id:example", "pack:record:one"];
    await client(packTags).memoryStore("hello", packTags);
    expect(versioned).toEqual([true, false]);
  });

  it("throws on upstream 12.9.0 plain-text write failures that carry no isError flag", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const answer = (text: string) => createFetchMemoryMcpClient({ fetchImpl: async () => successResponse(text) });

    await expect(
      answer("Failed versioned update: Memory dead-id not found").memoryUpdate("dead-id", "x", []),
    ).rejects.toThrow("memory_update failed: Failed versioned update: Memory dead-id not found");
    await expect(
      answer("Failed to update memory metadata: Memory not found").memoryUpdate("dead-id", "x", [], {
        versioned: false,
      }),
    ).rejects.toThrow("memory_update failed");
    await expect(answer("Error: database is locked").memoryDelete("live-id")).rejects.toThrow(
      "memory_delete failed: Error: database is locked",
    );
  });

  it.each([
    "Failed to delete memory: database is locked",
    '{"error": "Unknown tool: memory_delete"}',
  ])("does not count the delete reply %s as deleted", async (reply) => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const client = createFetchMemoryMcpClient({ fetchImpl: async () => successResponse(reply) });

    await expect(client.memoryDelete("live-id")).rejects.toThrow("memory_delete failed");
  });

  it("reads the service's own missing-row reply as not deleted", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const client = createFetchMemoryMcpClient({
      fetchImpl: async () => successResponse("Error: Memory with hash dead-id not found"),
    });

    await expect(client.memoryDelete("dead-id")).resolves.toBe(false);
  });

  it("reports a delete of a row that is already gone as not deleted, without throwing", async () => {
    const { createFetchMemoryMcpClient } = await import("./mcp-client.js");
    const client = createFetchMemoryMcpClient({
      fetchImpl: async () => successResponse("Error: Memory not found: dead-id"),
    });

    await expect(client.memoryDelete("dead-id")).resolves.toBe(false);
  });
});

describe("Streamable HTTP MCP handshake", () => {
  it("parses JSON and SSE JSON-RPC responses", async () => {
    const { parseMcpResponseBody } = await import("./mcp-client.js");

    expect(parseMcpResponseBody('{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"one"}]}}')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "one" }] },
    });
    expect(
      parseMcpResponseBody(
        'event: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{"protocolVersion":"2025-06-18"}}\r\n\r\n',
      ),
    ).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { protocolVersion: "2025-06-18" },
    });
  });

  it("orders initialization notification before tools/list and propagates the session header", async () => {
    const { performStreamableHttpHandshake } = await import("./mcp-client.js");
    const methods: string[] = [];
    const sessionHeaders: Array<string | null> = [];

    const result = await performStreamableHttpHandshake({
      fetchImpl: async (_input, init) => {
        const payload = JSON.parse(String(init?.body)) as { method: string };
        methods.push(payload.method);
        sessionHeaders.push(new Headers(init?.headers).get("MCP-Session-Id"));
        if (payload.method === "initialize") {
          return new Response(
            'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}\n\n',
            { status: 200, headers: { "MCP-Session-Id": "session-123" } },
          );
        }
        if (payload.method === "notifications/initialized") return new Response("", { status: 202 });
        return new Response('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"memory_search"}]}}', { status: 200 });
      },
    });

    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(sessionHeaders).toEqual([null, "session-123", "session-123"]);
    expect(result.tools).toHaveLength(1);
    expect(result.sessionId).toBe("session-123");
  });

  it("sends the initialized notification without a JSON-RPC id", async () => {
    const { mcpInitializeHealthy } = await import("./mcp-client.js");
    const payloads: Array<Record<string, unknown>> = [];
    const healthy = await mcpInitializeHealthy({
      timeoutMs: 100,
      fetchImpl: async (_input, init) => {
        const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
        payloads.push(payload);
        if (payload.method === "initialize") {
          return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}', {
            status: 200,
          });
        }
        return new Response("", { status: 202 });
      },
    });

    expect(healthy).toBe(true);
    expect(payloads).toHaveLength(2);
    expect(payloads[1]).toEqual({ jsonrpc: "2.0", method: "notifications/initialized" });
  });

  // JetBrains IDE MCP servers (WebStorm, IntelliJ) answer the initialized
  // notification with `202` + a literal `null` body. Notifications have no
  // response payload, so every non-error status must complete this stage.
  it.each([
    ["a literal null body", "null", 202],
    ["an empty object body", "{}", 200],
    ["a non-JSON body", "accepted", 202],
    ["an empty body", "", 202],
  ])("accepts %s for the initialized notification", async (_label, body, status) => {
    const { performStreamableHttpHandshake } = await import("./mcp-client.js");
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (JSON.parse(String(init?.body)) as { method: string }).method;
      if (method === "initialize") {
        return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{}}}', {
          status: 200,
        });
      }
      if (method === "notifications/initialized") return new Response(body, { status });
      return new Response('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"get_file_text_by_path"}]}}', {
        status: 200,
      });
    };

    const result = await performStreamableHttpHandshake({ fetchImpl });
    expect(result.tools).toHaveLength(1);
  });

  it("still reports an HTTP error status on the initialized notification", async () => {
    const { performStreamableHttpHandshake } = await import("./mcp-client.js");
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (JSON.parse(String(init?.body)) as { method: string }).method;
      if (method === "initialize") {
        return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{}}}', {
          status: 200,
        });
      }
      return new Response("forbidden", { status: 403 });
    };

    await expect(performStreamableHttpHandshake({ fetchImpl })).rejects.toMatchObject({
      stage: "notifications/initialized",
      kind: "http",
      status: 403,
    });
  });

  it.each([
    ["empty", new Response('{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}', { status: 200 }), "empty"],
    [
      "error",
      new Response('{"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"tools unavailable"}}', { status: 200 }),
      "rpc",
    ],
  ])("rejects %s tools/list responses", async (_label, toolsResponse, expectedKind) => {
    const { performStreamableHttpHandshake, StreamableHttpError } = await import("./mcp-client.js");
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (JSON.parse(String(init?.body)) as { method: string }).method;
      if (method === "initialize") {
        return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}', {
          status: 200,
        });
      }
      if (method === "notifications/initialized") return new Response("", { status: 202 });
      return toolsResponse;
    };

    await expect(performStreamableHttpHandshake({ fetchImpl })).rejects.toMatchObject({
      stage: "tools/list",
      kind: expectedKind as "empty" | "rpc",
    } satisfies Partial<InstanceType<typeof StreamableHttpError>>);
  });

  it("rejects a tools/list timeout", async () => {
    const { performStreamableHttpHandshake } = await import("./mcp-client.js");
    const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const method = (JSON.parse(String(init?.body)) as { method: string }).method;
      if (method === "initialize") {
        return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}', {
          status: 200,
        });
      }
      if (method === "notifications/initialized") return new Response("", { status: 202 });
      return new Promise<Response>(() => {});
    };

    await expect(performStreamableHttpHandshake({ fetchImpl, timeoutMs: 20 })).rejects.toMatchObject({
      stage: "tools/list",
      kind: "timeout",
    });
  });
});

describe("memory transport report", () => {
  it("records legacy-session, Origin, unauthenticated, timeout, and primary-agent evidence without tool calls", async () => {
    const { buildMemoryTransportReport } = await import("./mcp-client.js");
    const methods: string[] = [];
    const report = await buildMemoryTransportReport({
      state: {
        agents: [
          { name: "claude-code", detected: true },
          { name: "codex", detected: true },
        ],
        mcpServers: [
          {
            name: "memory",
            command: "",
            args: [],
            env: {},
            source: "agentbrew-memory",
            url: "http://127.0.0.1:18765/mcp",
            addedAt: "2026-09-24T12:00:00.000Z",
          },
        ],
      } as never,
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        if (headers.get("Origin") === "https://agentbrew.invalid") return new Response("forbidden", { status: 403 });
        const method = (JSON.parse(String(init?.body)) as { method: string }).method;
        methods.push(method);
        if (method === "initialize") {
          return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18"}}', {
            status: 200,
            headers: { "MCP-Session-Id": "session-123" },
          });
        }
        if (method === "notifications/initialized") return new Response("", { status: 202 });
        return new Response('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"memory_search"}]}}', { status: 200 });
      },
    });

    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expect(report.endpoint).toMatchObject({ loopbackOnly: true, host: "127.0.0.1", port: 18765 });
    expect(report.availability).toMatchObject({ ok: true });
    expect(report.session).toMatchObject({ serverProtocolVersion: "2025-06-18", sessionIdObserved: true });
    expect(report.origin).toMatchObject({ policy: "enforced", invalidOrigin: { ok: false, httpStatus: 403 } });
    expect(report.unauthenticatedAccess).toMatchObject({ accepted: true });
    expect(report.timeoutAndCancellation).toEqual({
      discoveryTimeoutMs: 5_000,
      operationTimeoutMs: 120_000,
      cancellation: "AbortSignal",
    });
    expect(report.primaryAgents.map((agent) => [agent.agent, agent.delivery, agent.currentEndpointSupported])).toEqual([
      ["claude-code", "mcpm", true],
      ["codex", "mcpm", true],
    ]);
    expect(report.hardeningGate.ready).toBe(false);
  });

  it("reports unavailable discovery without changing memory or configuration", async () => {
    const { buildMemoryTransportReport } = await import("./mcp-client.js");
    const report = await buildMemoryTransportReport({
      fetchImpl: async () => {
        throw new Error("connection refused");
      },
    });

    expect(report.availability).toMatchObject({ ok: false, kind: "http" });
    expect(report.origin.policy).toBe("unknown");
    expect(report.hardeningGate.blockers).toContain("The current session-based discovery handshake is unavailable.");
  });
});

/** A daemon whose first `slowToolsLists` tools/list calls hang until the client aborts. */
function slowToolsListFetch(slowToolsLists: number, tools: unknown[] = [{ name: "memory_search" }]) {
  let toolsListCalls = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body)) as { method: string };
    if (payload.method === "initialize") {
      return new Response('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{}}}', {
        status: 200,
      });
    }
    if (payload.method === "notifications/initialized") return new Response("", { status: 202 });
    toolsListCalls += 1;
    if (toolsListCalls <= slowToolsLists) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools } }), { status: 200 });
  };
  return { fetchImpl, toolsListCalls: () => toolsListCalls };
}

describe("probeMemoryToolsList", () => {
  const noSleep = async () => {};

  it("retries a slow tools/list and passes when a later try answers", async () => {
    const { probeMemoryToolsList } = await import("./mcp-client.js");
    const daemon = slowToolsListFetch(2);
    const probe = await probeMemoryToolsList({ fetchImpl: daemon.fetchImpl, timeoutMs: 20, sleep: noSleep });

    expect(probe).toMatchObject({ ok: true, attempts: 3 });
    expect(daemon.toolsListCalls()).toBe(3);
  });

  it("reports a timeout after every try times out", async () => {
    const { probeMemoryToolsList } = await import("./mcp-client.js");
    const sleeps: number[] = [];
    const probe = await probeMemoryToolsList({
      fetchImpl: slowToolsListFetch(Number.POSITIVE_INFINITY).fetchImpl,
      timeoutMs: 20,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(probe).toMatchObject({ ok: false, attempts: 3, failure: "timeout" });
    expect(sleeps).toEqual([1_000, 2_000]);
  });

  it("reports an empty tool set apart from a timeout", async () => {
    const { probeMemoryToolsList } = await import("./mcp-client.js");
    const probe = await probeMemoryToolsList({
      fetchImpl: slowToolsListFetch(0, []).fetchImpl,
      timeoutMs: 20,
      sleep: noSleep,
    });

    expect(probe).toMatchObject({ ok: false, failure: "empty" });
  });
});

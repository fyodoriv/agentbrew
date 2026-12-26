import { describe, expect, it, vi } from "vitest";
import type { MemoryMcpClient } from "./mcp-client.js";
import { probeMemoryRoundTrip } from "./round-trip.js";

/** An in-memory stand-in for the service; `broken` makes one call misbehave. */
function fakeClient(broken: Partial<MemoryMcpClient> = {}) {
  const rows = new Map<string, string>([["user-row", "a note that is not ours"]]);
  const client = {
    initialize: vi.fn(async () => true),
    memoryStore: vi.fn(async (content: string) => {
      rows.set("synthetic-row", content);
      return "synthetic-row";
    }),
    memorySearch: vi.fn(async (query: string) =>
      [...rows].filter(([, content]) => content === query).map(([id, content]) => ({ id, content, tags: [] })),
    ),
    memoryDelete: vi.fn(async (id: string) => rows.delete(id)),
    ...broken,
  } as unknown as MemoryMcpClient;
  return { client, rows };
}

describe("probeMemoryRoundTrip", () => {
  it("stores, recalls and deletes one record and leaves the others", async () => {
    const { client, rows } = fakeClient();
    await expect(probeMemoryRoundTrip(client)).resolves.toEqual({ ok: true });
    expect([...rows.keys()]).toEqual(["user-row"]);
    expect(client.memoryStore).toHaveBeenCalledWith(expect.any(String), ["agentbrew:round-trip"], expect.any(String));
  });

  it("reports the server error of a failed store", async () => {
    const { client } = fakeClient({
      memoryStore: async () => {
        throw new Error("'tokenizers.Tokenizer' object has no attribute 'encode_batch'");
      },
    });
    await expect(probeMemoryRoundTrip(client)).resolves.toEqual({
      ok: false,
      step: "store",
      detail: "'tokenizers.Tokenizer' object has no attribute 'encode_batch'",
    });
    expect(client.memoryDelete).not.toHaveBeenCalled();
  });

  it("fails a store that returns no record ID", async () => {
    const { client } = fakeClient({ memoryStore: async () => undefined });
    await expect(probeMemoryRoundTrip(client)).resolves.toMatchObject({ ok: false, step: "store" });
  });

  it("deletes the record when the recall fails", async () => {
    const { client, rows } = fakeClient({ memorySearch: async () => [] });
    await expect(probeMemoryRoundTrip(client)).resolves.toMatchObject({ ok: false, step: "recall" });
    expect([...rows.keys()]).toEqual(["user-row"]);
  });

  it("fails when the record survives the delete", async () => {
    const { client } = fakeClient({ memoryDelete: async () => true });
    await expect(probeMemoryRoundTrip(client)).resolves.toMatchObject({ ok: false, step: "delete" });
  });

  it("reports uncertain cleanup without trying another delete", async () => {
    const { client, rows } = fakeClient();
    vi.mocked(client.memoryDelete).mockRejectedValueOnce(new Error("synthetic delete failure"));
    await expect(probeMemoryRoundTrip(client)).resolves.toMatchObject({
      ok: false,
      step: "delete",
      detail: expect.stringContaining("cleanup not sure"),
    });
    expect(client.memoryDelete).toHaveBeenCalledTimes(1);
    expect(rows.has("synthetic-row")).toBe(true);
  });

  it("names the record that could not be deleted", async () => {
    const { client } = fakeClient({ memoryDelete: async () => false });
    await expect(probeMemoryRoundTrip(client)).resolves.toMatchObject({
      ok: false,
      detail: expect.stringContaining("Synthetic record synthetic-row may still be there"),
    });
  });

  it("fails when the service does not answer", async () => {
    const { client } = fakeClient({ initialize: async () => false });
    await expect(probeMemoryRoundTrip(client)).resolves.toMatchObject({ ok: false, step: "store" });
  });
});

import { randomUUID } from "node:crypto";
import { errorMessage } from "../core/errors.js";
import { createFetchMemoryMcpClient, type MemoryMcpClient } from "./mcp-client.js";

/** The first store loads the embedding model, so allow more than a discovery probe. */
const ROUND_TRIP_TIMEOUT_MS = 60_000;
const ROUND_TRIP_TAG = "agentbrew:round-trip";

export type MemoryRoundTrip = { ok: true } | { ok: false; step: "store" | "recall" | "delete"; detail: string };

/**
 * Prove that the memory service saves: store, recall and delete one synthetic
 * record. It touches no other record. Cleanup makes at most one delete attempt
 * and names its record ID when the service cannot confirm deletion. The detail
 * can hold only server error text and that record's ID.
 */
export async function probeMemoryRoundTrip(
  client: MemoryMcpClient = createFetchMemoryMcpClient({ timeoutMs: ROUND_TRIP_TIMEOUT_MS }),
): Promise<MemoryRoundTrip> {
  const marker = randomUUID();
  const content = `agentbrew synthetic round-trip check ${marker}`;
  let step: "store" | "recall" | "delete" = "store";
  let id: string | undefined;
  const found = async () => (await client.memorySearch(content, "exact")).some((row) => row.content.includes(marker));
  const failed = (detail: string): MemoryRoundTrip => ({ ok: false, step, detail });
  const attempt = async (): Promise<MemoryRoundTrip> => {
    if (!(await client.initialize())) return failed("the service did not answer initialize");
    // A conversation ID keeps upstream from refusing the record as similar to an earlier check.
    id = await client.memoryStore(content, [ROUND_TRIP_TAG], marker);
    if (!id) return failed("the service returned no record ID");
    step = "recall";
    if (!(await found())) return failed("the search did not return the stored record");
    step = "delete";
    await client.memoryDelete(id);
    if (await found()) return failed(`record ${id} is still there after the delete`);
    return { ok: true };
  };
  const result = await attempt().catch((error) => failed(errorMessage(error).slice(0, 300)));
  if (result.ok || !id) return result;
  if (result.step !== "delete") {
    try {
      await client.memoryDelete(id);
      if (!(await found())) return result;
    } catch {
      // The service may have accepted the delete even though it did not confirm.
    }
  }
  return { ...result, detail: `${result.detail}. Synthetic record ${id} may still be there (cleanup not sure)` };
}

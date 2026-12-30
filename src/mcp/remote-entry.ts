/** True for an app entry, or a source entry, that names the SSE form. */
export function isSseEntry(entry: object): boolean {
  const { type, transport } = entry as { type?: unknown; transport?: unknown };
  return type === "sse" || transport === "sse";
}

/** Gemini tries a bare URL as HTTP first. Only probes need the fallback. */
export function readRemoteEntry(
  entry: { httpUrl?: unknown; url?: unknown; type?: unknown; transport?: unknown },
  agentName?: string,
): { url: string; transport?: "sse" | "http-first" } | undefined {
  const gemini = agentName === "gemini-cli";
  if (gemini && typeof entry.httpUrl === "string") return { url: entry.httpUrl };
  if (typeof entry.url !== "string") return undefined;
  const { url } = entry;
  if (gemini && entry.type === undefined) return { url, transport: "http-first" };
  if (gemini ? entry.type === "sse" : isSseEntry(entry)) return { url, transport: "sse" };
  return { url };
}

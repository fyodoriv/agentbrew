import {
  networkErrorCode,
  StreamableHttpError,
  type StreamableHttpHandshakeOptions,
  type StreamableHttpHandshakeStage,
} from "../memory/mcp-client.js";

// Only locally defined descriptions may appear in probe output.
class SseProtocolError extends Error {}

const networkCauses = new Map([
  ["ECONNREFUSED", "connection refused"],
  ["ECONNRESET", "connection reset"],
  ["ENOTFOUND", "host not found"],
  ["EAI_AGAIN", "name lookup failed"],
  ["ETIMEDOUT", "connection timed out"],
  ["UND_ERR_CONNECT_TIMEOUT", "connection timed out"],
  ["UND_ERR_SOCKET", "socket closed"],
  ["EHOSTUNREACH", "host unreachable"],
  ["ENETUNREACH", "network unreachable"],
]);

function sseFailure(error: unknown, stage: StreamableHttpHandshakeStage, timedOut: boolean) {
  const prefix = `SSE ${stage}: `;
  if (error instanceof StreamableHttpError) {
    const reason =
      error.kind === "http" && error.status && error.status >= 300 ? `HTTP ${error.status}` : error.message;
    return new StreamableHttpError(prefix + reason, stage, error.kind, error.status, {
      bearerChallenge: error.bearerChallenge,
    });
  }
  if (timedOut) return new StreamableHttpError(`${prefix}timed out`, stage, "timeout");
  const code = networkErrorCode(error);
  if (code && /^[A-Z0-9_]+$/.test(code)) {
    const cause = networkCauses.get(code) ?? "request failed";
    return new StreamableHttpError(`${prefix}${cause} (${code})`, stage, "http", undefined, { networkCode: code });
  }
  const reason =
    error instanceof SseProtocolError
      ? error.message
      : error instanceof SyntaxError
        ? "invalid JSON"
        : "request failed";
  return new StreamableHttpError(prefix + reason, stage, "invalid_response");
}

async function* streamLines(body: NonNullable<Response["body"]>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      const lines = (rest + decoder.decode(chunk.value, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      if (rest.length > 1024 * 1024) throw new SseProtocolError("MCP event line too large");
      for (const line of lines) yield line.replace(/\r$/, "");
    }
  } finally {
    reader.releaseLock();
  }
}

// The stream belongs to one probe. A blank line ends an event, even across chunks.
async function* events(body: NonNullable<Response["body"]>) {
  let event = "message";
  let data: string[] = [];
  let size = 0;
  for await (const line of streamLines(body)) {
    size += line.length;
    if (size > 1024 * 1024) throw new SseProtocolError("MCP event too large");
    if (!line) {
      if (data.length) yield { event, data: data.join("\n") };
      data = [];
      event = "message";
      size = 0;
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  throw new SseProtocolError("MCP event stream ended early");
}

async function reply(stream: ReturnType<typeof events>, id: number) {
  for (;;) {
    const { value } = await stream.next();
    if (!value || value.event !== "message") continue;
    const frame = JSON.parse(value.data);
    if (frame.id !== id || frame.method) continue;
    if (frame.jsonrpc !== "2.0" || frame.error || !frame.result || typeof frame.result !== "object") {
      throw new SseProtocolError("Invalid MCP response");
    }
    return frame.result;
  }
}

async function openStream(response: Response, url: URL) {
  if (!response.ok || !response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) {
    throw new StreamableHttpError("Expected MCP event stream", "initialize", "http", response.status, {
      bearerChallenge: /^Bearer\b/i.test(response.headers.get("www-authenticate") ?? ""),
    });
  }
  const stream = events(response.body);
  const { value } = await stream.next();
  if (!value || value.event !== "endpoint" || !value.data.trim()) throw new SseProtocolError("Missing SSE endpoint");
  const endpoint = new URL(value.data, url);
  if (endpoint.origin !== url.origin) throw new SseProtocolError("Unexpected SSE endpoint origin");
  return { stream, endpoint };
}

export async function performSseHandshake(options: StreamableHttpHandshakeOptions) {
  if (!options.url) throw new SseProtocolError("Missing SSE URL");
  const url = new URL(options.url);
  const send = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const init = { signal: controller.signal, redirect: "error" as const };
  let stage: StreamableHttpHandshakeStage = "initialize";
  try {
    const headers = new Headers(options.headers);
    headers.set("Accept", "text/event-stream");
    const response = await send(url, { ...init, headers });
    const { stream, endpoint } = await openStream(response, url);
    headers.set("Accept", "application/json");
    headers.set("Content-Type", "application/json");
    async function post(method: StreamableHttpHandshakeStage, id?: number, params?: object) {
      stage = method;
      const body = JSON.stringify({ jsonrpc: "2.0", method, id, params });
      const ack = await send(endpoint, { ...init, method: "POST", headers, body });
      await ack.body?.cancel();
      if (!ack.ok) throw new StreamableHttpError("MCP POST failed", method, "http", ack.status);
    }
    await post("initialize", 1, {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: options.clientName, version: options.clientVersion },
    });
    await reply(stream, 1);
    await post("notifications/initialized");
    await post("tools/list", 2);
    const { tools } = await reply(stream, 2);
    if (!Array.isArray(tools) || !tools.length) throw new StreamableHttpError("No tools", stage, "empty");
    return { tools };
  } catch (error) {
    throw sseFailure(error, stage, controller.signal.aborted);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

import { MCP_INTERSECTION_AGENTS } from "../core/mcp-agent-map.js";
import type { AgentBrewState } from "../types.js";
import {
  MEMORY_LEGACY_TOOL_NAMES,
  MEMORY_MANAGED_SERVER_NAME,
  MEMORY_MANAGED_SOURCE,
  MEMORY_MCP_HOST,
  MEMORY_MCP_PORT,
  MEMORY_MCP_URL,
} from "./constants.js";
import { memoryDbBlockReason } from "./db-guard.js";

export interface MemoryMcpMemoryRow {
  id: string;
  content: string;
  tags: string[];
  metadata?: Record<string, unknown>;
}

export interface MemoryIngestOptions {
  directoryPath: string;
  fileExtensions: string[];
  maxFiles?: number;
  recursive: boolean;
  memoryType: string;
  chunkSize: number;
  tags: string[];
}

/**
 * Why the bootstrap tool is not serving a profile.
 * `profile-failed`: the server raised while it built the profile. Upstream
 * hides the error behind a "No data available yet." profile and logs it.
 */
export type MemoryBootstrapProbe = { ok: true } | { ok: false; reason: "disabled" | "profile-failed" | "unavailable" };

export interface MemoryIngestResult {
  chunksStored: number;
}

export interface MemoryMcpClient {
  initialize(): Promise<boolean>;
  bootstrapProfileEnabled(): Promise<boolean>;
  /** Like `bootstrapProfileEnabled`, but says why the profile is not served. */
  bootstrapProfileProbe?(): Promise<MemoryBootstrapProbe>;
  tagMatch(tags: string[], matchAll?: boolean): Promise<MemoryMcpMemoryRow[]>;
  memorySearch(query: string, mode?: "semantic" | "exact" | "hybrid" | "ranked"): Promise<MemoryMcpMemoryRow[]>;
  memoryIngest(options: MemoryIngestOptions): Promise<MemoryIngestResult>;
  memoryStore(content: string, tags: string[], conversationId?: string): Promise<string | undefined>;
  memoryUpdate(
    id: string,
    content: string,
    tags: string[],
    options?: { versioned?: boolean },
  ): Promise<string | undefined>;
  memoryDelete(id: string): Promise<boolean>;
}

export interface FetchMemoryMcpClientOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type StreamableHttpHandshakeStage = "initialize" | "notifications/initialized" | "tools/list";

export type StreamableHttpErrorKind = "timeout" | "http" | "rpc" | "empty" | "invalid_response";

export interface McpJsonRpcError {
  code?: number;
  message?: string;
  data?: unknown;
}

export interface McpJsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: McpJsonRpcError;
}

export class StreamableHttpError extends Error {
  /** Socket error code behind a failed fetch, e.g. `ECONNREFUSED`. */
  readonly networkCode?: string;
  readonly bearerChallenge?: boolean;

  constructor(
    message: string,
    readonly stage: StreamableHttpHandshakeStage,
    readonly kind: StreamableHttpErrorKind,
    readonly status?: number,
    details?: { networkCode?: string; bearerChallenge?: boolean },
  ) {
    super(message);
    this.name = "StreamableHttpError";
    this.networkCode = details?.networkCode;
    this.bearerChallenge = details?.bearerChallenge;
  }
}

/** `fetch` hides the socket error in `cause`; surface its code when present. */
export function networkErrorCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
  const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

export interface StreamableHttpHandshakeOptions {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  protocolVersion?: string;
  clientName?: string;
  clientVersion?: string;
  headers?: Record<string, string>;
}

export interface StreamableHttpHandshakeResult {
  initialize: McpJsonRpcResponse;
  tools: unknown[];
  sessionId?: string;
}

const DEFAULT_MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_CLIENT_NAME = "agentbrew";
const DEFAULT_CLIENT_VERSION = "1.0.0";
const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
const DEFAULT_MEMORY_OPERATION_TIMEOUT_MS = 120_000;
const PRIMARY_MEMORY_AGENTS = ["claude-code", "codex"] as const;

type PrimaryMemoryAgent = (typeof PRIMARY_MEMORY_AGENTS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse a Streamable HTTP response body. MCP servers may return one JSON-RPC
 * response as application/json or wrap it in a text/event-stream `data:`
 * frame. Ignore SSE comments/metadata and return the first valid JSON-RPC
 * object.
 */
export function parseMcpResponseBody(body: string): McpJsonRpcResponse | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;

  const parseCandidate = (candidate: string): McpJsonRpcResponse | undefined => {
    if (!candidate || candidate === "[DONE]") return undefined;
    try {
      const parsed: unknown = JSON.parse(candidate);
      return isRecord(parsed) ? (parsed as McpJsonRpcResponse) : undefined;
    } catch {
      return undefined;
    }
  };

  const direct = parseCandidate(trimmed);
  if (direct) return direct;

  for (const event of trimmed.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).replace(/^ /, ""))
      .join("\n")
      .trim();
    const parsed = parseCandidate(data);
    if (parsed) return parsed;
  }

  return undefined;
}

function responseSessionId(response: Response): string | undefined {
  return response.headers.get("MCP-Session-Id") ?? response.headers.get("Mcp-Session-Id") ?? undefined;
}

function stageForMethod(method: string): StreamableHttpHandshakeStage {
  if (method === "initialize") return "initialize";
  if (method === "notifications/initialized") return "notifications/initialized";
  return "tools/list";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class McpRequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpRequestTimeoutError";
  }
}

async function withMcpRequestTimeout<T>(
  timeoutMs: number,
  message: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new McpRequestTimeoutError(message));
      }, timeoutMs);
      operation(controller.signal).then(resolve, reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildRpcPayload(method: string, params?: Record<string, unknown>, id?: number): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    ...(id === undefined ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  };
}

function buildRpcHeaders(base: Record<string, string>, sessionId?: string): Record<string, string> {
  return {
    ...base,
    ...(sessionId ? { "MCP-Session-Id": sessionId } : {}),
  };
}

async function sendMcpRequest(options: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
  timeoutMs: number;
  timeoutMessage: string;
}): Promise<{ response: Response; body: string }> {
  if (options.url === MEMORY_MCP_URL) {
    const blocked = memoryDbBlockReason(undefined, "http");
    if (blocked) throw new Error(blocked);
  }
  return withMcpRequestTimeout(options.timeoutMs, options.timeoutMessage, async (signal) => {
    const response = await options.fetchImpl(options.url, {
      method: "POST",
      headers: options.headers,
      body: JSON.stringify(options.payload),
      signal,
    });
    return { response, body: await response.text() };
  });
}

function hasBearerChallenge(response: Response): boolean {
  const header = response.headers.get("www-authenticate");
  if (!header) return false;
  // A comma inside a quoted parameter cannot start another challenge.
  const unquoted = header.replace(/"(?:[^"\\]|\\.)*"/g, "");
  if (unquoted.includes('"')) return false;
  return unquoted.split(",").some((part) => /^Bearer(?:[ \t]+(?=[^\s=])|$)/i.test(part.trim()));
}

function parseStreamableResponse(
  method: StreamableHttpHandshakeStage,
  response: Response,
  body: string,
): McpJsonRpcResponse | undefined {
  const stage = stageForMethod(method);
  if (!response.ok) {
    throw new StreamableHttpError(
      `MCP ${method} returned HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
      stage,
      "http",
      response.status,
      { bearerChallenge: response.status === 401 && hasBearerChallenge(response) },
    );
  }
  // JSON-RPC notifications carry no response payload. Servers legitimately answer
  // with 202 + empty body, `null`, or `{}` (JetBrains IDEs send `null`), so any
  // non-error HTTP status ends this stage successfully.
  if (method === "notifications/initialized") return undefined;
  const parsed = parseMcpResponseBody(body);
  if (!parsed) {
    throw new StreamableHttpError(
      `MCP ${method} returned an empty or invalid JSON/SSE response`,
      stage,
      "invalid_response",
      response.status,
    );
  }
  if (parsed.error) {
    throw new StreamableHttpError(parsed.error.message ?? JSON.stringify(parsed.error), stage, "rpc", response.status);
  }
  return parsed;
}

/**
 * A `tools/call` result that the server marked `isError: true`, or a write
 * tool's plain-text failure. Write paths must throw it so no ledger advances
 * over a failed write.
 */
export class McpToolError extends Error {
  constructor(
    readonly tool: string,
    readonly toolText: string,
  ) {
    super(`${tool} failed: ${toolText.trim().slice(0, 500) || "tool reported an error"}`);
    this.name = "McpToolError";
  }
}

/**
 * Upstream refused a store as a semantic duplicate of another memory. Nothing
 * was stored, and the similar memory belongs to someone else (often the user),
 * so callers must never adopt or overwrite it.
 */
export class MemoryStoreSimilarError extends Error {
  constructor(readonly similarTo: string) {
    super(`not stored (similar to ${similarTo})`);
    this.name = "MemoryStoreSimilarError";
  }
}

class McpRpcResponseError extends Error {}

function parseMcpResult(response: Response, body: string, toolName?: string, expectedId?: number): unknown {
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
  if (!body.trim()) return undefined;
  const frame = parseMcpResponseBody(body);
  if (!frame) throw new Error("empty MCP response");
  if (expectedId !== undefined && frame.id !== expectedId) throw new Error("MCP response ID did not match");
  if (frame.error) throw new McpRpcResponseError(frame.error.message ?? "MCP error");
  // MCP reports a failed tool as a result with isError: true, not as a
  // JSON-RPC error. Upstream 12.9.0 raises on failed writes to set it.
  if (toolName && (frame.result as { isError?: unknown } | undefined)?.isError === true) {
    throw new McpToolError(toolName, toolResultText(frame.result));
  }
  return frame.result;
}

/**
 * Execute the MCP Streamable HTTP discovery contract:
 * initialize → notifications/initialized → tools/list.
 *
 * The returned session ID is automatically copied to every request after
 * initialize. The function intentionally does not restart services or mutate
 * agent configuration; it is a read-only readiness probe.
 */
export async function performStreamableHttpHandshake(
  options: StreamableHttpHandshakeOptions = {},
): Promise<StreamableHttpHandshakeResult> {
  const url = options.url ?? MEMORY_MCP_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const protocolVersion = options.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
  const clientName = options.clientName ?? DEFAULT_CLIENT_NAME;
  const clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION;
  let sessionId: string | undefined;
  let requestId = 0;

  const request = async (
    method: StreamableHttpHandshakeStage,
    params?: Record<string, unknown>,
    id?: number,
  ): Promise<McpJsonRpcResponse | undefined> => {
    const payload = buildRpcPayload(method, params, id);
    const headers = buildRpcHeaders(
      {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...(options.headers ?? {}),
      },
      sessionId,
    );

    try {
      const { response, body } = await sendMcpRequest({
        fetchImpl,
        url,
        headers,
        payload,
        timeoutMs,
        timeoutMessage: `MCP ${method} timed out after ${timeoutMs}ms`,
      });
      const responseSession = responseSessionId(response);
      if (responseSession) sessionId = responseSession;
      return parseStreamableResponse(method, response, body);
    } catch (error) {
      if (error instanceof StreamableHttpError) throw error;
      if (error instanceof McpRequestTimeoutError) {
        throw new StreamableHttpError(
          `MCP ${method} timed out after ${timeoutMs}ms`,
          stageForMethod(method),
          "timeout",
        );
      }
      const code = networkErrorCode(error);
      throw new StreamableHttpError(
        `MCP ${method} request failed: ${errorMessage(error)}${code ? ` (${code})` : ""}`,
        stageForMethod(method),
        "http",
        undefined,
        { networkCode: code },
      );
    }
  };

  const initialize = await request(
    "initialize",
    {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    },
    ++requestId,
  );
  if (!initialize?.result || !isRecord(initialize.result)) {
    throw new StreamableHttpError("MCP initialize returned no result", "initialize", "invalid_response");
  }

  await request("notifications/initialized");
  const toolsResponse = await request("tools/list", undefined, ++requestId);
  const toolsResult = toolsResponse?.result;
  const tools = isRecord(toolsResult) ? toolsResult.tools : undefined;
  if (!Array.isArray(tools)) {
    throw new StreamableHttpError("MCP tools/list returned no tools array", "tools/list", "invalid_response");
  }
  if (tools.length === 0) {
    throw new StreamableHttpError("MCP tools/list returned an empty tool set", "tools/list", "empty");
  }

  return { initialize, tools, sessionId };
}

export interface MemoryTransportProbe {
  ok: boolean;
  detail: string;
  elapsedMs: number;
  stage?: StreamableHttpHandshakeStage;
  kind?: StreamableHttpErrorKind;
  httpStatus?: number;
}

export interface MemoryOriginTransportReport {
  invalidOrigin: MemoryTransportProbe;
  policy: "enforced" | "permissive" | "unknown";
}

export interface PrimaryMemoryAgentTransport {
  agent: PrimaryMemoryAgent;
  detected: boolean;
  delivery: "mcpm" | "native";
  managedRegistration: boolean;
  endpoint: string | null;
  currentEndpointSupported: boolean;
  migrationEvidence: string;
}

export interface MemoryTransportReport {
  schema: "agentbrew.memory.transport-report/v1";
  requestedProtocolVersion: string;
  endpoint: {
    url: string;
    host: string | null;
    port: number | null;
    loopbackOnly: boolean;
    expectedHost: string;
    expectedPort: number;
  };
  availability: MemoryTransportProbe;
  session: {
    serverProtocolVersion: string | null;
    sessionIdObserved: boolean;
    detail: string;
  };
  origin: MemoryOriginTransportReport;
  unauthenticatedAccess: {
    accepted: boolean;
    detail: string;
  };
  timeoutAndCancellation: {
    discoveryTimeoutMs: number;
    operationTimeoutMs: number;
    cancellation: "AbortSignal";
  };
  primaryAgents: PrimaryMemoryAgentTransport[];
  hardeningGate: {
    ready: false;
    blockers: string[];
  };
}

export interface BuildMemoryTransportReportOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  state?: Pick<AgentBrewState, "agents" | "mcpServers">;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function describeProbeError(error: unknown, elapsedMs: number): MemoryTransportProbe {
  if (error instanceof StreamableHttpError) {
    return {
      ok: false,
      detail: error.message,
      elapsedMs,
      stage: error.stage,
      kind: error.kind,
      ...(error.status === undefined ? {} : { httpStatus: error.status }),
    };
  }
  return { ok: false, detail: errorMessage(error), elapsedMs, kind: "http" };
}

async function handshakeProbe(
  options: StreamableHttpHandshakeOptions,
): Promise<{ probe: MemoryTransportProbe; handshake?: StreamableHttpHandshakeResult }> {
  const startedAt = Date.now();
  try {
    const handshake = await performStreamableHttpHandshake(options);
    return {
      probe: {
        ok: true,
        detail: `discovered ${handshake.tools.length} tools`,
        elapsedMs: Date.now() - startedAt,
      },
      handshake,
    };
  } catch (error) {
    return { probe: describeProbeError(error, Date.now() - startedAt) };
  }
}

function serverProtocolVersion(handshake: StreamableHttpHandshakeResult | undefined): string | null {
  const result = handshake?.initialize.result;
  if (!isRecord(result) || typeof result.protocolVersion !== "string") return null;
  return result.protocolVersion;
}

function managedRegistration(state: BuildMemoryTransportReportOptions["state"], endpoint: string): boolean {
  const memory = state?.mcpServers?.find((server) => server.name === MEMORY_MANAGED_SERVER_NAME);
  return (
    memory !== undefined &&
    memory.source === MEMORY_MANAGED_SOURCE &&
    memory.command === "" &&
    Array.isArray(memory.args) &&
    memory.args.length === 0 &&
    memory.url === endpoint &&
    memory.headers === undefined
  );
}

export function buildPrimaryMemoryAgentTransport(
  state: BuildMemoryTransportReportOptions["state"],
  endpoint = MEMORY_MCP_URL,
): PrimaryMemoryAgentTransport[] {
  const registered = managedRegistration(state, endpoint);
  return PRIMARY_MEMORY_AGENTS.map((agent) => {
    const detected = state?.agents.find((candidate) => candidate.name === agent)?.detected ?? false;
    const delivery = MCP_INTERSECTION_AGENTS.has(agent) ? "mcpm" : "native";
    return {
      agent,
      detected,
      delivery,
      managedRegistration: registered,
      endpoint: registered ? endpoint : null,
      currentEndpointSupported: registered,
      migrationEvidence:
        "Current loopback endpoint is state-managed; client-specific sessionless/auth support is not yet proven.",
    };
  });
}

/**
 * Produce read-only evidence for a future transport/authentication migration.
 * It intentionally preserves the installed 2025-06-18 session handshake and
 * never sends memory tool calls, credentials, or configuration writes.
 */
export async function buildMemoryTransportReport(
  options: BuildMemoryTransportReportOptions = {},
): Promise<MemoryTransportReport> {
  const url = options.url ?? MEMORY_MCP_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  let parsedUrl: URL | undefined;
  try {
    parsedUrl = new URL(url);
  } catch {
    // The availability probe below gives the operator the concrete failure.
  }
  const endpoint = {
    url,
    host: parsedUrl?.hostname ?? null,
    port: parsedUrl?.port ? Number(parsedUrl.port) : null,
    loopbackOnly: parsedUrl ? isLoopbackHost(parsedUrl.hostname) : false,
    expectedHost: MEMORY_MCP_HOST,
    expectedPort: MEMORY_MCP_PORT,
  };
  const baseOptions: StreamableHttpHandshakeOptions = {
    url,
    fetchImpl,
    timeoutMs,
    protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
    clientName: "agentbrew-transport-report",
    clientVersion: "1",
  };
  const baseline = await handshakeProbe(baseOptions);
  const invalidOrigin = await handshakeProbe({
    ...baseOptions,
    headers: { Origin: "https://agentbrew.invalid" },
  });
  const originPolicy = invalidOrigin.probe.ok
    ? "permissive"
    : invalidOrigin.probe.httpStatus === 403
      ? "enforced"
      : "unknown";
  const reportedProtocol = serverProtocolVersion(baseline.handshake);
  const sessionIdObserved = Boolean(baseline.handshake?.sessionId);
  const blockers = [
    !endpoint.loopbackOnly ? "Endpoint is not loopback-only." : "",
    !baseline.probe.ok ? "The current session-based discovery handshake is unavailable." : "",
    originPolicy !== "enforced" ? "Origin validation has not been proven for an invalid web origin." : "",
    "Every primary client still needs a client-specific sessionless/auth compatibility probe.",
  ].filter(Boolean);

  return {
    schema: "agentbrew.memory.transport-report/v1",
    requestedProtocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
    endpoint,
    availability: baseline.probe,
    session: {
      serverProtocolVersion: reportedProtocol,
      sessionIdObserved,
      detail: sessionIdObserved
        ? "The server issued an MCP-Session-Id for the legacy session-based handshake."
        : "No MCP-Session-Id was observed; AgentBrew still preserves the legacy header when issued.",
    },
    origin: { invalidOrigin: invalidOrigin.probe, policy: originPolicy },
    unauthenticatedAccess: {
      accepted: baseline.probe.ok,
      detail: baseline.probe.ok
        ? "The managed endpoint accepted discovery without an Authorization header."
        : "Unauthenticated access could not be established because discovery failed.",
    },
    timeoutAndCancellation: {
      discoveryTimeoutMs: timeoutMs,
      operationTimeoutMs: DEFAULT_MEMORY_OPERATION_TIMEOUT_MS,
      cancellation: "AbortSignal",
    },
    primaryAgents: buildPrimaryMemoryAgentTransport(options.state, url),
    hardeningGate: { ready: false, blockers },
  };
}

function rowFromMemoryEntry(entry: unknown): MemoryMcpMemoryRow | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const row = entry as Record<string, unknown>;
  const id = String(row.id ?? row.memory_id ?? row.content_hash ?? "");
  const content = String(row.content ?? row.text ?? "");
  const tags = Array.isArray(row.tags) ? row.tags.map(String) : [];
  if (!id) return undefined;
  const parsed: MemoryMcpMemoryRow = { id, content, tags };
  if (row.metadata && typeof row.metadata === "object") {
    parsed.metadata = row.metadata as Record<string, unknown>;
  }
  return parsed;
}

function memoryListPayload(result: unknown): unknown {
  const tool = result as { content?: Array<{ text?: string }>; structuredContent?: unknown };
  if (tool?.structuredContent) return tool.structuredContent;
  if (Array.isArray(tool?.content)) {
    for (const block of tool.content) {
      if (!block?.text) continue;
      try {
        return JSON.parse(block.text);
      } catch {
        // A later block may contain the JSON page.
      }
    }
  }
  return result;
}

function parseMemoryPage(result: unknown): MemoryMcpMemoryRow[] {
  const payload = memoryListPayload(result) as Record<string, unknown>;
  const raw = Array.isArray(payload)
    ? payload
    : (payload?.memories ?? payload?.results ?? payload?.items ?? payload?.content);
  // A malformed page must never count as an empty or short page during uninstall.
  if (!Array.isArray(raw)) throw new Error("memory_list returned an invalid page");
  return raw.map((entry) => {
    const row = rowFromMemoryEntry(entry);
    if (!row) throw new Error("memory_list returned a row without an ID");
    return row;
  });
}

function memoryIdFromContentBlock(block: unknown): string | undefined {
  if (!block || typeof block !== "object") return undefined;
  const text = (block as { text?: string }).text;
  if (typeof text !== "string") return undefined;
  const stored = text.match(/Memory stored successfully \(hash: ([a-f0-9]+)\)/i);
  if (stored?.[1]) return stored[1];
  const genericHash = text.match(/\bhash(?:\s+is|:)?\s*([a-f0-9]{16,})\b/i);
  if (genericHash?.[1]) return genericHash[1];
  try {
    const parsed = JSON.parse(text) as { id?: string };
    return parsed.id;
  } catch {
    return undefined;
  }
}

function parseMemorySearchResults(text: string): MemoryMcpMemoryRow[] {
  const rows: MemoryMcpMemoryRow[] = [];
  const blocks = text.includes("=== Memory ")
    ? text.split(/=== Memory \d+ ===/).slice(1)
    : text.split(/\n\d+\. /).slice(1);
  for (const block of blocks) {
    const hashMatch = block.match(/Hash: ([a-f0-9]+)/i);
    if (!hashMatch) continue;
    const tagLine = block.match(/\nTags:\s*(.+)$/m) ?? block.match(/\n\s*\[(.+?)\]\s*$/m);
    const tags = tagLine?.[1]
      ? tagLine[1]
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean)
      : [];
    const contentMatch = block.match(/Content:\s*([\s\S]*?)\nHash:/);
    const content = contentMatch?.[1]?.trim() ?? block.split(/\n\s*Hash:/)[0]?.trim() ?? "";
    rows.push({ id: hashMatch[1], content, tags });
  }
  return rows;
}

function toolResultText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map((block) => block.text ?? "").join("\n");
}

function chunkCountFromValue(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["chunks_stored", "chunksStored", "stored_chunks"]) {
    const candidate = record[key];
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) return candidate;
  }
  return undefined;
}

export function parseMemoryIngestResult(result: unknown): MemoryIngestResult {
  const root = result as { structuredContent?: unknown } | undefined;
  const structured = chunkCountFromValue(root?.structuredContent) ?? chunkCountFromValue(result);
  if (structured !== undefined) return { chunksStored: structured };

  const text = toolResultText(result);
  const match =
    text.match(/\bchunks?\s+stored\s*:\s*(\d+)\b/i) ??
    text.match(/\bstored\s+(\d+)\s+chunks?\b/i) ??
    text.match(/\b(\d+)\s+new\s+chunks?\b/i);
  return { chunksStored: match ? Number.parseInt(match[1], 10) : 0 };
}

function extractMemoryId(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const obj = result as Record<string, unknown>;
  if (typeof obj.id === "string") return obj.id;
  if (typeof obj.memory_id === "string") return obj.memory_id;
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      const id = memoryIdFromContentBlock(block);
      if (id) return id;
    }
  }
  return undefined;
}

/**
 * Upstream 12.9.0 profile headers: the default Claude formatter, then the
 * Kiro formatter (MCP_BOOTSTRAP_FORMATTER=kiro).
 */
const BOOTSTRAP_PROFILE_HEADER = /^\s*(?:=== BEHAVIORAL PROFILE\b|# Bootstrap Profile\b)/;
/**
 * Upstream 12.9.0 wraps two failures in the profile header: bootstrap turned
 * off, and "No data available yet." when profile generation raised.
 */
const BOOTSTRAP_PROFILE_FAILURE = /bootstrap disabled|^\s*No data available yet\.\s*$/im;

/**
 * True only for a text that parses as a bootstrap profile. An unknown-tool
 * answer (`{"error": "Unknown tool: …"}`), an error text, or any other text
 * fails, so doctor never reports a profile that memory cannot serve.
 */
function isBootstrapProfileText(text: string): boolean {
  return BOOTSTRAP_PROFILE_HEADER.test(text) && !BOOTSTRAP_PROFILE_FAILURE.test(text);
}

/** Names the failure behind a profile text that is not a served profile. */
export function classifyBootstrapProfileText(text: string): MemoryBootstrapProbe {
  if (isBootstrapProfileText(text)) return { ok: true };
  if (BOOTSTRAP_PROFILE_HEADER.test(text)) {
    return { ok: false, reason: /bootstrap disabled/i.test(text) ? "disabled" : "profile-failed" };
  }
  return { ok: false, reason: "unavailable" };
}

const DUPLICATE_STORE = /duplicate content detected/i;
const SIMILAR_STORE = /similar to ([a-f0-9]+)/i;
const PLAIN_TEXT_ERROR = /^\s*Error\b/i;
const PLAIN_TEXT_UPDATE_FAILURE = /^\s*(?:Error|Failed)\b/i;
/** A refused call answers `{"error": …}` as text. */
const PLAIN_TEXT_DELETE_FAILURE = /^\s*(?:Error\b|Failed\b|\{\s*"error")/i;
/** Upstream 12.9.0 says "Memory with hash <hash> not found". */
const MISSING_ROW = /^\s*Error:\s*Memory (?:with hash \S+ )?not found\b/i;

/**
 * Upstream 12.9.0 still answers some write failures as plain text without
 * isError: memory_update ("Failed versioned update: …", "Error: …"), and
 * memory_delete and memory_ingest ("Error: …"). Treat that text as a failure.
 */
function throwOnPlainTextFailure(tool: string, result: unknown, pattern: RegExp): void {
  const text = toolResultText(result);
  if (pattern.test(text)) throw new McpToolError(tool, text);
}

/**
 * Upstream 12.9.0 reports a duplicate store as isError. It is the one soft
 * outcome: memoryStore recovers the ID of an exact match, and reports a
 * semantic duplicate as not stored.
 */
async function allowDuplicateStore(call: Promise<unknown>): Promise<unknown> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof McpToolError) || !DUPLICATE_STORE.test(error.toolText)) throw error;
    return { content: [{ type: "text", text: error.toolText }] };
  }
}

type RenamedMemoryTool = keyof typeof MEMORY_LEGACY_TOOL_NAMES;

function isUnknownTool(text: string, name: string): boolean {
  const expected = `Unknown tool: ${name}`;
  if (text.trim() === expected) return true;
  try {
    const response: unknown = JSON.parse(text);
    return isRecord(response) && response.error === expected;
  } catch {
    return false;
  }
}

const legacyMemoryToolNames = new Set<string>(Object.values(MEMORY_LEGACY_TOOL_NAMES));

export function createFetchMemoryMcpClient(options: FetchMemoryMcpClientOptions = {}): MemoryMcpClient &
  Required<Pick<MemoryMcpClient, "bootstrapProfileProbe">> & {
    callRenamedTool(name: RenamedMemoryTool, args: Record<string, unknown>): Promise<unknown>;
  } {
  const url = options.url ?? MEMORY_MCP_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MEMORY_OPERATION_TIMEOUT_MS;
  let requestId = 0;
  let sessionId: string | undefined;

  async function post(method: string, params?: Record<string, unknown>, requestIdOverride?: number): Promise<unknown> {
    const id = requestIdOverride ?? (method === "notifications/initialized" ? undefined : ++requestId);
    const headers = buildRpcHeaders(
      {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      sessionId,
    );
    try {
      const { response, body } = await sendMcpRequest({
        fetchImpl,
        url,
        headers,
        payload: buildRpcPayload(method, params, id),
        timeoutMs,
        timeoutMessage: `MCP request timed out after ${timeoutMs}ms`,
      });
      const responseSession = responseSessionId(response);
      if (responseSession) sessionId = responseSession;
      const toolName = method === "tools/call" && typeof params?.name === "string" ? params.name : undefined;
      const renamed = toolName && (Object.hasOwn(MEMORY_LEGACY_TOOL_NAMES, toolName) || legacyMemoryToolNames.has(toolName));
      return parseMcpResult(response, body, toolName, renamed ? id : undefined);
    } catch (error) {
      if (error instanceof McpRequestTimeoutError) throw new Error(`MCP request timed out after ${timeoutMs}ms`);
      throw error;
    }
  }

  async function callRenamedTool(name: RenamedMemoryTool, args: Record<string, unknown>): Promise<unknown> {
    try {
      const result = await post("tools/call", { name, arguments: args });
      if (!isUnknownTool(toolResultText(result), name)) return result;
    } catch (error) {
      if (!(error instanceof McpToolError || error instanceof McpRpcResponseError)) throw error;
      const detail = error instanceof McpToolError ? error.toolText : error.message;
      if (!isUnknownTool(detail, name)) throw error;
    }
    // An explicit unknown-tool reply means the server never dispatched the call.
    // A timeout or any other ambiguous failure must not retry a write.
    const legacy = MEMORY_LEGACY_TOOL_NAMES[name];
    const result = await post("tools/call", { name: legacy, arguments: args });
    const text = toolResultText(result);
    if (isUnknownTool(text, legacy)) throw new McpToolError(legacy, text);
    return result;
  }

  return {
    callRenamedTool,
    async initialize() {
      try {
        await post("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "agentbrew-memory", version: "1" },
        });
        await post("notifications/initialized");
        return true;
      } catch {
        return false;
      }
    },
    async bootstrapProfileProbe() {
      try {
        const result = await callRenamedTool("memory_bootstrap_profile", {
          agent_ids: ["agentbrew"],
          project_id: "agentbrew-memory-doctor",
          task_summary: "Verify behavioral bootstrap availability",
          max_tokens: 256,
        });
        return classifyBootstrapProfileText(toolResultText(result));
      } catch {
        return { ok: false, reason: "unavailable" };
      }
    },
    async bootstrapProfileEnabled() {
      return (await this.bootstrapProfileProbe()).ok;
    },
    async tagMatch(tags, matchAll = true) {
      const pageSize = 100;
      const rows = new Map<string, MemoryMcpMemoryRow>();
      for (let page = 1; ; page++) {
        const result = await post("tools/call", {
          name: "memory_list",
          arguments: { tags, tag_match: matchAll ? "all" : "any", page, page_size: pageSize },
        });
        throwOnPlainTextFailure("memory_list", result, /^\s*Error listing memories:/i);
        const batch = parseMemoryPage(result);
        for (const row of batch) {
          if (rows.has(row.id)) throw new Error("memory_list repeated a row across pages");
          rows.set(row.id, row);
        }
        if (batch.length < pageSize) return [...rows.values()];
      }
    },
    async memorySearch(query, mode = "exact") {
      const result = await post("tools/call", {
        name: "memory_search",
        arguments: { query, mode, limit: 5 },
      });
      return parseMemorySearchResults(toolResultText(result));
    },
    async memoryIngest(options) {
      const result = await post("tools/call", {
        name: "memory_ingest",
        arguments: {
          directory_path: options.directoryPath,
          file_extensions: options.fileExtensions,
          max_files: options.maxFiles,
          recursive: options.recursive,
          memory_type: options.memoryType,
          chunk_size: options.chunkSize,
          tags: options.tags,
        },
      });
      throwOnPlainTextFailure("memory_ingest", result, PLAIN_TEXT_ERROR);
      return parseMemoryIngestResult(result);
    },
    async memoryStore(content, tags, conversationId) {
      const argumentsPayload: Record<string, unknown> = {
        content,
        metadata: { tags, type: "reference" },
      };
      if (conversationId) argumentsPayload.conversation_id = conversationId;
      const result = await allowDuplicateStore(
        post("tools/call", { name: "memory_store", arguments: argumentsPayload }),
      );
      const text = toolResultText(result);
      const similar = DUPLICATE_STORE.test(text) ? text.match(SIMILAR_STORE) : null;
      if (similar?.[1]) throw new MemoryStoreSimilarError(similar[1]);
      const memoryId = extractMemoryId(result);
      if (memoryId) return memoryId;
      if (DUPLICATE_STORE.test(text)) {
        const rows = await this.memorySearch(content.slice(0, 180), "exact");
        // Adopt only a row with the same content. A row without a pack tag may
        // be the user's own memory, so keep its earlier version.
        const exact = rows.find((row) => row.content.trim() === content.trim());
        if (exact?.id) {
          const packRow = exact.tags.some((tag) => tag.startsWith("pack:id:"));
          return (await this.memoryUpdate(exact.id, content, tags, { versioned: !packRow })) ?? exact.id;
        }
      }
      return undefined;
    },
    async memoryUpdate(id, content, tags, options = {}) {
      const result = await post("tools/call", {
        name: "memory_update",
        arguments: {
          content_hash: id,
          updates: { content, tags },
          versioned: options.versioned ?? true,
        },
      });
      throwOnPlainTextFailure("memory_update", result, PLAIN_TEXT_UPDATE_FAILURE);
      return extractMemoryId(result) ?? id;
    },
    async memoryDelete(id) {
      const result = await post("tools/call", {
        name: "memory_delete",
        arguments: { content_hash: id },
      });
      // A row that is already gone is not a failed delete: report it as not deleted.
      if (MISSING_ROW.test(toolResultText(result))) return false;
      throwOnPlainTextFailure("memory_delete", result, PLAIN_TEXT_DELETE_FAILURE);
      return true;
    },
  };
}

export async function mcpInitializeHealthy(options: FetchMemoryMcpClientOptions = {}): Promise<boolean> {
  const client = createFetchMemoryMcpClient(options);
  return client.initialize();
}

export async function mcpToolsListHealthy(options: FetchMemoryMcpClientOptions = {}): Promise<boolean> {
  try {
    await performStreamableHttpHandshake({
      url: options.url,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      protocolVersion: "2025-06-18",
      clientName: "agentbrew-memory",
      clientVersion: "1",
    });
    return true;
  } catch {
    return false;
  }
}

export type MemoryConnection = "ok" | "refused" | "failed";

/** One handshake that tells a refused connection from a slow or broken answer. */
export async function probeMemoryConnection(options: FetchMemoryMcpClientOptions = {}): Promise<MemoryConnection> {
  try {
    await performStreamableHttpHandshake({
      url: options.url,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      protocolVersion: "2025-06-18",
      clientName: "agentbrew-memory",
      clientVersion: "1",
    });
    return "ok";
  } catch (error) {
    const refused = error instanceof StreamableHttpError && error.networkCode === "ECONNREFUSED";
    return refused ? "refused" : "failed";
  }
}

export interface MemoryToolsListProbe {
  ok: boolean;
  /** Tries made, the passing one included. */
  attempts: number;
  /** Why the last try failed. */
  failure?: "timeout" | "empty" | "unavailable";
  detail: string;
}

export interface MemoryToolsListProbeOptions extends FetchMemoryMcpClientOptions {
  /** Total tries. A busy but healthy daemon can miss one 5 s window. */
  attempts?: number;
  /** Wait before the second try; it doubles before each later try. */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TOOLS_LIST_ATTEMPTS = 3;
const DEFAULT_TOOLS_LIST_BACKOFF_MS = 1_000;

/**
 * Readiness probe that tolerates load: up to 3 handshakes of 5 s each, with
 * 1 s and 2 s waits between them (18 s at most). Callers kickstart the daemon
 * only after this fails, so one slow tools/list never kills a healthy daemon.
 */
export async function probeMemoryToolsList(options: MemoryToolsListProbeOptions = {}): Promise<MemoryToolsListProbe> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_TOOLS_LIST_ATTEMPTS);
  const backoffMs = options.backoffMs ?? DEFAULT_TOOLS_LIST_BACKOFF_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let last: MemoryTransportProbe = { ok: false, detail: "not probed", elapsedMs: 0 };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(backoffMs * 2 ** (attempt - 2));
    const { probe } = await handshakeProbe({
      url: options.url,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      protocolVersion: "2025-06-18",
      clientName: "agentbrew-memory",
      clientVersion: "1",
    });
    if (probe.ok) return { ok: true, attempts: attempt, detail: probe.detail };
    last = probe;
  }
  const failure = last.kind === "timeout" ? "timeout" : last.kind === "empty" ? "empty" : "unavailable";
  return { ok: false, attempts, failure, detail: last.detail };
}

export async function mcpBootstrapProfileHealthy(options: FetchMemoryMcpClientOptions = {}): Promise<boolean> {
  return (await probeMemoryBootstrapProfile(options)).ok;
}

/** Asks the bootstrap tool for a profile and reports why it did not come. */
export async function probeMemoryBootstrapProfile(
  options: FetchMemoryMcpClientOptions = {},
): Promise<MemoryBootstrapProbe> {
  const client = createFetchMemoryMcpClient(options);
  if (!(await client.initialize())) return { ok: false, reason: "unavailable" };
  return client.bootstrapProfileProbe();
}

export async function waitForMemoryMcpHealthy(
  options: { timeoutMs?: number; pollIntervalMs?: number; probeTimeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const probeTimeoutMs = options.probeTimeoutMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  do {
    if (await mcpToolsListHealthy({ timeoutMs: probeTimeoutMs })) return true;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  } while (Date.now() < deadline);
  return false;
}

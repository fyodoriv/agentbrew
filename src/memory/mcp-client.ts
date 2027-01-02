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
import { assertPackTagLimit, normalizePackSourceTag } from "./pack-contract.js";

export interface MemoryMcpMemoryRow {
  id: string;
  content: string;
  tags: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Why the bootstrap tool is not serving a profile.
 * `profile-failed`: the server raised while it built the profile. Upstream
 * hides the error behind a "No data available yet." profile and logs it.
 */
export type MemoryBootstrapProbe = { ok: true } | { ok: false; reason: "disabled" | "profile-failed" | "unavailable" };

type MemorySearchMode = "semantic" | "exact" | "hybrid" | "ranked";

export interface MemoryMcpClient {
  initialize(): Promise<boolean>;
  bootstrapProfileEnabled(): Promise<boolean>;
  /** Like `bootstrapProfileEnabled`, but says why the profile is not served. */
  bootstrapProfileProbe?(): Promise<MemoryBootstrapProbe>;
  tagMatch(tags: string[], matchAll?: boolean): Promise<MemoryMcpMemoryRow[]>;
  memorySearch(query: string, mode?: MemorySearchMode): Promise<MemoryMcpMemoryRow[]>;
  readonly endpoint?: string;
  requireMemoryStore(): Promise<void>;
  memoryStore(
    content: string,
    tags: string[],
    conversationId?: string,
    project?: { source: string; position: number; onExact: () => void },
  ): Promise<string | undefined>;
  memoryUpdate(
    id: string,
    content: string,
    tags: string[],
    options?: { versioned?: boolean },
  ): Promise<string | undefined>;
  memoryDelete(id: string): Promise<boolean>;
  previewTagDeletion?(tags: string[]): Promise<{ count: number; ids: string[] }>;
  findPackHistoryIds?(packTag: string, count: number): Promise<string[]>;
  readOwnershipTags?(id: string): Promise<string[]>;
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
const PACK_DUPLICATE_PAGE_SIZE = 100;
const PACK_DUPLICATE_MAX_PAGES = 3;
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
      redirect: "error",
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
  if (frame.error) {
    const message = frame.error.message ?? "MCP error";
    if (toolName) throw new McpToolError(toolName, message);
    throw new McpRpcResponseError(message);
  }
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

export function isLoopbackHost(host: string): boolean {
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

function memoryPageEntries(payload: unknown): unknown[] | undefined {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return undefined;
  const entries = payload.memories ?? payload.results ?? payload.items ?? payload.content;
  return Array.isArray(entries) ? entries : undefined;
}

function parseMemoryPage(result: unknown): MemoryMcpMemoryRow[] {
  const entries = memoryPageEntries(memoryListPayload(result));
  // A malformed page must never count as an empty or short page during uninstall.
  if (!entries) throw new Error("memory_list returned an invalid page");
  return entries.map((entry) => {
    const row = rowFromMemoryEntry(entry);
    if (!row) throw new Error("memory_list returned a row without an ID");
    return row;
  });
}

function typedPackIdentity(entry: unknown): MemoryMcpMemoryRow | undefined {
  if (!isRecord(entry)) return undefined;
  const { content_hash: id, content, tags } = entry;
  if (
    typeof id !== "string" ||
    id.trim().length === 0 ||
    typeof content !== "string" ||
    !Array.isArray(tags) ||
    !tags.every((tag) => typeof tag === "string")
  ) {
    return undefined;
  }
  return { id, content, tags };
}

function parsePackIdentityPage(result: unknown, pageSize: number, seen: Set<string>) {
  const payload = memoryListPayload(result);
  const entries = memoryPageEntries(payload);
  if (!entries || entries.length > pageSize) return undefined;
  const rows: MemoryMcpMemoryRow[] = [];
  for (const entry of entries) {
    const row = typedPackIdentity(entry);
    if (!row || seen.has(row.id)) return undefined;
    seen.add(row.id);
    rows.push(row);
  }
  const hasMore =
    isRecord(payload) && typeof payload.has_more === "boolean" ? payload.has_more : rows.length >= pageSize;
  return { rows, hasMore };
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

function searchRow(id: string, content: string, tagList?: string): MemoryMcpMemoryRow {
  const tags =
    tagList
      ?.split(",")
      .map((tag) => tag.trim())
      .filter(Boolean) ?? [];
  return { id, content, tags };
}

const BOUNDED_OPTIONAL_SECTION =
  /^\r?\n\r?\n(?:Debug Info:\r?\n {2}Pre-filter count: (?:\d+|N\/A)\r?\n {2}Post-filter count: (?:\d+|N\/A)|--- Beliefs \(derived knowledge\) ---|\[!\] Optional section omitted to fit response limit\.)(?=\r?\n|$)/;

type RecallExactRead = (id: string) => Promise<MemoryMcpMemoryRow | null | undefined>;

function sameRecallTags(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

function parseExactHashRow(text: string, id: string): MemoryMcpMemoryRow | null | undefined {
  if (text === `No memories found for content hash: '${id}'`) return null;
  const header = `Found 1 memories (mode: hash) for content hash: '${id}'\n\n1. `;
  if (!text.startsWith(header)) return undefined;
  // The pinned service quotes client-written Origin lines in both the body and tags.
  const [content, details, extra] = text.slice(header.length).split(/\n {3}Origin: [^\r\n]+\n/);
  const footer = /^ {3}Hash: ([a-f0-9]+)\n {3}Created: [0-9T:.+Z-]+(?: \[([\s\S]+)\])?(?![\s\S])/.exec(details ?? "");
  if (extra !== undefined || footer?.[1] !== id) return undefined;
  return { id, content, tags: footer[2]?.split(", ") ?? [] };
}

function legacyBoundedFooters(body: string, hasOrigin: boolean, allowOptional: boolean) {
  const footer = hasOrigin
    ? /(?=(\nHash: ([a-f0-9]+)\r?(?:\nRelevance Score: [^\r\n]*\r?)?(?:\n(?:Tags: ((?:(?!\n---(?:\r?\n|$))[\s\S])*)|[ \t]*\[([^\r\n]*)\])\r?)?\n---\r?(?=\n|$)))/gi
    : /(\nHash: ([a-f0-9]+)\r?(?:\nRelevance Score: [^\r\n]*\r?)?(?:\n(?:Tags: ([^\r\n]*)|[ \t]*\[([^\r\n]*)\])\r?)?(?:\n---\r?)?(?=\n|$))/gi;
  const endings = [...body.matchAll(footer)].map(({ 1: field, 2: id, 3: tags, 4: bracketedTags, index }) => ({
    id,
    tags: tags ?? bracketedTags,
    start: index,
    end: index + field.length,
  }));
  const after = (match: (typeof endings)[number]) => body.slice(match.end);
  // A diagnostics-shaped passage inside the body can precede the real
  // terminal footer. Use optional sections only after checking for that footer.
  const terminal = endings.filter((match) => /^(?:\r?\n)*$/.test(after(match)));
  if (terminal.length || !allowOptional) return terminal;
  const withOptional = endings.filter((match) => BOUNDED_OPTIONAL_SECTION.test(after(match)));
  // The current formatter appends diagnostics after the final record separator.
  // Earlier copies of the same section can be part of the recalled text.
  if (hasOrigin) {
    const lastEnd = withOptional.reduce((end, match) => Math.max(end, match.end), 0);
    return withOptional.filter((match) => match.end === lastEnd);
  }
  return withOptional;
}

function resolveLegacyBoundedRows(blocks: MemoryMcpMemoryRow[][], hasOrigin: boolean) {
  if (blocks.every((block) => block.length === 1)) return blocks.map(([row]) => row);
  if (!hasOrigin) return [];

  // Only compare hash widths across independently framed rows. A legacy
  // footer cannot distinguish two candidates that share the same width.
  const widths = [...new Set(blocks[0].map(({ id }) => id.length))].filter((width) =>
    blocks.every((block) => block.some(({ id }) => id.length === width)),
  );
  if (widths.length !== 1) return [];
  const proven = blocks.map((block) => block.filter(({ id }) => id.length === widths[0]));
  return proven.every((block) => block.length === 1) ? proven.map(([row]) => row) : [];
}

function pinnedBoundedCandidates(body: string, allowOptional: boolean, limit: number) {
  const hashes = [...body.matchAll(/\nHash: ([a-f0-9]{64})(?=\n)/g)];
  if (hashes.length === 0) return undefined;
  // First anchor the end of the record. Divider lines are also valid tag text.
  const ends = [...body.matchAll(/\n---(?=\n|$)/g)].filter(({ index }) => {
    const tail = body.slice(index + 4);
    return /^\n*$/.test(tail) || (allowOptional && BOUNDED_OPTIONAL_SECTION.test(tail));
  });
  const candidates: MemoryMcpMemoryRow[] = [];
  for (const hash of hashes) {
    const detailsStart = hash.index + hash[0].length;
    for (const end of ends) {
      const details = body.slice(detailsStart, end.index).replace(/^\nRelevance Score: [^\n]*/, "");
      if (end.index < detailsStart || (details && !details.startsWith("\nTags: "))) continue;
      candidates.push({
        id: hash[1],
        content: body.slice(0, hash.index),
        tags: details ? details.slice("\nTags: ".length).split(", ") : [],
      });
      if (candidates.length > limit) return [];
    }
  }
  return candidates;
}

async function resolveBoundedCandidates(candidates: MemoryMcpMemoryRow[], readExact: RecallExactRead) {
  if (candidates.length <= 1) return candidates[0];
  const evidence = await Promise.all(candidates.map(({ id }) => readExact(id)));
  if (evidence.includes(undefined)) return undefined;
  const matches = candidates.filter((candidate, index) => {
    const exact = evidence[index];
    return exact && exact.content === candidate.content && sameRecallTags(exact.tags, candidate.tags);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function parseBoundedSearchBlock(block: string, hasOrigin: boolean, last: boolean, limit: number) {
  const prefix = /^(?:Timestamp: [^\r\n]*\r?\n)?Content: /.exec(block);
  if (!prefix) return undefined;
  const body = block.slice(prefix[0].length);
  const full = hasOrigin ? pinnedBoundedCandidates(body, last, limit) : undefined;
  if (full) return { fullIds: true, rows: full };
  const rows = legacyBoundedFooters(body, hasOrigin, last).map(({ id, start, tags }) =>
    searchRow(id, body.slice(0, start), tags),
  );
  return { fullIds: false, rows };
}

async function parseBoundedSearchRecords(
  records: string,
  expectedCount: number | undefined,
  limit: number,
  readExact: RecallExactRead,
): Promise<MemoryMcpMemoryRow[]> {
  // The pinned formatter quotes origin-like body lines. Its unquoted Origin
  // field identifies a real header, even when a note contains a heading.
  const hasOrigin = /^=== Memory 1 ===\r?\nOrigin: /.test(records);
  const heading = hasOrigin
    ? /^=== Memory (\d+) ===\r?\nOrigin: [^\r\n]*\r?\n/gm
    : /^=== Memory (\d+) ===\r?\n(?=(?:Timestamp: [^\r\n]*\r?\n)?Content: )/gm;
  const headers = [...records.matchAll(heading)];
  const count = expectedCount ?? headers.length;
  if (headers[0]?.index !== 0 || headers.length !== count || count > limit) return [];
  const blocks = [];
  for (const [index, header] of headers.entries()) {
    if (Number(header[1]) !== index + 1) return [];
    const next = headers[index + 1];
    const block = records.slice(header.index + header[0].length, next ? next.index - 1 : records.length);
    const parsed = parseBoundedSearchBlock(block, hasOrigin, !next, limit);
    if (!parsed?.rows.length) return [];
    blocks.push(parsed);
  }
  if (blocks.every(({ fullIds }) => !fullIds))
    return resolveLegacyBoundedRows(
      blocks.map(({ rows }) => rows),
      hasOrigin,
    );
  if (blocks.some(({ fullIds }) => !fullIds)) return [];
  const rows = await Promise.all(blocks.map((block) => resolveBoundedCandidates(block.rows, readExact)));
  return rows.every((row) => row !== undefined) ? rows : [];
}

function pinnedNumberedTags(metadata: string): string[] | undefined {
  // Only interpret brackets after choosing where the metadata ends.
  const date = /^[0-9T:.+Z-]+/.exec(metadata);
  if (!date) return undefined;
  const tail = metadata.slice(date[0].length).replace(/ \(via [^\r\n()]+\)$/, "");
  if (!tail) return [];
  return tail.startsWith(" [") && tail.endsWith("]") ? tail.slice(2, -1).split(", ") : undefined;
}

async function parsePinnedNumberedRecall(
  records: string,
  expectedCount: number | undefined,
  limit: number,
  readExact: RecallExactRead,
): Promise<MemoryMcpMemoryRow[] | undefined> {
  const footers = [...records.matchAll(/\n {3}Origin: [^\r\n]+\n {3}Hash: ([a-f0-9]+)\n {3}Created: /g)];
  if (!footers.some((footer) => footer[1].length === 64)) return undefined;
  const ids = footers.map((footer) => footer[1]);
  if (
    ids.length > limit ||
    (expectedCount !== undefined && ids.length !== expectedCount) ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => id.length !== 64)
  )
    return [];
  const firstBody = records.slice("1. ".length, footers[0].index);
  const boundaries = footers.map((footer, index) => {
    const next = footers[index + 1];
    const segment = records.slice(footer.index + footer[0].length, next?.index ?? records.length);
    if (!next) {
      const tags = pinnedNumberedTags(segment);
      return tags ? [{ tags, nextBody: "" }] : [];
    }
    const marker = `\n\n${index + 2}. `;
    const candidates: Array<{ tags: string[]; nextBody: string }> = [];
    for (let end = segment.indexOf(marker); end !== -1; end = segment.indexOf(marker, end + marker.length)) {
      const tags = pinnedNumberedTags(segment.slice(0, end));
      if (tags) candidates.push({ tags, nextBody: segment.slice(end + marker.length) });
      if (candidates.length > limit) break;
    }
    return candidates;
  });
  if (boundaries.some((candidates) => candidates.length === 0 || candidates.length > limit)) return [];
  if (boundaries.every((candidates) => candidates.length === 1)) {
    return ids.map((id, index) => ({
      id,
      content: index === 0 ? firstBody : boundaries[index - 1][0].nextBody,
      tags: boundaries[index][0].tags,
    }));
  }
  const evidence = (await Promise.all(ids.map(readExact))).filter((row): row is MemoryMcpMemoryRow => !!row);
  if (evidence.length !== ids.length || evidence[0].content !== firstBody) return [];
  for (const [index, candidates] of boundaries.entries()) {
    const nextBody = evidence[index + 1]?.content ?? "";
    const matches = candidates.filter(
      (candidate) => sameRecallTags(evidence[index].tags, candidate.tags) && candidate.nextBody === nextBody,
    );
    if (matches.length !== 1) return [];
  }
  return evidence;
}

function parseNumberedSearchRecords(records: string): MemoryMcpMemoryRow[] {
  // In 14.1.0 the numbered formatter adds an unquoted Origin line before Hash.
  // Upstream quotes origin-like body lines, so this footer preserves those lines.
  const numbered =
    /(?:^|\r?\n\r?\n)\d+\. ([\s\S]*?)\n {3}Origin: [^\r\n]*\r?\n {3}Hash: ([a-f0-9]+)\r?\n {3}Created: /gi;
  const rows: MemoryMcpMemoryRow[] = [];
  for (let record = numbered.exec(records); record; record = numbered.exec(records)) {
    const [, content, id] = record;
    // Read through the complete Created field before looking for another row.
    // A bracket pair within a tag can precede text shaped like a numbered row.
    const created =
      /^[^\r\n[]*?(?: \[((?:(?!\n {3}Origin: )(?:\[[^\r\n[\]]*\]|\[(?![^\r\n[\]]*\])|[^[]))*?)\](?: \(via [^\r\n]*\))?)?(?=\r?\n(?: {3}(?:Status: |Related \()|\r?\n(?:\d+\. |--- Beliefs))|(?:\r?\n)*$)/.exec(
        records.slice(numbered.lastIndex),
      );
    if (!created) return [];
    numbered.lastIndex += created[0].length;
    rows.push(searchRow(id, content, created[1]));
  }
  if (rows.length > 0) return rows;

  // Older numbered replies can list tags on a separate line.
  const legacy =
    /(?:^|\r?\n)\d+\. ([\s\S]*?)\n[ \t]*Hash: ([a-f0-9]+)(?=\r?\n|$)(?:\r?\n[ \t]*Created: [^\r\n]*)?(?:\r?\n[ \t]*(?:Tags: ([^\r\n]*)|\[([^\r\n]*)\]))?/gi;
  return [...records.matchAll(legacy)].map(([, content, id, tags, bracketedTags]) =>
    searchRow(id, content, tags ?? bracketedTags),
  );
}

async function parseMemorySearchResults(
  text: string,
  query: string,
  limit: number,
  readExact: RecallExactRead,
): Promise<MemoryMcpMemoryRow[]> {
  if (/^(?:No memories found|Found 0 memories)\b/.test(text)) return [];
  // Multiline queries can contain record headings. Skip the service's exact echo.
  const echo = ` for query: '${query}'`;
  const header = /^Found \d+ memories[^\r\n]*?(?= for query: ')/.exec(text);
  if (header && !text.startsWith(echo, header[0].length)) return [];
  const results = header ? text.slice(header[0].length + echo.length) : text;
  // The first record identifies the format. A later heading can be part of a body.
  const start = /^(?:=== Memory 1 ===(?=\r?$)|1\. )/m.exec(results);
  if (!start) return [];
  const records = results.slice(start.index);
  const declared = /^Found (\d+) memories\b/.exec(text);
  if (start[0].startsWith("===")) {
    const envelope = results.slice(0, start.index);
    const truncated = /^\[!\] RESPONSE TRUNCATED: Showing (\d+) of (\d+) results\.\r?$/m.exec(envelope);
    if (
      truncated &&
      (!declared || Number(truncated[2]) !== Number(declared[1]) || Number(truncated[1]) >= Number(truncated[2]))
    ) {
      return [];
    }
    const count = truncated?.[1] ?? declared?.[1];
    return parseBoundedSearchRecords(records, count === undefined ? undefined : Number(count), limit, readExact);
  }
  return (
    (await parsePinnedNumberedRecall(records, declared ? Number(declared[1]) : undefined, limit, readExact)) ??
    parseNumberedSearchRecords(records)
  );
}

function toolResultText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: Array<{ text?: string }> }).content ?? [];
  return content.map((block) => block.text ?? "").join("\n");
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
const PLAIN_TEXT_UPDATE_FAILURE = /^\s*(?:Error|Failed)\b/i;
/** A refused call answers `{"error": …}` as text. */
const PLAIN_TEXT_WRITE_FAILURE = /^\s*(?:Error\b|Failed\b|\{\s*"error")/i;
/** Upstream 12.9.0 says "Memory with hash <hash> not found". */
const MISSING_ROW = /^\s*Error:\s*Memory (?:with hash \S+ )?not found\b/i;

/**
 * Upstream 12.9.0 still answers some write failures as plain text without
 * isError: memory_update ("Failed versioned update: …", "Error: …"), and
 * memory_delete ("Error: …"). Treat that text as a failure.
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

function responseErrorText(error: unknown): string {
  if (error instanceof McpToolError) return error.toolText;
  if (error instanceof McpRpcResponseError) return error.message;
  return "";
}

function callName(method: string, params?: Record<string, unknown>) {
  return method === "tools/call" && typeof params?.name === "string" ? params.name : undefined;
}

// Project rows can belong to another file. Never retag them as pack rows.
function projectStoreId(result: unknown, onExact: () => void) {
  const text = toolResultText(result);
  if (DUPLICATE_STORE.test(text)) {
    if (/duplicate content detected \(exact match\)/i.test(text)) onExact();
    return undefined;
  }
  throwOnPlainTextFailure("memory_store", result, PLAIN_TEXT_WRITE_FAILURE);
  return extractMemoryId(result);
}

function packDuplicateUpdate(existing: string[], incoming: string[]) {
  const currentTags = existing.map(normalizePackSourceTag).filter(Boolean);
  const identityPrefixes = ["pack:id:", "pack:record:"];
  const packOwned = currentTags.some((tag) => identityPrefixes.some((prefix) => tag.startsWith(prefix)));
  const matchesIdentity = identityPrefixes.every((prefix) => {
    const current = currentTags.filter((tag) => tag.startsWith(prefix));
    const requested = incoming.filter((tag) => tag.startsWith(prefix));
    return current.length === 1 && requested.length === 1 && current[0] === requested[0];
  });
  if (packOwned && !matchesIdentity) return undefined;

  const replacesVersion = packOwned && incoming.some((tag) => tag.startsWith("pack:version:"));
  const retained = replacesVersion ? currentTags.filter((tag) => !tag.startsWith("pack:version:")) : currentTags;
  const tags = [...new Set([...incoming, ...retained])];
  const record = incoming.find((tag) => tag.startsWith("pack:record:"));
  if (record) {
    if (tags.filter((tag) => tag.startsWith("pack:version:")).length > 1) return undefined;
    assertPackTagLimit(tags, record.slice("pack:record:".length));
  }
  return { tags, versioned: !packOwned };
}

async function packStoreId(
  client: MemoryMcpClient,
  result: unknown,
  content: string,
  tags: string[],
  findDuplicate: (content: string) => Promise<MemoryMcpMemoryRow | undefined>,
) {
  const text = toolResultText(result);
  const similar = DUPLICATE_STORE.test(text) ? text.match(SIMILAR_STORE) : null;
  if (similar?.[1]) throw new MemoryStoreSimilarError(similar[1]);
  const memoryId = extractMemoryId(result);
  if (memoryId) return memoryId;
  if (DUPLICATE_STORE.test(text)) {
    const exact = await findDuplicate(content);
    if (!exact) return undefined;
    const update = packDuplicateUpdate(exact.tags, tags);
    if (!update) return undefined;
    return (await client.memoryUpdate(exact.id, content, update.tags, { versioned: update.versioned })) ?? exact.id;
  }
  return undefined;
}

export function createFetchMemoryMcpClient(options: FetchMemoryMcpClientOptions = {}): MemoryMcpClient &
  Required<Pick<MemoryMcpClient, "bootstrapProfileProbe">> & {
    callRenamedTool(name: RenamedMemoryTool, args: Record<string, unknown>): Promise<unknown>;
  } {
  const url = options.url ?? MEMORY_MCP_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MEMORY_OPERATION_TIMEOUT_MS;
  let serverVersion: string | undefined;
  let requestId = 0;
  let sessionId: string | undefined;

  async function post(
    method: string,
    params?: Record<string, unknown>,
    matchId = false,
    requestTimeoutMs = timeoutMs,
  ): Promise<unknown> {
    const id = method === "notifications/initialized" ? undefined : ++requestId;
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
        timeoutMs: requestTimeoutMs,
        timeoutMessage: `MCP request timed out after ${requestTimeoutMs}ms`,
      });
      const responseSession = responseSessionId(response);
      if (responseSession) sessionId = responseSession;
      const toolName = method === "tools/list" ? method : callName(method, params);
      return parseMcpResult(response, body, toolName, matchId ? id : undefined);
    } catch (error) {
      if (error instanceof McpRequestTimeoutError) throw new Error(error.message);
      throw error;
    }
  }

  async function callRenamedTool(name: RenamedMemoryTool, args: Record<string, unknown>): Promise<unknown> {
    try {
      const result = await post("tools/call", { name, arguments: args }, true);
      if (!isUnknownTool(toolResultText(result), name)) return result;
    } catch (error) {
      if (!isUnknownTool(responseErrorText(error), name)) throw error;
    }
    // An explicit unknown-tool reply means the server never dispatched the call.
    // A timeout or any other ambiguous failure must not retry a write.
    const legacy = MEMORY_LEGACY_TOOL_NAMES[name];
    const result = await post("tools/call", { name: legacy, arguments: args }, true);
    const text = toolResultText(result);
    if (isUnknownTool(text, legacy)) throw new McpToolError(legacy, text);
    return result;
  }

  async function memorySearch(query: string, mode: MemorySearchMode = "exact") {
    const limit = 5;
    const result = await post("tools/call", {
      name: "memory_search",
      arguments: { query, mode, limit },
    });
    const exactReads = new Map<string, Promise<MemoryMcpMemoryRow | null | undefined>>();
    const readExact: RecallExactRead = async (id) => {
      const pending = exactReads.get(id);
      if (pending) return pending;
      if (!/^[a-f0-9]{64}$/.test(id) || exactReads.size >= limit) return undefined;
      const response = post(
        "tools/call",
        { name: "memory_search", arguments: { content_hash: id, max_response_chars: 0 } },
        true,
        Math.min(timeoutMs, DEFAULT_HTTP_TIMEOUT_MS),
      )
        .then((reply) => parseExactHashRow(toolResultText(reply), id))
        .catch(() => undefined);
      exactReads.set(id, response);
      return response;
    };
    return parseMemorySearchResults(toolResultText(result), query, limit, readExact);
  }

  async function readPackIdentityPage(page: number, seen: Set<string>) {
    const result = await post(
      "tools/call",
      { name: "memory_list", arguments: { page, page_size: PACK_DUPLICATE_PAGE_SIZE } },
      false,
      Math.min(timeoutMs, DEFAULT_HTTP_TIMEOUT_MS),
    ).catch((error: unknown) => {
      if (isUnknownTool(responseErrorText(error), "memory_list")) return undefined;
      throw error;
    });
    throwOnPlainTextFailure("memory_list", result, /^\s*Error listing memories:/i);
    return parsePackIdentityPage(result, PACK_DUPLICATE_PAGE_SIZE, seen);
  }

  async function findPackDuplicate(content: string): Promise<MemoryMcpMemoryRow | undefined> {
    // Formatted search can misread a line of a note as metadata. The JSON list
    // provides the original body and the tags that determine ownership.
    const seen = new Set<string>();
    for (let page = 1; page <= PACK_DUPLICATE_MAX_PAGES; page++) {
      const batch = await readPackIdentityPage(page, seen);
      if (!batch?.rows.length) return undefined;
      const matches = batch.rows.filter((row) => row.content === content);
      if (matches.length > 0) return matches.length === 1 ? matches[0] : undefined;
      if (!batch.hasMore) return undefined;
    }
    return undefined;
  }

  return {
    endpoint: url,
    callRenamedTool,
    async initialize() {
      try {
        const hello = await post("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "agentbrew-memory", version: "1" },
        });
        const info = isRecord(hello) ? hello.serverInfo : undefined;
        serverVersion = isRecord(info) && typeof info.version === "string" ? info.version : undefined;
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
    memorySearch,
    async requireMemoryStore() {
      const result = await post("tools/list", {});
      if (
        isRecord(result) &&
        Array.isArray(result.tools) &&
        result.tools.some((tool) => isRecord(tool) && tool.name === "memory_store")
      )
        return;
      const version = serverVersion ? ` ${serverVersion}` : "";
      throw new McpToolError(
        "memory_store",
        `Memory service${version} does not offer memory_store. Run agentbrew memory doctor.`,
      );
    },
    async memoryStore(content, tags, conversationId, project) {
      const argumentsPayload: Record<string, unknown> = {
        content,
        metadata: {
          tags,
          type: "reference",
          ...(project ? { source: project.source, position: project.position } : {}),
        },
        ...(project ? { auto_extract: false } : {}),
      };
      if (conversationId) argumentsPayload.conversation_id = conversationId;
      const result = await allowDuplicateStore(
        post("tools/call", { name: "memory_store", arguments: argumentsPayload }),
      );
      if (project) return projectStoreId(result, project.onExact);
      return packStoreId(this, result, content, tags, findPackDuplicate);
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
    async previewTagDeletion(tags) {
      const result = await post("tools/call", {
        name: "memory_delete",
        arguments: { tags, tag_match: "all", dry_run: true },
      });
      throwOnPlainTextFailure("memory_delete", result, PLAIN_TEXT_WRITE_FAILURE);
      // The deletion preview includes superseded rows. It displays at most five IDs.
      const text = toolResultText(result);
      const match =
        /^Would delete (\d+) memories\n\nWould delete \1 memories(?:\nHashes: ([a-z0-9-]+(?:, [a-z0-9-]+)*)(?: \.\.\. and (\d+) more)?)?$/.exec(
          text,
        );
      const count = Number(match?.[1]);
      const ids = match?.[2]?.split(", ") ?? [];
      const omitted = Number(match?.[3] ?? 0);
      if (
        !Number.isSafeInteger(count) ||
        ids.length !== Math.min(count, 5) ||
        new Set(ids).size !== ids.length ||
        count !== ids.length + omitted
      ) {
        throw new Error("Could not verify the memory deletion preview. Kept the install ledger.");
      }
      return { count, ids };
    },
    async findPackHistoryIds(packTag, count) {
      const limit = Math.min(count, 100);
      const result = await post("tools/call", {
        name: "memory_search",
        arguments: { tags: [packTag], tag_match: "all", include_superseded: true, limit, max_response_chars: 0 },
      });
      const text = toolResultText(result);
      if (text === "No memories found") return [];
      const total = Number(/^Found (\d+) memories \(mode: semantic\)\n\n1\. /.exec(text)?.[1]);
      // The pinned formatter neutralizes client-authored Origin lines. Use
      // only hashes anchored to a server Origin, then verify ownership by ID.
      const ids = [...text.matchAll(/\n {3}Origin: [^\r\n]+\n {3}Hash: ([a-f0-9]+)\n {3}Created: /g)].map(
        (match) => match[1],
      );
      if (!Number.isSafeInteger(total) || total > limit || ids.length !== total || new Set(ids).size !== total) {
        throw new Error("Could not verify the memory history search. Kept the install ledger.");
      }
      return ids;
    },
    async readOwnershipTags(id) {
      if (!/^[a-f0-9]+$/.test(id)) throw new Error("Invalid memory ID in the deletion preview.");
      const result = await post("tools/call", {
        name: "memory_search",
        arguments: { content_hash: id, max_response_chars: 0 },
      });
      const text = toolResultText(result);
      if (text === `No memories found for content hash: '${id}'`) return [];
      // v14.1 neutralizes every client-authored Origin line. Accept only a
      // complete single-hash response with one server Origin and a strict footer.
      const header = `Found 1 memories (mode: hash) for content hash: '${id}'\n\n1. `;
      const parts = text.split(/\n {3}Origin: [^\n]+\n/g);
      const footer = /^ {3}Hash: ([a-f0-9]+)\n {3}Created: [0-9T:.+Z-]+(?: \[([\s\S]+)\])?(?![\s\S])/.exec(
        parts[1] ?? "",
      );
      if (!text.startsWith(header) || parts.length !== 2 || footer?.[1] !== id) {
        throw new Error("Could not verify memory ownership by ID. Kept the install ledger.");
      }
      // The service replaces commas inside individual tags. Line breaks can
      // be part of a tag and must not turn its suffix into a separate tag.
      return footer[2]?.split(", ") ?? [];
    },
    async memoryDelete(id) {
      const result = await post("tools/call", {
        name: "memory_delete",
        arguments: { content_hash: id },
      });
      // A row that is already gone is not a failed delete: report it as not deleted.
      if (MISSING_ROW.test(toolResultText(result))) return false;
      throwOnPlainTextFailure("memory_delete", result, PLAIN_TEXT_WRITE_FAILURE);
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

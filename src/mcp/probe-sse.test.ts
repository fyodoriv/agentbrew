import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { extractServersFromJson } from "./mcp.js";
import { probeAllServers, probeMcpServer } from "./probe.js";
import { normalizeMcpProbeServerMap } from "./probe-spec.js";

it("probes a recorded SSE server over its advertised message endpoint", async () => {
  const methods: string[] = [];
  let stream: ServerResponse | undefined;
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/events") {
      stream = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": ready\r\nevent: endpoint\r\ndata: /messages?id=1\r\n\r\n");
      return;
    }
    if (req.method !== "POST" || req.url !== "/messages?id=1" || req.headers["x-test"] !== "fixture") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id } = JSON.parse(body);
    methods.push(method);
    res.writeHead(202).end();
    if (id === undefined) return;
    const result =
      method === "initialize"
        ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
    stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
    const remote = { url, headers: { "X-Test": "fixture" } };
    const results = await probeAllServers(
      [
        { agent: "cline", servers: normalizeMcpProbeServerMap({ s: { ...remote, type: "sse" } }) },
        { agent: "kimi-cli", servers: normalizeMcpProbeServerMap({ s: { ...remote, transport: "sse" } }) },
        { agent: "other", servers: { s: remote } },
      ],
      { timeoutMs: 1500 },
    );
    expect(results.map((r) => r.status)).toEqual(["ok", "ok", "init_error"]);
    expect(results[0].toolsCount).toBe(1);
    expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    const bare = normalizeMcpProbeServerMap({ s: remote }, "gemini-cli");
    expect((await probeMcpServer("s", "gemini-cli", bare.s, { timeoutMs: 1500 })).status).toBe("ok");
    const broken = { url: url.replace("/events", "/broken"), transport: "sse" as const };
    expect((await probeMcpServer("s", "cline", broken)).status).toBe("init_error");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

const url = "https://s.example.com/events";

it.each([
  [{ httpUrl: url }, undefined, ["POST"]],
  [{ url, type: "http" }, undefined, ["POST"]],
  [{ url, type: "sse" }, "sse", ["GET"]],
  [{ url }, undefined, ["POST", "GET"]],
] as const)("reads Gemini transport %j for discovery and probing", async (entry, transport, requests) => {
  const mcpServers = { s: entry };
  const [saved] = extractServersFromJson({ mcpServers }, "mcpServers", "gemini-cli");
  expect(saved.url).toBe(url);
  expect(saved.transport).toBe(transport);
  const methods: string[] = [];
  const { s } = normalizeMcpProbeServerMap(mcpServers, "gemini-cli");
  const result = await probeMcpServer("s", "gemini-cli", s, {
    fetchImpl: async (_, init) => {
      methods.push(init?.method ?? "GET");
      return new Response(null, { status: 500 });
    },
  });
  expect(result.status).toBe("init_error");
  expect(methods).toEqual(requests);
});

it("reports SSE failure stages without disclosing request data", async () => {
  const spec = { url, transport: "sse" as const, headers: { "X-Test": "fixture" } };
  const refused = await probeMcpServer("s", "cline", spec, {
    fetchImpl: async () => {
      throw new TypeError(url, { cause: { code: "ECONNREFUSED" } });
    },
  });
  expect(refused.error).toBe("SSE initialize: connection refused (ECONNREFUSED)");
  const failed = await probeMcpServer("s", "cline", spec, {
    fetchImpl: async () => new Response("fixture", { status: 500 }),
  });
  expect(failed.error).toBe("SSE initialize: HTTP 500");
});

it("keeps a Gemini authentication challenge without falling back", async () => {
  const { s } = normalizeMcpProbeServerMap({ s: { url } }, "gemini-cli");
  const methods: string[] = [];
  const result = await probeMcpServer("s", "gemini-cli", s, {
    fetchImpl: async (_, init) => {
      methods.push(init?.method ?? "GET");
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    },
  });
  expect(result.status).toBe("needs_auth");
  expect(methods).toEqual(["POST"]);
});

it.each(["405", "timeout"])("keeps HTTP 500 when Gemini SSE fallback ends in %s", async (failure) => {
  const { s } = normalizeMcpProbeServerMap({ s: { url } }, "gemini-cli");
  const methods: string[] = [];
  vi.useFakeTimers();
  try {
    const pending = probeMcpServer("s", "gemini-cli", s, {
      timeoutMs: 100,
      fetchImpl: async (_, init) => {
        methods.push(init?.method ?? "GET");
        if (init?.method === "POST") {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return new Response(null, { status: 500 });
        }
        if (failure === "405") return new Response(null, { status: 405 });
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(methods).toEqual(["POST", "GET"]);
    expect(result.latencyMs).toBeLessThanOrEqual(100);
    expect(result.error).toBe("MCP initialize returned HTTP 500");
    expect(result.status).toBe("init_error");
  } finally {
    vi.useRealTimers();
  }
});

it.each([{}, { type: "sse" }])("shows the local restart hint for Gemini %j", async (fields) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { s } = normalizeMcpProbeServerMap({ s: { url: `http://${host}/events`, ...fields } }, "gemini-cli");
  const result = await probeMcpServer("s", "gemini-cli", s, { timeoutMs: 1500 });
  expect(result.status).toBe("skipped_local_app_offline");
  expect(result.error).toBe(`nothing is listening on ${host} — start the app that serves this MCP`);
});

it.each([
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "request failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE)"],
  [url, "request failed"],
])("limits SSE diagnostics to safe error codes (%s)", async (code, expected) => {
  const result = await probeMcpServer(
    "s",
    "cline",
    { url, transport: "sse" },
    {
      fetchImpl: async () => {
        throw new TypeError(url, { cause: { code } });
      },
    },
  );
  expect(result.error).toBe(`SSE initialize: ${expected}`);
  expect(result.error).not.toContain(url);
});

it("preserves a Gemini SSE login challenge after HTTP 405", async () => {
  const { s } = normalizeMcpProbeServerMap({ s: { url } }, "gemini-cli");
  const methods: string[] = [];
  const result = await probeMcpServer("s", "gemini-cli", s, {
    fetchImpl: async (_, init) => {
      methods.push(init?.method ?? "GET");
      if (init?.method === "POST") return new Response(null, { status: 405 });
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    },
  });
  expect(methods).toEqual(["POST", "GET"]);
  expect(result.status).toBe("needs_auth");
});

it("preserves a Gemini SSE tools/list failure after HTTP 405", async () => {
  const { s } = normalizeMcpProbeServerMap({ s: { url } }, "gemini-cli");
  const calls: string[] = [];
  const result = await probeMcpServer("s", "gemini-cli", s, {
    fetchImpl: async (target, init) => {
      if (String(target) === url) {
        calls.push(init?.method ?? "GET");
        if (init?.method === "POST") return new Response(null, { status: 405 });
        const reply = { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {} } };
        return new Response(`event: endpoint\ndata: /messages\n\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      const { method } = JSON.parse(String(init?.body));
      calls.push(method);
      return new Response(null, { status: method === "tools/list" ? 503 : 202 });
    },
  });
  expect(calls).toEqual(["POST", "GET", "initialize", "notifications/initialized", "tools/list"]);
  expect(result.error).toBe("SSE tools/list: HTTP 503");
  expect(result.status).toBe("tools_list_failed");
});

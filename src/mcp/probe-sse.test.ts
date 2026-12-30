import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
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
    const broken = { url: url.replace("/events", "/broken"), transport: "sse" as const };
    expect((await probeMcpServer("s", "cline", broken)).status).toBe("init_error");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("distinguishes Gemini SSE from HTTP without guessing from the URL", () => {
  const url = "https://s.example.com/events";
  const servers = normalizeMcpProbeServerMap({ events: { url }, http: { httpUrl: url } }, "gemini-cli");
  expect(servers.events).toMatchObject({ url, transport: "sse" });
  expect(servers.http.url).toBe(url);
  expect(servers.http.transport).toBeUndefined();
});

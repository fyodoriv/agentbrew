import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";

const script = "skill-plugins/workflow/ui-ux-rankings/scripts/browser-check.mjs";
const url = "https://site.example.com/";
function emitFailures(scenario, send, event) {
  send({
    sessionId: "foreign",
    method: "Runtime.exceptionThrown",
    params: { exceptionDetails: { text: "foreign" } },
  });
  if (scenario === "broken") {
    event("Runtime.consoleAPICalled", { type: "error", args: [{ value: "private" }] });
    event("Runtime.exceptionThrown", { exceptionDetails: { text: "private" } });
    for (const status of [404, 503]) event("Network.responseReceived", { response: { status, url: `${url}private` } });
    event("Network.loadingFailed", { errorText: "private" });
  }
  if (scenario === "allowed") event("Network.responseReceived", { response: { status: 404, url: `${url}icon` } });
}
function reply(socket, raw, calls, scenario) {
  const { id, method, params, sessionId } = JSON.parse(raw);
  calls.push(method);
  const send = (data) => socket.send(JSON.stringify({ sessionId, ...data }));
  const event = (method, params) => send({ method, params });
  let result = {};
  if (method === "Target.createTarget") {
    assert.deepEqual(params, { url: "about:blank", background: true });
    result = { targetId: "ours" };
  }
  if (method === "Target.attachToTarget") result = { sessionId: "owned" };
  if (method === "Page.navigate") {
    assert.equal(sessionId, "owned");
    assert.ok(calls.includes("Runtime.enable") && calls.includes("Network.enable"));
    emitFailures(scenario, send, event);
    result = { loaderId: "doc" };
    event("Page.lifecycleEvent", { name: "load", loaderId: "doc" });
    if (scenario !== "partial") event("Page.lifecycleEvent", { name: "networkIdle", loaderId: "doc" });
    else socket.close();
  }
  if (method === "Target.closeTarget") {
    assert.equal(params.targetId, "ours");
    result = { success: true };
  }
  if (method === "Target.getTargets")
    result = { targetInfos: [{ targetId: "other" }, ...(scenario === "stuck" ? [{ targetId: "ours" }] : [])] };
  send({ id, result });
}

async function probe(t, scenario, ...args) {
  const server = createServer((_, res) =>
    res.end(
      JSON.stringify({
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/test`,
      }),
    ),
  );
  const sockets = new WebSocketServer({ server });
  t.after(() => {
    sockets.close();
    server.close();
  });
  const calls = [];
  sockets.on("connection", (socket) =>
    socket.on("message", (raw) => {
      reply(socket, raw, calls, scenario);
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, [script, String(server.address().port), url, ...args], { timeout: 8000 });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output += data));
  const [code] = await once(child, "close");
  assert.doesNotMatch(output, /private|foreign/);
  if (scenario !== "partial") assert.ok(calls.includes("Target.getTargets"), output);
  return { code, output, calls };
}

test("clean and explicitly allowed responses pass", async (t) => {
  assert.equal((await probe(t, "clean")).code, 0);
  assert.equal((await probe(t, "allowed", "--allow", `404:${url}icon`)).code, 0);
});
test("capture early failures by cause without printing page data", async (t) => {
  const { code, output } = await probe(t, "broken");
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(output), { console: 1, exception: 1, 404: 1, 503: 1, failed: 1 });
});
test("lost capture or unverified cleanup never passes", async (t) => {
  for (const scenario of ["partial", "stuck"]) assert.equal((await probe(t, scenario)).code, 2);
});

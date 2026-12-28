import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { WebSocketServer } from "ws";

const script = "skill-plugins/workflow/ui-ux-rankings/scripts/browser-check.mjs";
const url = "https://site.example.com/";
function emitFailures(scenario, send, event, reloaded = true) {
  send({
    sessionId: "foreign",
    method: "Runtime.exceptionThrown",
    params: { exceptionDetails: { text: "foreign" } },
  });
  if (scenario === "login") event("Page.frameNavigated", { frame: { url: "https://login.example.com/" } });
  const frame = { url: `${url}app.js?private#private`, lineNumber: 4, columnNumber: 2 };
  const stackTrace = { callFrames: [frame] };
  if (scenario === "policy" && reloaded)
    event("Log.entryAdded", { entry: { source: "security", level: "error", text: "private", ...frame } });
  if (scenario === "cancelled") event("Network.loadingFailed", { canceled: true });
  if (scenario === "broken") {
    event("Runtime.consoleAPICalled", { type: "error", stackTrace, args: [{ value: "private" }] });
    event("Runtime.exceptionThrown", { exceptionDetails: { text: "private", ...frame } });
    for (const status of [404, 503]) {
      const requestId = String(status);
      const address = `${url}${status}?private#private`;
      event("Network.requestWillBeSent", { requestId, request: { url: address }, initiator: { stack: stackTrace } });
      event("Network.responseReceived", { requestId, response: { status, url: address } });
      event("Log.entryAdded", { entry: { source: "network", level: "error", networkRequestId: requestId } });
    }
    event("Network.requestWillBeSent", { requestId: "lost", request: { url: `${url}lost?private` } });
    event("Network.loadingFailed", { requestId: "lost", errorText: "private" });
  }
  if (scenario === "allowed")
    event("Network.responseReceived", { response: { status: 404, url: `${url}icon?private` } });
}
function documentReply(method, params, socket, scenario) {
  if (method === "Runtime.evaluate") {
    const pages = Array.from({ length: 10 }, (_, i) => ({
      scrollIntoView() {
        socket.page = i;
      },
      getBoundingClientRect() {
        return { x: 0, y: 0, width: 800, height: 1000 };
      },
    }));
    const value = runInNewContext(params.expression, {
      document: { querySelectorAll: () => pages },
      innerHeight: 1500,
      innerWidth: 1200,
    });
    return { result: { value } };
  }
  if (method === "Page.captureScreenshot") {
    assert.equal(params.clip.height, 1000);
    const index = scenario === "duplicate" ? 0 : socket.page;
    return { data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, index]).toString("base64") };
  }
  return {};
}

// The browser refuses the reload of the old load: the page navigated by itself, or ("refused") it did not.
function refusedReload(socket, raw, scenario) {
  const { id, method, params, sessionId } = JSON.parse(raw);
  if (!/^(moved|refused)/.test(scenario) || method !== "Page.reload" || params.loaderId !== "doc") return false;
  const lifecycle = (data) => {
    const message = { sessionId, method: "Page.lifecycleEvent", params: { ...data, loaderId: "self" } };
    socket.send(JSON.stringify(message));
  };
  const loaded = () => {
    lifecycle({ name: "load" });
    lifecycle({ name: "networkIdle" });
  };
  if (scenario !== "refused") lifecycle({ frameId: "main", name: "init" });
  if (scenario === "moved") loaded();
  if (scenario === "moved-slow") setTimeout(loaded, slowLoadMs);
  socket.send(JSON.stringify({ sessionId, id, error: { message: "reload refused" } }));
  return true;
}

// "slow": both loads of the page. "moved-slow": the reload of the load that the page started.
function slowReply(raw, scenario) {
  if (scenario === "slow") return /"Page\.(navigate|reload)"/.test(raw);
  return scenario === "moved-slow" && raw.includes('"loaderId":"self"');
}

function reply(socket, raw, calls, scenario) {
  const { id, method, params, sessionId } = JSON.parse(raw);
  calls.push(method);
  if (refusedReload(socket, raw, scenario)) return;
  if (method === "Page.captureScreenshot" && scenario === "timeout") return;
  const send = (data) => socket.send(JSON.stringify({ sessionId, ...data }));
  const event = (method, params) => send({ method, params });
  let result = documentReply(method, params, socket, scenario);
  if (method === "Target.createTarget") {
    assert.deepEqual(params, { url: "about:blank", background: true });
    result = { targetId: "ours" };
  }
  if (method === "Target.attachToTarget") result = { sessionId: "owned" };
  if (method === "Page.navigate") {
    assert.equal(sessionId, "owned");
    assert.ok(calls.includes("Runtime.enable") && calls.includes("Network.enable"));
    emitFailures(scenario, send, event, false);
    result = { loaderId: "doc", frameId: "main" };
    event("Page.lifecycleEvent", { name: "load", loaderId: "doc" });
    if (scenario !== "partial") event("Page.lifecycleEvent", { name: "networkIdle", loaderId: "doc" });
    else socket.close();
  }
  if (method === "Page.reload") {
    assert.equal(params.ignoreCache, true);
    event("Page.lifecycleEvent", { frameId: "main", name: "init", loaderId: "new" });
    emitFailures(scenario, send, event);
    event("Page.lifecycleEvent", { frameId: "main", name: "load", loaderId: "new" });
    event("Page.lifecycleEvent", { frameId: "main", name: "networkIdle", loaderId: "new" });
  }
  if (method === "Target.closeTarget") {
    assert.equal(params.targetId, "ours");
    result = { success: true };
  }
  if (method === "Target.getTargets")
    result = { targetInfos: [{ targetId: "other" }, ...(scenario === "stuck" ? [{ targetId: "ours" }] : [])] };
  send({ id, result });
}

// A slow load takes two thirds of one load limit.
const slowLoadMs = 1000;
// Shortens the limits of the script 20 times, so that the test does not take a minute.
const shortLimits = `data:text/javascript,
  const scale = (ms) => (ms >= 30000 ? ms / 20 : ms);
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = (run, ms, ...args) => timer(run, scale(ms), ...args);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => timeout(scale(ms));`;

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
      if (slowReply(String(raw), scenario))
        setTimeout(() => reply(socket, raw, calls, scenario), slowLoadMs);
      else reply(socket, raw, calls, scenario);
      if (scenario === "cancel" && calls.at(-1) === "Runtime.evaluate") child.kill("SIGINT");
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const node = scenario.endsWith("slow") ? ["--import", shortLimits] : [];
  const argv = [...node, script, String(server.address().port), url, ...args];
  const child = spawn(process.execPath, argv, { timeout: 8000 });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output += data));
  const [code] = await once(child, "close");
  assert.doesNotMatch(output, /private|foreign/);
  if (scenario !== "partial") assert.ok(calls.includes("Target.getTargets"), output);
  return { code, output, calls };
}

test("configured sign-in redirects block a clean result", async (t) => {
  assert.equal((await probe(t, "login", "--sign-in", "login.example.com")).code, 2);
});

test("clean and explicitly allowed responses pass", async (t) => {
  assert.equal((await probe(t, "clean")).code, 0);
  assert.equal((await probe(t, "allowed", "--allow", `404:${url}icon`)).code, 0);
});
test("capture early failures by cause without printing page data", async (t) => {
  const { code, output } = await probe(t, "broken");
  assert.equal(code, 1);
  const source = { url: `${url}app.js`, line: 5, column: 3 };
  assert.deepEqual(JSON.parse(output), [
    { cause: "console", source },
    { cause: "exception", source },
    { cause: "http", status: 404, url: `${url}404`, source },
    { cause: "http", status: 503, url: `${url}503`, source },
    { cause: "failed", url: `${url}lost` },
  ]);
});
test("browser security errors during a cache-free reload fail the check", async (t) => {
  const { code, output, calls } = await probe(t, "policy");
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(output), [{ cause: "security", source: { url: `${url}app.js`, line: 5, column: 3 } }]);
  assert.deepEqual(
    calls.filter((x) =>
      ["Log.enable", "Page.navigate", "Log.clear", "Runtime.discardConsoleEntries", "Page.reload"].includes(x),
    ),
    ["Log.enable", "Page.navigate", "Log.clear", "Runtime.discardConsoleEntries", "Page.reload"],
  );
});
test("each of the two loads of a slow page has its own limit", async (t) => {
  const { code, output } = await probe(t, "slow");
  assert.equal(code, 0, output);
});
test("retries the reload once when the page navigated by itself", async (t) => {
  const { code, calls, output } = await probe(t, "moved");
  assert.equal(code, 0, output);
  assert.equal(calls.filter((x) => x === "Page.reload").length, 2);
});
test("the reload has its own limit after a slow self-navigation", async (t) => {
  const { code, output } = await probe(t, "moved-slow");
  assert.equal(code, 0, output);
});
test("a refused reload of an unchanged page ends the check at once", async (t) => {
  const { code, calls } = await probe(t, "refused");
  assert.equal(code, 2);
  assert.equal(calls.filter((x) => x === "Page.reload").length, 1);
});
test("cancelled requests are harmless", async (t) => {
  assert.equal((await probe(t, "cancelled")).code, 0);
});
test("lost capture or unverified cleanup never passes", async (t) => {
  for (const scenario of ["partial", "stuck"]) assert.equal((await probe(t, scenario)).code, 2);
});

function destination(t) {
  const root = mkdtempSync(join(tmpdir(), "browser-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "shots");
}
test("scrolls through ten pages without activating the tab", async (t) => {
  const dir = destination(t);
  const { code, calls, output } = await probe(t, "pages", "--shots", dir);
  assert.equal(code, 0, output);
  assert.doesNotMatch(calls.join(" "), /activateTarget|bringToFront|Input\.|focus|Storage\.|Cookie/i);
  assert.equal(calls.filter((x) => x === "Target.closeTarget").length, 1);
  assert.deepEqual(
    readdirSync(dir)
      .sort()
      .map((name) => readFileSync(join(dir, name)).at(-1)),
    Array.from({ length: 10 }, (_, i) => i),
  );
});
test("rejects repeated images and closes its tab", async (t) => {
  const { code, calls } = await probe(t, "duplicate", "--shots", destination(t));
  assert.equal(code, 2);
  assert.ok(calls.includes("Target.closeTarget"));
});

for (const scenario of ["timeout", "cancel"]) {
  test(`closes the capture tab on ${scenario}`, async (t) => {
    const { code, calls } = await probe(t, scenario, "--shots", destination(t));
    assert.equal(code, 2);
    assert.equal(calls.filter((x) => x === "Target.closeTarget").length, 1);
  });
}

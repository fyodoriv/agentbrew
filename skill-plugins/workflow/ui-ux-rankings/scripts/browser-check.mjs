// Node 22+. Keep the connection local and never print page or protocol data.

import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { shotList } from "./judge.mjs";

// Each load of the page has its own limit. A capture may use the whole run for one load.
const LOAD_LIMIT_MS = 30_000;
const RUN_LIMIT_MS = 120_000;

async function connect(port, receive) {
  const controller = new AbortController();
  const { webSocketDebuggerUrl } = await fetch(`http://127.0.0.1:${port}/json/version`, {
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  }).then((r) => r.json());
  const endpoint = new URL(webSocketDebuggerUrl);
  if (endpoint.origin !== `ws://127.0.0.1:${port}` || !endpoint.pathname.startsWith("/devtools/browser/"))
    throw Error();
  const socket = new WebSocket(endpoint);
  const pending = new Map();
  let serial = 0;
  function stop() {
    controller.abort();
    for (const { reject } of pending.values()) reject(Error());
    pending.clear();
  }
  socket.onclose = socket.onerror = stop;
  socket.onmessage = ({ data }) => {
    try {
      const message = JSON.parse(data);
      if (!message.id) return receive(message);
      const request = pending.get(message.id);
      if (!request || request.sessionId !== message.sessionId) throw Error();
      pending.delete(message.id);
      if (message.error) request.reject(Error());
      else request.resolve(message.result);
    } catch {
      stop();
    }
  };
  try {
    await once(socket, "open", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]) });
  } catch {
    socket.close();
    throw Error();
  }
  async function call(method, params = {}, sessionId) {
    if (socket.readyState !== WebSocket.OPEN) throw Error();
    const id = ++serial;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, sessionId });
        timer = setTimeout(() => reject(Error()), 5000);
        socket.send(JSON.stringify({ id, method, params, sessionId }));
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  return { call, close: () => socket.close(), controller };
}

function blocked(method, p, values) {
  if (method === "Page.frameNavigated" && !p.frame.parentId)
    return values["sign-in"].includes(new URL(p.frame.url).hostname);
  return method === "Inspector.targetCrashed" || method === "Inspector.detached";
}

function address(raw) {
  if (!raw) return;
  const url = URL.parse(raw);
  if (url && ["http:", "https:"].includes(url.protocol)) return `${url.origin}${url.pathname}`;
}

function locationOf(details) {
  const frame = details.stackTrace?.callFrames?.[0] ?? details;
  const url = address(frame.url);
  if (url) return { url, line: frame.lineNumber + 1 || undefined, column: frame.columnNumber + 1 || undefined };
}

// Keep request IDs local to one attached session. The report spans both loads.
function network(requests, values, method, p) {
  const request = requests.get(p.requestId);
  if (method === "Network.requestWillBeSent") {
    const initiator = p.initiator ?? {};
    requests.set(p.requestId, {
      url: address(p.request.url),
      source: locationOf(initiator.stack?.callFrames?.[0] ?? initiator),
    });
  }
  if (method === "Network.loadingFinished" || method === "Network.loadingFailed") requests.delete(p.requestId);
  if (method === "Network.loadingFailed" && !p.canceled) return { cause: "failed", ...request };
  if (method === "Network.responseReceived") {
    const { status } = p.response;
    const url = address(p.response.url);
    if (status >= 400 && !(url && values.allow.includes(`${status}:${url}`)))
      return { cause: "http", status, url, source: request?.source };
  }
}

function finding(requests, values, method, p) {
  if (method.startsWith("Network.")) return network(requests, values, method, p);
  if (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(p.type))
    return { cause: "console", source: locationOf(p) };
  if (method === "Runtime.exceptionThrown") return { cause: "exception", source: locationOf(p.exceptionDetails) };
  // Network events already carry request status and cancellation.
  if (method === "Log.entryAdded" && p.entry.level === "error" && p.entry.source !== "network")
    return { cause: p.entry.source, source: locationOf(p.entry) };
}

function lifecycle(events, p) {
  if (p.name === "load") events.loads.add(p.loaderId);
  if (p.name === "networkIdle") events.idle.add(p.loaderId);
  if (p.name === "init") events.initial.set(p.frameId, p.loaderId);
}

// Waits for the load after `previous` in this frame, or for the load `previous` names.
async function waitForLoad(events, signal, { frameId, id, previous }) {
  const current = () => id ?? events.initial.get(frameId);
  while (!current() || current() === previous || !events.loads.has(current()) || !events.idle.has(current()))
    await delay(50, undefined, { signal });
  signal.throwIfAborted();
  return current();
}

// Returns the load that the reload replaced.
async function reload(page, events, limit, frameId, loaderId) {
  try {
    await page("Page.reload", { ignoreCache: true, loaderId });
    return loaderId;
  } catch (error) {
    const now = events.initial.get(frameId);
    if (!now || now === loaderId) throw error;
    // The page navigated by itself: reload its new load, one time only.
    const moved = await waitForLoad(events, limit(), { frameId, previous: loaderId });
    await page("Page.reload", { ignoreCache: true, loaderId: moved });
    return moved;
  }
}

async function loadPage(page, url, events, signal, loadLimit) {
  const limit = () => AbortSignal.any([signal, AbortSignal.timeout(loadLimit)]);
  const first = limit();
  const { loaderId, frameId, errorText } = await page("Page.navigate", { url });
  if (!loaderId || errorText) throw Error();
  await waitForLoad(events, first, { id: loaderId });
  await page("Log.clear");
  await page("Runtime.discardConsoleEntries");
  const previous = await reload(page, events, limit, frameId, loaderId);
  await waitForLoad(events, limit(), { frameId, previous });
}

async function cleanup(call, targetId) {
  if (!(await call("Target.closeTarget", { targetId })).success) throw Error();
  for (let attempt = 0; attempt < 10; attempt++) {
    const { targetInfos } = await call("Target.getTargets");
    if (!targetInfos.some((t) => t.targetId === targetId)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw Error();
}

// Runs in the owned page. Only return geometry, never document content.
function position(index) {
  const pages = document.querySelectorAll(".kix-page, [data-page-number]");
  const item = pages[index];
  if (!item) return null;
  item.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const { x, y, width, height } = item.getBoundingClientRect();
  if (x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight || !width || !height) return null;
  return { total: pages.length, clip: { x, y, width, height, scale: 1 } };
}

async function capture(page, dir, signal) {
  await mkdir(dir, { mode: 0o700 });
  const seen = new Set();
  let total;
  for (let index = 0; index < (total ?? 1); index++) {
    signal.throwIfAborted();
    const { result } = await page("Runtime.evaluate", {
      expression: `(${position})(${index})`,
      returnByValue: true,
    });
    const { clip, total: count } = result.value;
    total ??= count;
    if (!Number.isSafeInteger(total) || total < 1 || count !== total) throw Error();
    await delay(250, undefined, { signal });
    const { data } = await page("Page.captureScreenshot", { format: "png", clip, fromSurface: true });
    const image = Buffer.from(data, "base64");
    const digest = createHash("sha256").update(image).digest("hex");
    if (seen.has(digest) || !image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw Error();
    seen.add(digest);
    await writeFile(join(dir, `page-${String(index + 1).padStart(4, "0")}.png`), image, { flag: "wx", mode: 0o600 });
  }
}

function options() {
  const {
    positionals: [port, url],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      shots: { type: "string" },
      allow: { type: "string", multiple: true, default: [] },
      "sign-in": { type: "string", multiple: true, default: [] },
    },
  });
  if (!/^\d+$/.test(port) || !["http:", "https:"].includes(new URL(url).protocol)) throw Error();
  return { port, url, values };
}

async function check() {
  const { port, url, values } = options();
  const findings = new Map();
  const sessions = new Map();
  const events = { initial: new Map(), loads: new Set(), idle: new Set() };
  let main, targetId;
  const { call, close, controller } = await connect(port, receive);
  function receive({ sessionId, method, params: p }) {
    if (!sessions.has(sessionId)) return;
    const item = finding(sessions.get(sessionId), values, method, p);
    if (item) findings.set(JSON.stringify(item), item);
    if (blocked(method, p, values)) controller.abort();
    if (method === "Target.attachedToTarget") {
      enable(p.sessionId)
        .then(() => call("Runtime.runIfWaitingForDebugger", {}, p.sessionId))
        .catch(() => controller.abort());
    }
    if (sessionId === main && method === "Page.lifecycleEvent") {
      lifecycle(events, p);
    }
  }
  const page = (method, params) => call(method, params, main);
  async function enable(session) {
    sessions.set(session, new Map());
    await call("Runtime.enable", {}, session);
    await call("Network.enable", {}, session);
    await call("Log.enable", {}, session);
    await call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session);
  }
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const timeout = setTimeout(cancel, RUN_LIMIT_MS);
  try {
    ({ targetId } = await call("Target.createTarget", { url: "about:blank", background: true }));
    if (!targetId) throw Error();
    ({ sessionId: main } = await call("Target.attachToTarget", { targetId, flatten: true }));
    if (!main) throw Error();
    await enable(main);
    await page("Page.enable");
    await page("Page.setLifecycleEventsEnabled", { enabled: true });
    if (values.shots)
      await page("Emulation.setDeviceMetricsOverride", {
        width: 1600,
        height: 1800,
        deviceScaleFactor: 1,
        mobile: false,
      });
    await loadPage(page, url, events, controller.signal, values.shots ? RUN_LIMIT_MS : LOAD_LIMIT_MS);
    if (values.shots) await capture(page, values.shots, controller.signal);
    controller.signal.throwIfAborted();
  } finally {
    clearTimeout(timeout);
    try {
      if (targetId) {
        sessions.clear();
        await cleanup(call, targetId);
      }
    } finally {
      close();
    }
  }
  if (values.shots) console.log(shotList(values.shots));
  console.log(JSON.stringify([...findings.values()]));
  process.exitCode = findings.size ? 1 : 0;
}

check().catch(() => {
  console.error("Incomplete browser check. Verify the port, sign-in, page load and tab cleanup.");
  process.exitCode = 2;
});

#!/usr/bin/env node
// Check the agent browser on a loopback debug port before a person or a
// screenshot depends on its window.
//
//   agent-browser-window.mjs <port>                 does the browser have a window?
//   agent-browser-window.mjs <port> --show <url>    open <url> in its own window
//
// --show works on the shared agents port. Add --temp-browser to name the port of
// your own temporary browser. A tab id works in place of <url>.
//
// --show never takes focus. Do not use /json/activate or Target.activateTarget:
// both activate the browser window. A new window with `background: true` is shown
// inactive (Chromium chrome/browser/devtools/protocol/target_handler.cc).
//
// Exit: 0 has a window, 3 no window, 1 other failure, 2 usage.
//
// `agentbrew sync` installs this file to ~/.config/agentbrew/scripts/ from
// templates/scripts/.

const NO_WINDOW = 3;
const SHARED_PORT = "9223";

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function noWindow(port, why) {
  fail(
    `NO_WINDOW: the browser on port ${port} ${why}. A person cannot sign in there. ` +
      "A shared document can stay unscrolled or blank there, so do not report it as checked. " +
      "Offer the user a headed restart. Do not restart a shared browser yourself.",
    NO_WINDOW,
  );
}

async function json(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response.json();
}

const pages = async (port) => (await json(port, "/json/list")).filter((entry) => entry.type === "page");

// One DevTools command on the browser socket, always on loopback.
function command(port, socketUrl, method, params) {
  return new Promise((done, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${new URL(socketUrl).pathname}`);
    const timer = setTimeout(() => reject(new Error(`${method} did not answer`)), 10_000);
    const finish = (settle, value) => {
      clearTimeout(timer);
      socket.close();
      settle(value);
    };
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
    socket.onerror = () => finish(reject, new Error(`${method} could not connect`));
    socket.onmessage = ({ data }) => finish(done, JSON.parse(data));
  });
}

const args = process.argv.slice(2);
const temporary = args.at(-1) === "--temp-browser" && args.pop() !== undefined;
const [port, flag, wanted, ...rest] = args;
if (!/^\d+$/.test(port ?? "") || rest.length > 0 || (flag !== undefined && (flag !== "--show" || !wanted))) {
  fail("usage: agent-browser-window.mjs <port> [--show <url> [--temp-browser]]", 2);
}
if (flag && port !== SHARED_PORT && !temporary) {
  fail(`--show works on the shared agents port ${SHARED_PORT}. For your own temporary browser add --temp-browser.`, 2);
}
if (typeof WebSocket === "undefined") fail("This check needs Node 22 or newer.");

try {
  const version = await json(port, "/json/version");
  if (/HeadlessChrome/.test(`${version.Browser} ${version["User-Agent"]}`)) noWindow(port, "is headless");
  const ask = (method, params) => command(port, version.webSocketDebuggerUrl, method, params);
  const open = await pages(port);
  if (flag === undefined) {
    if (!open[0]) noWindow(port, "has no open page");
    const answer = await ask("Browser.getWindowForTarget", { targetId: open[0].id });
    if (answer.error) noWindow(port, "has no window");
    const minimized = answer.result.bounds?.windowState === "minimized" ? " It is minimized." : "";
    console.log(`WINDOW: the browser on port ${port} has a window.${minimized}`);
  } else {
    const same = open.filter((tab) => tab.url === wanted);
    if (same.length > 1)
      fail(`Two or more tabs have that address: ${same.map((tab) => tab.id).join(", ")}. Pass one id.`);
    const copied = open.find((tab) => tab.id === wanted);
    const url = copied?.url ?? wanted;
    if (!/^https?:\/\//.test(url)) fail(`Not a web address or a tab id on port ${port}.`);
    const answer = await ask("Target.createTarget", { url, newWindow: true, background: true });
    if (answer.error) fail(`The browser on port ${port} opened no window: ${answer.error.message}`);
    const { targetId } = answer.result;
    let opened;
    let title = "";
    for (let tries = 0; tries < 10 && !title; tries++) {
      if (tries) await new Promise((done) => setTimeout(done, 300));
      opened = (await pages(port)).find((tab) => tab.id === targetId);
      // Without a title, Chrome can give the address. It can hold private values.
      title = /^\S*[/?#=]\S*$/.test(opened?.title ?? "") ? "" : (opened?.title ?? "");
    }
    if (!opened) fail(`The new window closed at once. No sign-in window is open on port ${port}.`);
    const browser = String(version.Browser).split("/")[0];
    const fresh = copied ? " It is a fresh copy of that tab's address, so a half-done sign-in can start again." : "";
    console.log(
      `Opened a new window titled "${title || new URL(url).host}" in the agent browser (${browser}, port ${port}), tab ${targetId}. It did not take focus.${fresh}`,
    );
  }
} catch (error) {
  fail(`Cannot reach the browser on port ${port}: ${error.cause?.message ?? error.message}`);
}

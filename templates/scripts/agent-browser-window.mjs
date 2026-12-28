#!/usr/bin/env node
// Check the agent browser on a loopback debug port before a person or a
// screenshot depends on its window.
//
//   agent-browser-window.mjs <port>               does the browser have a window?
//   agent-browser-window.mjs <port> --show <tab>  make one tab the active tab
//
// <tab> is the exact URL or the target id of a tab that is already open. The
// script opens no tab and no app, and it talks to no other browser.
//
// Exit: 0 has a window, 3 no window (headless), 1 other failure, 2 usage.
//
// `agentbrew sync` installs this file to ~/.config/agentbrew/scripts/ from
// templates/scripts/.

const NO_WINDOW = 3;

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

async function request(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response;
}

const [port, flag, wanted, ...rest] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || rest.length > 0 || (flag !== undefined && (flag !== "--show" || !wanted))) {
  fail("usage: agent-browser-window.mjs <port> [--show <tab URL or target id>]", 2);
}

try {
  const version = await (await request(port, "/json/version")).json();
  if (/HeadlessChrome/.test(`${version.Browser} ${version["User-Agent"]}`)) {
    fail(
      `NO_WINDOW: the browser on port ${port} is headless. A person cannot sign in there. ` +
        "A shared document can stay unscrolled or blank there, so do not report it as checked. " +
        "Offer the user a headed restart. Do not restart a shared browser yourself.",
      NO_WINDOW,
    );
  }
  if (flag === undefined) {
    console.log(`WINDOW: the browser on port ${port} has a window.`);
  } else {
    const tabs = await (await request(port, "/json/list")).json();
    const tab = tabs.find((entry) => entry.type === "page" && (entry.id === wanted || entry.url === wanted));
    if (!tab) fail(`No tab with that URL or id on port ${port}.`);
    // Selects the tab inside this browser. Never use Page.bringToFront here.
    await request(port, `/json/activate/${encodeURIComponent(tab.id)}`);
    const browser = String(version.Browser).split("/")[0];
    console.log(`Tab "${tab.title}" is now the active tab of the agent browser window (${browser}, port ${port}).`);
  }
} catch (error) {
  fail(`Cannot reach the browser on port ${port}: ${error.message}`);
}

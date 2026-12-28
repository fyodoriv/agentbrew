#!/usr/bin/env node
// Check whether the agent browser on a loopback debug port has a window,
// before a person or a screenshot depends on it.
//
//   agent-browser-window.mjs <port>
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

const [port, ...rest] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || rest.length > 0) fail("usage: agent-browser-window.mjs <port>", 2);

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
  console.log(`WINDOW: the browser on port ${port} has a window.`);
} catch (error) {
  fail(`Cannot reach the browser on port ${port}: ${error.message}`);
}

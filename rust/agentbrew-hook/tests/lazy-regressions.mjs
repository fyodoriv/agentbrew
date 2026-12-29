import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const binary = resolve(process.env.STARTER ?? process.argv[2]);
const fixture = fileURLToPath(new URL("./lazy-mcp.mjs", import.meta.url));
const old = "2025-06-18";
const next = "2025-11-25";
// A first npx download can take longer than a few seconds.
const SLOW_DOWNLOAD_MS = 29000;
const STALLED_LOOKUP_TIMEOUT_MS = 45000;
// Well under the 30 second limit of the server start.
const PROMPT_STOP_MS = 2500;
const PROMPT_STOP_TIMEOUT_MS = 10000;

function session(t, stubborn = false) {
  const home = mkdtempSync(join(tmpdir(), "lazy-regression-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pid = join(home, "pid");
  async function connect(protocolVersion = old, prefix = [], cache = home, handshake = true) {
    rmSync(pid, { force: true });
    const proc = spawn(binary, ["lazy-mcp", ...prefix, process.execPath, fixture, "fake"], {
      cwd: home,
      env: {
        ...process.env,
        PATH: `${home}:${process.env.PATH}`,
        HOME: home,
        XDG_CACHE_HOME: cache,
        TOOL: "one",
        STUBBORN: stubborn ? "1" : "",
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exit = once(proc, "exit");
    t.after(() => {
      if (proc.exitCode === null) proc.kill();
      return exit;
    });
    proc.stdin.on("error", (error) => assert.equal(error.code, "EPIPE"));
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    const send = (method, id, params) =>
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, id, params })}\n`);
    async function read() {
      const line = await lines.next();
      assert(!line.done, "expected a response before EOF");
      return JSON.parse(line.value).result;
    }
    function terminate() {
      proc.kill("SIGTERM");
      return exit;
    }
    send("initialize", 1, { protocolVersion });
    if (!handshake) return { terminate };
    assert.equal((await read())?.protocolVersion, protocolVersion);
    send("notifications/initialized");
    send("tools/list", 2);
    assert.equal((await read()).tools[0].name, "one");
    function close() {
      proc.stdin.end();
      return exit;
    }
    return { read, send, close, terminate, started: existsSync(pid) };
  }
  return { connect, home, pid };
}

test("alternating protocols keep independent cached lists", async (t) => {
  const { connect } = session(t);
  for (const [version, started] of [
    [old, true],
    [next, true],
    [old, false],
    [next, false],
  ]) {
    const client = await connect(version);
    assert.equal(client.started, started);
    await client.close();
  }
});

test("EOF drains a call even during startup", async (t) => {
  const { connect } = session(t);
  await (await connect()).close();
  const client = await connect();
  client.send("tools/call", 3, { delay: 80 });
  const exit = client.close();
  assert.equal((await client.read())?.called, 3);
  await exit;
});

test("an idle notification does not wake the server", async (t) => {
  const { connect, pid } = session(t);
  await (await connect()).close();
  const client = await connect();
  client.send("notifications/roots/list_changed");
  client.send("ping", 3);
  await client.read();
  assert(!existsSync(pid));
  await client.close();
});

test("a stubborn server receives EOF and TERM before forced cleanup", { timeout: 10000 }, async (t) => {
  const { connect, home, pid } = session(t, true);
  const client = await connect();
  const server = Number(readFileSync(pid));
  const start = performance.now();
  await client.close();
  assert(existsSync(join(home, "eof")));
  assert(existsSync(join(home, "term")));
  assert(performance.now() - start >= 3900);
  assert.throws(() => process.kill(server, 0), { code: "ESRCH" });
});

test("an unusable cache still allows discovery", async (t) => {
  const { connect, home } = session(t);
  const file = join(home, "file");
  writeFileSync(file, "");
  await (await connect(old, [], file)).close();
});

async function assertPromptStop(client, pid) {
  while (!existsSync(pid) || !readFileSync(pid, "utf8")) await delay(20);
  const server = Number(readFileSync(pid));
  const start = performance.now();
  await client.terminate();
  assert(existsSync(join(dirname(pid), "child-term")), "the server child missed SIGTERM");
  assert(performance.now() - start < PROMPT_STOP_MS);
  assert.throws(() => process.kill(server, 0), { code: "ESRCH" });
}

test("TERM during a server start signals its group at once", { timeout: PROMPT_STOP_TIMEOUT_MS }, async (t) => {
  const { connect, home, pid } = session(t);
  await (await connect()).close();
  writeFileSync(join(home, "stall"), "");
  const client = await connect();
  client.send("tools/call", 3);
  await assertPromptStop(client, pid);
});

test("TERM during a cold start signals its group at once", { timeout: PROMPT_STOP_TIMEOUT_MS }, async (t) => {
  const { connect, home, pid } = session(t);
  writeFileSync(join(home, "stall"), "");
  await assertPromptStop(await connect(old, [], home, false), pid);
});

test("a stalled lookup falls back to the original command", { timeout: STALLED_LOOKUP_TIMEOUT_MS }, async (t) => {
  const { connect, home } = session(t);
  writeFileSync(
    join(home, "npx"),
    '#!/bin/sh\nif [ "$2" = "--package" ]; then exec sleep 60; fi\nshift 2\nexec "$@"\n',
    { mode: 0o700 },
  );
  const start = performance.now();
  const client = await connect(old, ["--npm-bin", "fixture", "npx", "-y", "fixture@1.0.0"]);
  assert(performance.now() - start >= SLOW_DOWNLOAD_MS);
  await client.close();
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const lines = (stream) => createInterface({ input: stream })[Symbol.asyncIterator]();
const send = (stream, data) => stream.write(`${JSON.stringify({ jsonrpc: "2.0", ...data })}\n`);
if (process.argv[2] === "descendant") {
  process.on("SIGTERM", () => {
    writeFileSync("child-term", "received");
    process.exit(0);
  });
  writeFileSync("pid", String(process.ppid));
  await delay(5000);
  process.exit(1);
} else if (process.argv[2] === "fake") {
  if (!existsSync("stall")) writeFileSync("pid", String(process.pid));
  if (process.env.STUBBORN) process.on("SIGTERM", () => writeFileSync("term", "received"));
  let ready = false;
  for await (const line of lines(process.stdin)) {
    const { method, id, params } = JSON.parse(line);
    if (method === "notifications/initialized") ready = true;
    if (id === undefined) continue;
    if (method === "initialize") {
      assert(["2025-06-18", "2025-11-25"].includes(params.protocolVersion));
      // The cwd is the scratch home of one test.
      if (existsSync("stall")) {
        // Reap the child before exiting. It publishes the server PID once ready.
        process.on("SIGTERM", () => {});
        const child = spawn(process.execPath, [process.argv[1], "descendant"], { stdio: "ignore" });
        child.on("exit", () => process.exit(0));
        await new Promise(() => {});
      }
      await delay(25);
    } else assert(ready);
    if (method === "tools/call" && params?.delay) await delay(params.delay);
    const result =
      method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} } }
        : method === "tools/list"
          ? { tools: [{ name: process.env.TOOL }] }
          : { called: id };
    send(process.stdout, { id, result });
  }
  if (process.env.STUBBORN) {
    writeFileSync("eof", "received");
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  process.exit(0);
}

if (process.argv[2] === "parent") {
  // The test driver keeps stdin open after killing this intermediate parent.
  spawn(process.argv[3], ["lazy-mcp", process.execPath, process.argv[1], "fake"], { stdio: "inherit" });
} else {
  const binary = resolve(process.argv[2]);
  const home = mkdtempSync(join(tmpdir(), "lazy-mcp-"));
  const pid = join(home, "pid");
  const timeout = setTimeout(() => {
    throw Error("starter stalled");
  }, 60000);
  function client(tool = "one", command = [process.execPath]) {
    rmSync(pid, { force: true });
    const child = spawn(binary, ["lazy-mcp", ...command, process.argv[1], "fake"], {
      cwd: home,
      env: { ...process.env, PATH: `${home}:${process.env.PATH}`, HOME: home, XDG_CACHE_HOME: home, TOOL: tool },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const output = lines(child.stdout);
    const request = (method, id, params = {}) => send(child.stdin, { method, id, params });
    const read = async () => {
      const line = await output.next();
      assert(!line.done, "starter closed stdout before replying");
      return JSON.parse(line.value);
    };
    async function discover(expected) {
      request("initialize", "i", { protocolVersion: "2025-06-18" });
      assert.equal((await read()).id, "i");
      request("notifications/initialized");
      request("tools/list", 2);
      assert.equal((await read()).result.tools[0].name, expected);
    }
    async function close(signal) {
      const done = once(child, "exit");
      if (signal) child.kill(signal);
      else child.stdin.end();
      await done;
      if (existsSync(pid)) assert.throws(() => process.kill(Number(readFileSync(pid)), 0), { code: "ESRCH" });
    }
    return { request, read, discover, close, child };
  }

  try {
    const cold = client();
    await cold.discover("one");
    assert(existsSync(pid));
    await cold.close();
    let max = 0;
    for (let i = 0; i < 100; i++) {
      const warm = client();
      await warm.discover("one");
      warm.request("ping", 3);
      assert.deepEqual((await warm.read()).result, {});
      assert(!existsSync(pid));
      if (!i) {
        const status = readFileSync(`/proc/${warm.child.pid}/status`, "utf8");
        const rss = Number(/VmRSS:\s+(\d+)/.exec(status)[1]);
        console.log("Idle RSS KiB", rss);
        assert(rss * 1024 <= 5000000);
      }
      const start = performance.now();
      warm.request("tools/call", 4);
      warm.request("tools/call", 5);
      await delay(10);
      warm.request("tools/call", 6);
      for (const id of [4, 5, 6]) assert.equal((await warm.read()).result.called, id);
      max = Math.max(max, performance.now() - start);
      await warm.close(i ? undefined : "SIGTERM");
    }
    console.log("100 first calls passed, max batch ms", max);
    assert(max < 1000);
    const changed = client("two");
    await changed.discover("one");
    changed.request("resources/list", 7);
    assert.equal((await changed.read()).method, "notifications/tools/list_changed");
    assert.equal((await changed.read()).id, 7);
    await changed.close();
    const updated = client("two");
    await updated.discover("two");
    assert(!existsSync(pid));
    await updated.close();
    const parent = spawn(process.execPath, [process.argv[1], "parent", binary], {
      cwd: home,
      env: { ...process.env, HOME: home, XDG_CACHE_HOME: home, TOOL: "two" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const replies = lines(parent.stdout);
    send(parent.stdin, { method: "initialize", id: 1, params: { protocolVersion: "2025-06-18" } });
    await replies.next();
    send(parent.stdin, { method: "notifications/initialized" });
    send(parent.stdin, { method: "tools/call", id: 2 });
    assert.equal(JSON.parse((await replies.next()).value).result.called, 2);
    const server = Number(readFileSync(pid));
    parent.kill("SIGKILL");
    assert((await replies.next()).done);
    assert.throws(() => process.kill(server, 0), { code: "ESRCH" });
    writeFileSync(
      join(home, "npx"),
      '#!/bin/sh\n[ "$2" = "--package" ] || exit 1\necho $$ > "$HOME/lookup"\necho "$HOME/fixture"\n',
      { mode: 0o700 },
    );
    writeFileSync(join(home, "fixture"), '#!/bin/sh\nexec "$@"\n', { mode: 0o700 });
    const pinned = (version) => ["--npm-bin", "fixture", "npx", "-y", `fixture@${version}`, process.execPath];
    writeFileSync(join(home, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
    const installed = client("one", pinned("1.0.0"));
    await installed.discover("one");
    assert.throws(() => process.kill(Number(readFileSync(join(home, "lookup"))), 0), { code: "ESRCH" });
    await installed.close();
    const mismatch = client("two", pinned("2.0.0"));
    mismatch.request("initialize", 9, { protocolVersion: "2025-06-18" });
    assert.match((await mismatch.read()).error.message, /install|check/i);
    rmSync(join(home, "fixture"));
    const unavailable = client("one", pinned("1.0.0"));
    await unavailable.discover("one");
    unavailable.request("tools/call", 10);
    const failure = await unavailable.read();
    assert.equal(failure.id, 10);
    assert.match(failure.error.message, /install|check/i);
    const broken = client("one", ["./missing-server"]);
    broken.request("initialize", 8);
    assert.match((await broken.read()).error.message, /install|check/i);
  } finally {
    clearTimeout(timeout);
    rmSync(home, { recursive: true, force: true });
  }
}

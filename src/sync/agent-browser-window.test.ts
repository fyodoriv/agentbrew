import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { HELPER_SCRIPT_SOURCES } from "./helper-scripts.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO_ROOT, "templates", "scripts", "agent-browser-window.mjs");
const SIGN_IN_URL = "https://login.example.com/?next=app";

// Server frames are unmasked, client frames are masked. Test messages stay small.
function frame(payload: object) {
  const data = Buffer.from(JSON.stringify(payload));
  const head = data.length < 126 ? [0x81, data.length] : [0x81, 126, data.length >> 8, data.length & 255];
  return Buffer.concat([Buffer.from(head), data]);
}

function unframe(chunk: Buffer) {
  const short = (chunk[1] ?? 0) & 127;
  const start = short === 126 ? 4 : 2;
  const length = short === 126 ? chunk.readUInt16BE(2) : short;
  const mask = chunk.subarray(start, start + 4);
  const data = chunk.subarray(start + 4, start + 4 + length).map((byte, i) => byte ^ (mask[i % 4] ?? 0));
  return JSON.parse(Buffer.from(data).toString()) as { id: number; method: string; params: Record<string, unknown> };
}

const PAGES = [
  { id: "tab-1", type: "page", url: "https://app.example.com/", title: "App" },
  { id: "tab-2", type: "page", url: SIGN_IN_URL, title: "Sign in" },
];

async function fakeBrowser(
  product: string,
  {
    pages = PAGES,
    noWindow = false,
    redirect = false,
    newTitle = "Sign in",
    closes = false,
    windowState = "normal",
  } = {},
) {
  const paths: string[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const tabs = [{ id: "worker", type: "service_worker", url: SIGN_IN_URL, title: "Worker" }, ...pages];
  const sockets: Socket[] = [];
  let port = "";
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    if (redirect) {
      response.writeHead(302, { location: "https://elsewhere.example.com/" }).end();
      return;
    }
    const body =
      request.url === "/json/version"
        ? {
            Browser: `${product}/1.0`,
            "User-Agent": `Mozilla/5.0 ${product}/1.0`,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
          }
        : tabs;
    response.end(JSON.stringify(body));
  });
  server.on("upgrade", (request, socket: Socket) => {
    sockets.push(socket);
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on("data", (chunk: Buffer) => {
      if (((chunk[0] ?? 0) & 15) !== 1) return socket.destroy();
      const { id, method, params } = unframe(chunk);
      calls.push({ method, params });
      if (method === "Target.createTarget") {
        if (!closes) tabs.push({ id: "new-tab", type: "page", url: String(params.url), title: newTitle });
        socket.write(frame({ id, result: { targetId: "new-tab" } }));
      } else if (noWindow) {
        socket.write(frame({ id, error: { message: "Browser window not found" } }));
      } else {
        socket.write(frame({ id, result: { windowId: 1, bounds: { windowState } } }));
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  port = String((server.address() as AddressInfo).port);
  return { port, paths, calls };
}

function run(args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { timeout: 15_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

describe("agent-browser-window.mjs", () => {
  it("is installed next to the other helper scripts", () => {
    expect(HELPER_SCRIPT_SOURCES["agent-browser-window.mjs"]).toBe(
      join("templates", "scripts", "agent-browser-window.mjs"),
    );
  });

  it("says that a headed browser has a window (#1526)", async () => {
    const { port, calls } = await fakeBrowser("Chrome");
    const result = await run([port]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("has a window");
    expect(calls).toEqual([{ method: "Browser.getWindowForTarget", params: { targetId: "tab-1" } }]);
  });

  it.each([
    ["no page", { pages: [] }],
    ["a page without a window", { noWindow: true }],
  ])("finds no window in a headed browser with %s (#1526)", async (_name, state) => {
    const { port } = await fakeBrowser("Chrome", state);
    const result = await run([port]);
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(/do not report it as checked/);
  });

  it("follows no redirect to another server", async () => {
    const { port, paths } = await fakeBrowser("Chrome", { redirect: true });
    const result = await run([port]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Cannot reach the browser on port ${port}`);
    expect(paths).toEqual(["/json/version"]);
  });

  it("reports a refused connection", async () => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = String((server.address() as AddressInfo).port);
    await new Promise((done) => server.close(done));
    const result = await run([port]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Cannot reach the browser on port ${port}`);
  });

  it("stops a visual check of a shared document in a headless browser (#1526)", async () => {
    const { port } = await fakeBrowser("HeadlessChrome");
    const result = await run([port]);
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(/do not report it as checked/);
    expect(result.stderr).toMatch(/Offer the user a headed restart/);
  });

  it("is named by the visual check instructions for Google Docs (#1526)", () => {
    for (const file of ["skill-plugins/workflow/markdown-for-gdoc/SKILL.md", "docs/shared-rules.md"]) {
      expect(readFileSync(join(REPO_ROOT, file), "utf-8"), file).toContain("agent-browser-window.mjs");
    }
  });

  it("opens the sign-in in its own window without focus (#1044)", async () => {
    const { port, paths, calls } = await fakeBrowser("Chrome", { pages: PAGES.slice(0, 1) });
    const result = await run([port, "--show", SIGN_IN_URL, "--temp-browser"]);
    expect(result.status).toBe(0);
    expect(calls).toEqual([
      { method: "Target.createTarget", params: { url: SIGN_IN_URL, newWindow: true, background: true } },
    ]);
    // /json/activate raises the window on macOS.
    expect(paths.filter((path) => path.startsWith("/json/activate"))).toEqual([]);
    expect(result.stdout).toContain(`window titled "Sign in"`);
    expect(result.stdout).toContain(`port ${port}`);
  });

  it("says that the window is minimized (#1526)", async () => {
    const { port } = await fakeBrowser("Chrome", { windowState: "minimized" });
    const result = await run([port]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("minimized");
  });

  it("ends with an error when the new window is gone (#1044)", async () => {
    const { port } = await fakeBrowser("Chrome", { pages: PAGES.slice(0, 1), closes: true });
    const result = await run([port, "--show", SIGN_IN_URL, "--temp-browser"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/new window closed/);
    expect(result.stderr).not.toContain("next=app");
  });

  it.each([
    "",
    "login.example.com/?next=app",
  ])("names only the host when the new window has the title %j (#1044)", async (newTitle) => {
    const { port } = await fakeBrowser("Chrome", { pages: PAGES.slice(0, 1), newTitle });
    const result = await run([port, "--show", SIGN_IN_URL, "--temp-browser"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`window titled "login.example.com"`);
    expect(result.stdout).not.toContain("next=app");
  });

  it("says that a tab id opens a fresh copy (#1044)", async () => {
    const { port } = await fakeBrowser("Chrome");
    const result = await run([port, "--show", "tab-2", "--temp-browser"]);
    expect(result.stdout).toContain("fresh copy");
    expect(result.stdout).not.toContain("next=app");
  });

  it("opens a window only on the shared agent port or a port the caller names (#1044)", async () => {
    const { port, paths, calls } = await fakeBrowser("Chrome");
    const result = await run([port, "--show", SIGN_IN_URL]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("9223");
    expect([...paths, ...calls]).toEqual([]);
  });

  it("refuses two tabs with one address and prints their ids (#1044)", async () => {
    const pages = [...PAGES, { id: "tab-3", type: "page", url: SIGN_IN_URL, title: "Sign in" }];
    const { port, calls } = await fakeBrowser("Chrome", { pages });
    const result = await run([port, "--show", SIGN_IN_URL, "--temp-browser"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("tab-2, tab-3");
    expect(calls).toEqual([]);
    expect((await run([port, "--show", "tab-3", "--temp-browser"])).status).toBe(0);
    expect(calls.at(-1)?.params.url).toBe(SIGN_IN_URL);
  });

  it("opens nothing in a headless browser or for a word that is no address (#1044)", async () => {
    const headless = await fakeBrowser("HeadlessChrome");
    expect((await run([headless.port, "--show", SIGN_IN_URL, "--temp-browser"])).status).toBe(3);
    const headed = await fakeBrowser("Chrome");
    expect((await run([headed.port, "--show", "gone", "--temp-browser"])).status).toBe(1);
    expect([...headless.calls, ...headed.calls]).toEqual([]);
  });

  it("is the step that opens a sign-in for the user (#1044)", () => {
    const rule = readFileSync(join(REPO_ROOT, "templates/rules/sso-background-work.mdc"), "utf-8");
    expect(rule).toContain('agent-browser-window.mjs "$PORT" --show');
    expect(rule).toMatch(/never in the user's own browser/i);
    expect(rule).toMatch(/window and tab/i);
  });
});

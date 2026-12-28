import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { HELPER_SCRIPT_SOURCES } from "./helper-scripts.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO_ROOT, "templates", "scripts", "agent-browser-window.mjs");
const SIGN_IN_URL = "https://login.example.com/?next=app";

async function fakeBrowser(product: string) {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    const body =
      request.url === "/json/version"
        ? { Browser: `${product}/1.0`, "User-Agent": `Mozilla/5.0 ${product}/1.0` }
        : request.url === "/json/list"
          ? [
              { id: "worker", type: "service_worker", url: SIGN_IN_URL, title: "Worker" },
              { id: "tab-1", type: "page", url: "https://app.example.com/", title: "App" },
              { id: "tab-2", type: "page", url: SIGN_IN_URL, title: "Sign in" },
            ]
          : "Target activated";
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  return { port: String((server.address() as AddressInfo).port), paths };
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
    const { port } = await fakeBrowser("Chrome");
    const result = await run([port]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("has a window");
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

  it("makes the sign-in tab active and names the window and the tab (#1044)", async () => {
    const { port, paths } = await fakeBrowser("Chrome");
    const result = await run([port, "--show", SIGN_IN_URL]);
    expect(result.status).toBe(0);
    expect(paths).toEqual(["/json/version", "/json/list", "/json/activate/tab-2"]);
    expect(result.stdout).toContain(`Tab "Sign in" is now the active tab of the agent browser window`);
    expect(result.stdout).toContain(`port ${port}`);
  });

  it("selects nothing when the browser is headless or the tab is missing (#1044)", async () => {
    const headless = await fakeBrowser("HeadlessChrome");
    expect((await run([headless.port, "--show", "tab-2"])).status).toBe(3);
    expect(headless.paths).toEqual(["/json/version"]);
    const headed = await fakeBrowser("Chrome");
    expect((await run([headed.port, "--show", "https://gone.example.com/"])).status).toBe(1);
    expect(headed.paths).toEqual(["/json/version", "/json/list"]);
  });

  it("is the step that opens a sign-in for the user (#1044)", () => {
    const rule = readFileSync(join(REPO_ROOT, "templates/rules/sso-background-work.mdc"), "utf-8");
    expect(rule).toContain('agent-browser-window.mjs "$PORT" --show');
    expect(rule).toMatch(/never in the user's own browser/i);
    expect(rule).toMatch(/window and tab/i);
  });
});

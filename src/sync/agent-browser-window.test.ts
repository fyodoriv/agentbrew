import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { HELPER_SCRIPT_SOURCES } from "./helper-scripts.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(REPO_ROOT, "templates", "scripts", "agent-browser-window.mjs");

async function fakeBrowser(product: string) {
  const server = createServer((_request, response) => {
    response.end(JSON.stringify({ Browser: `${product}/1.0`, "User-Agent": `Mozilla/5.0 ${product}/1.0` }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  return { port: String((server.address() as AddressInfo).port) };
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
});

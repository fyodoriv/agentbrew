import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentConfig } from "../types.js";
import { sweepOneJsonConfigForCatalogPins } from "./catalog-pin-sweep.js";
import { repairOneMcpConfig } from "./endpoint-repair.js";
import { reconcileIntersectionClientEntries, sweepMcpmHygiene } from "./mcpm-hygiene.js";
import { writeOpencodeProviderConfig } from "./opencode-bootstrap.js";
import { sweepOneJsonConfigForPlaywrightIsolated } from "./playwright-isolated-sweep.js";
import { sweepOneJsonConfig } from "./resilient-sweep.js";

const malformed = Buffer.from('{"a":1,}\n');
const mcpKey = "mcpServers";

function writeMalformed(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, malformed);
}

function agentWithConfig(path: string): AgentConfig {
  return { name: "claude-code", detected: true, skillsDir: join(homedir(), "skills"), mcpConfig: path };
}

it("OpenCode bootstrap preserves malformed JSON and names the file", () => {
  const path = join(homedir(), ".config", "opencode", "opencode.json");
  writeMalformed(path);

  expect.soft(() => writeOpencodeProviderConfig("test-model")).toThrow(path);
  expect(readFileSync(path)).toEqual(malformed);
});

const sweeps: Record<string, (path: string) => unknown> = {
  "resilient placeholders": (path) => sweepOneJsonConfig(path, mcpKey, false),
  "mcpm hygiene": (path) => sweepMcpmHygiene({ agentDefinitions: [agentWithConfig(path)] }),
  "catalog pinning": (path) => sweepOneJsonConfigForCatalogPins(path, mcpKey, false),
  "Playwright isolation": (path) => sweepOneJsonConfigForPlaywrightIsolated(path, mcpKey, false),
  "endpoint repair": (path) => repairOneMcpConfig(path, mcpKey, { dryRun: false, stateServerNames: new Set() }),
};

it.each(Object.entries(sweeps))("%s preserves malformed JSON and names the file", (_name, sweep) => {
  const path = join(homedir(), "mcp.json");
  writeMalformed(path);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    sweep(path);

    expect(readFileSync(path)).toEqual(malformed);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
  } finally {
    warn.mockRestore();
  }
});

it("mcpm reconciliation skips an unreadable client instead of treating it as empty", () => {
  const path = join(homedir(), "client.json");
  writeMalformed(path);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const server = { name: "sample", command: "test-command", args: [], env: {}, source: "test" };
    const agent = agentWithConfig(path);

    expect(reconcileIntersectionClientEntries([agent], [agent.name], [server], { prune: true })).toEqual(new Set());
    expect(readFileSync(path)).toEqual(malformed);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
  } finally {
    warn.mockRestore();
  }
});

/**
 * The first setup of a person who already has a server with a literal secret
 * (#3095). The generated Agentfile leaves it out, and two full syncs keep it.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// No agent CLI, `npx`, or mcpm subprocess, and no network.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const done = { status: 0, stdout: Buffer.from(""), stderr: Buffer.from(""), error: undefined, pid: 0 };
  return {
    ...actual,
    spawnSync: vi.fn((cmd: string, ...rest: unknown[]) =>
      ["claude", "npx", "mcpm"].includes(cmd) ? done : actual.spawnSync(cmd, ...(rest as [object])),
    ),
  };
});
vi.mock("./sync/mcp-delegate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sync/mcp-delegate.js")>()),
  isMcpmAvailable: vi.fn(() => false),
}));
vi.mock("./fetch-sources.js", () => ({ fetchSources: vi.fn(async () => []), isCacheFresh: vi.fn(() => true) }));
vi.mock("./sync/auto-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sync/auto-sync.js")>()),
  installAutoSync: vi.fn(async () => {}),
  isAutoSyncInstalled: vi.fn(() => true),
}));
vi.mock("./shell-hook.js", () => ({ installShellHook: vi.fn(), isShellHookInstalled: vi.fn(() => true) }));
vi.mock("./mcp/heal-cycle.js", () => ({
  runMcpHealCycle: vi.fn(async () => ({ initial: [], final: [], attempts: [] })),
}));

import { init } from "./init.js";
import { defaultState, getStatePath, loadState, saveState } from "./state.js";
import { buildSyncModules, runSyncParallel } from "./sync-runner.js";

const secret = ["made", "up", "value"].join("-");
const found = {
  command: "node",
  args: ["server.js", "--api-key", secret],
  env: { API_TOKEN: secret, MODE: "fast" },
};
/** A server from an earlier setup that no agent holds yet. */
const saved = { command: "node", args: ["other.js"], env: { OTHER_TOKEN: secret } };

function readServers(path: string): Record<string, unknown> {
  return (JSON.parse(readFileSync(path, "utf-8")) as { mcpServers: Record<string, unknown> }).mcpServers;
}

describe("first setup with servers that hold a literal secret", () => {
  it("keeps them in every agent through two full syncs (#3095)", async () => {
    const claude = join(homedir(), ".claude.json");
    const kiro = join(homedir(), ".kiro", "settings", "mcp.json");
    mkdirSync(join(homedir(), ".claude"), { recursive: true });
    mkdirSync(join(homedir(), ".kiro", "settings"), { recursive: true });
    writeFileSync(claude, JSON.stringify({ mcpServers: { "my-api": { type: "stdio", ...found } } }));
    saveState({ ...defaultState(), mcpServers: [{ name: "my-saved", ...saved, source: "user" }] });
    const output = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];

    await init({ skipInstall: true, skipSync: true });
    for (let run = 0; run < 2; run++) {
      await runSyncParallel(buildSyncModules({ quiet: true }), { installAgentfileItems: false });
    }

    for (const path of [claude, kiro]) {
      expect(readServers(path)).toMatchObject({ "my-api": found, "my-saved": saved });
    }
    const agentfile = readFileSync(join(homedir(), ".config", "agentbrew", "Agentfile.yaml"), "utf-8");
    expect(agentfile).toContain('MCP server "my-api" is not listed');
    expect(agentfile).toContain('MCP server "my-saved" is not listed');
    expect(agentfile).not.toContain(secret);
    expect(output.flatMap((spy) => spy.mock.calls.flat()).join("\n")).not.toContain(secret);
    const sources = Object.fromEntries((loadState()?.mcpServers ?? []).map((s) => [s.name, s.source]));
    expect(sources).toMatchObject({ "my-api": "discovered", "my-saved": "discovered" });
    expect(statSync(getStatePath()).mode & 0o777).toBe(0o600);
  });
});

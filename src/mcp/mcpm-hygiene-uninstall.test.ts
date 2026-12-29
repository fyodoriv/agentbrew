import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTestContext } from "../core/context.js";
import { syncMcpServers } from "../sync/mcp-sync.js";
import { AGENT_DEFINITIONS, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";

const agent = { ...AGENT_DEFINITIONS.find((def) => def.name === "claude-code")!, detected: true };

afterEach(() => vi.unstubAllEnvs());

it("prunes blocked, quarantined and HTTPS wrappers without invoking the registry command", async () => {
  const bin = join(homedir(), "record-argv");
  const calls = join(homedir(), "calls");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${calls}"\n`, { mode: 0o755 });
  writeFileSync(calls, "");
  vi.stubEnv("AGENTBREW_MCPM_BIN", bin);
  vi.stubEnv("AGENTBREW_MCPM_CONFIG_DIR", homedir());
  const names = ["ask-human", "held", "remote"];
  const definitions = Object.fromEntries(names.map((name) => [name, { name, command: "node" }]));
  writeFileSync(join(homedir(), "servers.json"), JSON.stringify(definitions));
  const wrappers = Object.fromEntries(names.map((name) => [`mcpm_${name}`, { command: "mcpm", args: ["run", name] }]));
  const path = expandHome(agent.mcpConfig!);
  writeFileSync(path, JSON.stringify({ mcpServers: wrappers }));
  const mcpServers: McpServer[] = [
    {
      name: "held",
      command: "node",
      args: [],
      env: {},
      source: "user",
      quarantine: { reason: "fixture", since: "2026-01-01T00:00:00Z" },
    },
    { name: "remote", command: "", args: [], env: {}, source: "user", url: "https://example.com/mcp" },
  ];
  const ctx = createTestContext({ agents: [agent], sources: [], catalogVersion: "0", mcpServers });
  ctx.manifest = { hashes: {}, managedMcpServers: names };
  const log = vi.spyOn(ctx.logger, "log");
  await syncMcpServers({ prune: true }, ctx);
  expect(readFileSync(calls, "utf8")).not.toMatch(/^uninstall\b/m);
  const entries = JSON.parse(readFileSync(path, "utf8")).mcpServers;
  for (const name of names) {
    expect(entries).not.toHaveProperty(`mcpm_${name}`);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`mcpm uninstall ${name}`));
  }
});

it("serializes concurrent permission removals on the same settings file", async () => {
  const path = expandHome(agent.mcpPermissionsConfig!.file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ permissions: { allow: ["Read", "mcp__alpha__*", "mcp__beta__*"] } }));
  const worker = `
    import { revokeRemovedMcpPermission } from "./src/sync/mcp-sync.ts";
    const state = { agents: [{ name: "claude-code", detected: true }] };
    process.once("message", name => {
      revokeRemovedMcpPermission(state, name, { warn: message => { throw new Error(message); } });
      process.disconnect();
    });
    process.send("ready");
  `;
  const workers = ["alpha", "beta"].map((name) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", worker], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { HOME: homedir(), PATH: process.env.PATH, AGENTBREW_EVENTS: "0" },
    });
    const done = once(child, "exit");
    const ready = Promise.race([
      once(child, "message"),
      done.then(() => {
        throw new Error("worker exited before ready");
      }),
    ]);
    return { child, name, ready, done };
  });
  try {
    await Promise.all(workers.map(({ ready }) => ready));
    for (const { child, name } of workers) child.send(name);
    for (const { done } of workers) expect((await done)[0]).toBe(0);
    expect(existsSync(`${path}.agentbrew.lock`)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).permissions.allow).toEqual(["Read"]);
  } finally {
    for (const { child } of workers) if (child.exitCode === null) child.kill();
  }
}, 60000);

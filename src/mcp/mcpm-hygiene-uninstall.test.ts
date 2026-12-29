import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createTestContext } from "../core/context.js";
import { tryLockPluginDescriptor } from "../plugins/file-descriptor-lock.js";
import { syncMcpServers } from "../sync/mcp-sync.js";
import { AGENT_DEFINITIONS, type McpServer } from "../types.js";
import { expandHome } from "../utils.js";

const agent = { ...AGENT_DEFINITIONS.find((def) => def.name === "claude-code")!, detected: true };
/** Two child processes load TypeScript before they wait for the lock. */
const PERMISSION_LOCK_TIMEOUT_MS = 60_000;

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

async function exercisePermissionLock(names: string[], before: string[], expected: string[]) {
  const path = expandHome(agent.mcpPermissionsConfig!.file);
  mkdirSync(dirname(path), { recursive: true });
  const save = (allow: string[]) => writeFileSync(path, JSON.stringify({ permissions: { allow } }));
  save(before);
  const worker = `
    import processes from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { revokeRemovedMcpPermission, syncMcpPermissions } from "./src/sync/mcp-sync.ts";
    const spawn = processes.spawnSync;
    let reported = false;
    // Report contention only after the real kernel lock refused this writer.
    processes.spawnSync = (...args) => {
      const result = spawn(...args);
      if (!reported && result.status === 75) {
        reported = true;
        process.send("busy");
      }
      return result;
    };
    syncBuiltinESMExports();
    process.once("message", ({name, path}) => {
      if (name === "sync") syncMcpPermissions(path, [{name: "gamma"}]);
      else revokeRemovedMcpPermission({ agents: [{ name: "claude-code", detected: true }] }, name,
        { warn: message => { throw new Error(message); } });
      process.disconnect();
    });
    process.send("ready");
  `;
  const workers = names.map((name) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", worker], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { HOME: homedir(), PATH: process.env.PATH, AGENTBREW_EVENTS: "0" },
    });
    const done = once(child, "exit");
    const signal = async (expected: string) => {
      const [value] = await Promise.race([once(child, "message"), done]);
      expect(value).toBe(expected);
    };
    return { child, name, ready: signal("ready"), signal, done };
  });
  try {
    await Promise.all(workers.map(({ ready }) => ready));
    const fd = openSync(`${path}.agentbrew.lock`, "a+");
    try {
      expect(tryLockPluginDescriptor(fd)).toBe("locked");
      await Promise.all(
        workers.map(({ child, name, signal }) => {
          const waiting = signal("busy");
          child.send({ name, path });
          return waiting;
        }),
      );
      expect(JSON.parse(readFileSync(path, "utf8")).permissions.allow).toEqual(before);
      save([...before, "Read"]);
    } finally {
      closeSync(fd);
    }
    for (const { done } of workers) expect((await done)[0]).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).permissions.allow).toEqual(expected);
  } finally {
    for (const { child } of workers) if (child.exitCode === null) child.kill();
  }
}

it(
  "serializes concurrent permission removals on the same settings file",
  async () => {
    await exercisePermissionLock(["alpha", "beta"], ["mcp__alpha__*", "mcp__beta__*"], ["Read"]);
  },
  PERMISSION_LOCK_TIMEOUT_MS,
);

it(
  "makes syncMcpPermissions wait before reading and adding a grant",
  async () => {
    await exercisePermissionLock(["sync"], [], ["Read", "mcp__gamma__*"]);
  },
  PERMISSION_LOCK_TIMEOUT_MS,
);

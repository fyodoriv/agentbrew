import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION, createStateManager, type StateIO } from "../core/state-manager.js";
import type { AgentBrewState } from "../types.js";

const worker = fileURLToPath(new URL("./targeted-refresh-state-fixture.ts", import.meta.url));
const workerArgs = ["--import", import.meta.resolve("tsx")];
const workerLimit = 8_000;
const STATE_CASE_TIMEOUT_MS = 45_000;

function refreshHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ab-skill-refresh-")));
  const config = join(home, ".config", "agentbrew");
  const installed = join(config, "installed-skills");
  const source = join(home, "origin");
  const target = join(installed, "sample");
  const link = join(home, "agent-link");
  const state = join(config, "state.yaml");
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin:/bin",
    AGENTBREW_EVENTS: "0",
    DO_NOT_TRACK: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args], {
      cwd: source,
      env,
      encoding: "utf8",
      timeout: 5000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const write = (root: string, name: string, value: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "SKILL.md"), value);
  };
  for (const root of [source, installed]) {
    write(root, "sample", "old");
    write(root, "other", "kept");
  }
  symlinkSync(target, link);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "before");
  const owner = {
    type: "local",
    url: source,
    commitSha: git("rev-parse", "HEAD"),
    skillsInstalled: ["sample", "other"],
    availableItems: [],
    addedAt: "2026-01-01",
  };
  const seed = (sources = [owner]) =>
    writeFileSync(state, JSON.stringify({ schemaVersion: 1, agents: [], catalogVersion: "0.1.0", sources }));
  seed();
  write(source, "sample", "new");
  write(source, "other", "unrequested");
  git("commit", "-qam", "after");
  const digest = () => {
    const hash = createHash("sha256").update(readFileSync(state));
    for (const entry of readdirSync(installed, { recursive: true, encoding: "utf8" }).sort()) {
      if (entry.split("/")[0] === "sample") continue;
      const path = join(installed, entry);
      hash.update(entry).update(String(statSync(path).ino));
      if (statSync(path).isFile()) hash.update(readFileSync(path));
    }
    return hash.digest("hex");
  };
  const run = (...args: string[]) => {
    const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
    const before = digest();
    const result = spawnSync(process.execPath, [...workerArgs, cli, "install", "sample", "--refresh", ...args], {
      cwd: home,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    expect(result.error).toBeUndefined();
    expect(digest()).toBe(before);
    expect(realpathSync(link)).toBe(target);
    return { ...result, content: readFileSync(join(link, "SKILL.md"), "utf8") };
  };
  return { home, config, source, target, run, seed, owner, write, git };
}

describe("install sample --refresh", () => {
  it(
    "updates only the named skill through an existing agent link",
    () => {
      const f = refreshHome();
      try {
        const result = f.run();
        expect(result.content, result.stderr).toBe("new");
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("1 updated");
        expect(f.run().stdout).toContain("unchanged");
      } finally {
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    STATE_CASE_TIMEOUT_MS,
  );
});

async function observeDiskWrites(overlap: boolean) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ab-state-writers-")));
  const options = { cwd: home, env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin", AGENTBREW_EVENTS: "0" } };
  const run = (role: "seed" | "server" | "read"): string => {
    const result = spawnSync(process.execPath, [...workerArgs, worker, role, home], {
      ...options,
      encoding: "utf8",
      maxBuffer: 8_192,
      timeout: workerLimit,
    });
    expect(result.error === undefined, `state worker did not complete: ${role}`).toBe(true);
    expect(result.status, `state worker: ${role}`).toBe(0);
    return result.stdout;
  };

  try {
    run("seed");
    const first = fork(worker, ["catalog", home], {
      ...options,
      execArgv: workerArgs,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      timeout: 12_000,
    });
    const exited = once(first, "exit");
    try {
      const [phase] = await once(first, "message", { signal: AbortSignal.timeout(workerLimit) });
      expect(phase).toBe("loaded");
      if (overlap) expect(JSON.parse(run("server"))).toEqual({ catalog: "before", servers: ["fixture"] });
      first.send("save");
      expect(await exited).toEqual([0, null]);
      if (!overlap) expect(JSON.parse(run("server"))).toEqual({ catalog: "first-edit", servers: ["fixture"] });
      const statePath = join(home, ".config", "agentbrew", "state.yaml");
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(`${statePath}.bak`).mode & 0o777).toBe(0o600);
      return JSON.parse(run("read"));
    } finally {
      if (first.connected) first.disconnect();
      await exited;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function sharedStore() {
  let state = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    agents: [],
    sources: [],
    mcpServers: [],
    catalogVersion: "before",
  } as AgentBrewState;
  const io: StateIO = {
    read: () => structuredClone(state),
    write: (value) => {
      state = structuredClone(value);
    },
  };
  return { io, read: () => structuredClone(state) };
}

describe("targeted skill refresh state baseline", () => {
  it(
    "loses one server edit when state-file writes overlap",
    async () => {
      expect(await observeDiskWrites(true)).toEqual({
        current: { catalog: "first-edit", servers: [] },
        backup: { catalog: "before", servers: ["fixture"] },
      });
    },
    STATE_CASE_TIMEOUT_MS,
  );

  it(
    "retains both edits when state-file writes run in sequence",
    async () => {
      expect(await observeDiskWrites(false)).toEqual({
        current: { catalog: "first-edit", servers: ["fixture"] },
        backup: { catalog: "first-edit", servers: [] },
      });
    },
    STATE_CASE_TIMEOUT_MS,
  );

  it("shows overlapping reloads still lose an unrelated edit", () => {
    const overlapping = sharedStore();
    const first = createStateManager(overlapping.io);
    const second = createStateManager(overlapping.io);
    first.invalidate();
    const a = first.load()!;
    second.invalidate();
    const b = second.load()!;
    expect(a).not.toBe(b);
    expect(a.catalogVersion).toBe("before");
    expect(b.catalogVersion).toBe("before");
    expect(a.mcpServers).toEqual([]);
    expect(b.mcpServers).toEqual([]);
    if (!b.mcpServers) throw new Error("fixture server list missing");
    b.mcpServers.push({ name: "fixture", command: "fixture", args: [], env: {}, source: "fixture" });
    second.save(b);
    expect(overlapping.read().mcpServers?.map((server) => server.name)).toEqual(["fixture"]);
    a.catalogVersion = "first-edit";
    first.save(a);
    expect(overlapping.read().catalogVersion).toBe("first-edit");
    expect(overlapping.read().mcpServers).toEqual([]);

    const serial = sharedStore();
    const left = createStateManager(serial.io);
    const right = createStateManager(serial.io);
    left.invalidate();
    const leftState = left.load()!;
    leftState.catalogVersion = "first-edit";
    left.save(leftState);
    right.invalidate();
    const rightState = right.load()!;
    expect(rightState).not.toBe(leftState);
    expect(rightState.catalogVersion).toBe("first-edit");
    expect(rightState.mcpServers).toEqual([]);
    if (!rightState.mcpServers) throw new Error("fixture server list missing");
    rightState.mcpServers.push({ name: "fixture", command: "fixture", args: [], env: {}, source: "fixture" });
    right.save(rightState);
    expect(serial.read().catalogVersion).toBe("first-edit");
    expect(serial.read().mcpServers?.map((server) => server.name)).toEqual(["fixture"]);
  });

  it("shows stale manager writes and a reload control", () => {
    const stale = sharedStore();
    const first = createStateManager(stale.io);
    const second = createStateManager(stale.io);
    const a = first.load()!;
    const b = second.load()!;
    expect(a).not.toBe(b);
    expect(a.catalogVersion).toBe("before");
    expect(b.catalogVersion).toBe("before");
    a.catalogVersion = "first-edit";
    first.save(a);
    expect(stale.read().catalogVersion).toBe("first-edit");
    if (!b.mcpServers) throw new Error("fixture server list missing");
    b.mcpServers.push({ name: "fixture", command: "fixture", args: [], env: {}, source: "fixture" });
    second.save(b);
    expect(stale.read().catalogVersion).toBe("before");
    expect(stale.read().mcpServers?.map((server) => server.name)).toEqual(["fixture"]);

    const serial = sharedStore();
    const left = createStateManager(serial.io);
    const right = createStateManager(serial.io);
    const leftState = left.load()!;
    const rightStale = right.load()!;
    expect(leftState).not.toBe(rightStale);
    leftState.catalogVersion = "first-edit";
    left.save(leftState);
    expect(serial.read().catalogVersion).toBe("first-edit");
    right.invalidate();
    const fresh = right.load()!;
    expect(fresh).not.toBe(rightStale);
    expect(fresh.catalogVersion).toBe("first-edit");
    if (!fresh.mcpServers) throw new Error("fixture server list missing");
    fresh.mcpServers.push({ name: "fixture", command: "fixture", args: [], env: {}, source: "fixture" });
    right.save(fresh);
    expect(serial.read().catalogVersion).toBe("first-edit");
    expect(serial.read().mcpServers?.map((server) => server.name)).toEqual(["fixture"]);
  });
});

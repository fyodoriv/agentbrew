import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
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
/** A recovery case runs the command three times. */
const RECOVERY_CASE_TIMEOUT_MS = 60_000;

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
    // Git's own background clean-up after a commit makes and removes a lock file while `digest` reads the folder (#3219).
    const config = ["user.name=Fixture", "user.email=fixture@example.com", "maintenance.auto=false"];
    const result = spawnSync("git", [...config.flatMap((entry) => ["-c", entry]), ...args], {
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
    for (const entry of readdirSync(home).filter((name) => name === "origin")) {
      const root = join(home, entry);
      for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
        const path = join(root, file);
        if (statSync(path).isFile()) hash.update(file).update(readFileSync(path));
      }
    }
    for (const entry of readdirSync(installed, { recursive: true, encoding: "utf8" }).sort()) {
      if (entry.split("/")[0] === "sample") continue;
      const path = join(installed, entry);
      hash.update(entry).update(String(statSync(path).ino));
      if (statSync(path).isFile()) hash.update(readFileSync(path));
    }
    return hash.digest("hex");
  };
  const command = (...args: string[]) => {
    const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
    return spawnSync(process.execPath, [...workerArgs, cli, ...args], {
      cwd: home,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
  };
  const run = (...args: string[]) => {
    const before = digest();
    const flags = args.length ? args : ["--refresh"];
    const result = command("install", "sample", ...flags);
    expect(result.error).toBeUndefined();
    expect(digest()).toBe(before);
    expect(realpathSync(link)).toBe(realpathSync(target));
    return { ...result, content: readFileSync(join(link, "SKILL.md"), "utf8") };
  };
  return { home, config, source, target, state, run, seed, owner, write, git, command };
}

describe("install sample --refresh", () => {
  it.each(["advanced source", "Finder metadata", "linked config"])(
    "refreshes with %s",
    (scenario) => {
      const f = refreshHome();
      try {
        if (scenario === "advanced source") f.seed([{ ...f.owner, commitSha: f.git("rev-parse", "HEAD") }]);
        if (scenario === "Finder metadata") writeFileSync(join(f.target, ".DS_Store"), "metadata");
        if (scenario === "linked config") {
          const dir = join(f.home, "managed");
          renameSync(f.config, dir);
          symlinkSync(dir, f.config);
        }
        const result = f.run();
        expect(result.content, result.stderr).toBe("new");
        expect(result.status).toBe(0);
      } finally {
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    STATE_CASE_TIMEOUT_MS,
  );
  it(
    "reports a linked skill directory explicitly",
    () => {
      const f = refreshHome();
      try {
        const dir = join(f.home, "original");
        renameSync(f.target, dir);
        symlinkSync(dir, f.target);
        const result = f.run();
        expect(result.stderr).toMatch(/symbolic link/);
        expect(result.content).toBe("old");
      } finally {
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    STATE_CASE_TIMEOUT_MS,
  );
  it.each(["skill-writer.lock", "refresh-pending", "mode 0775"])(
    "ordinary sync deploys with %s",
    (condition) => {
      const f = refreshHome();
      try {
        const skillsDir = join(f.home, ".kiro", "skills");
        mkdirSync(skillsDir, { recursive: true });
        const fixture = join(f.home, "fixtures");
        f.write(fixture, "example-skill", "---\nname: example-skill\ndescription: Example skill\n---\ncontent");
        writeFileSync(
          f.state,
          JSON.stringify({
            schemaVersion: 1,
            catalogVersion: "0.1.0",
            agents: [{ name: "kiro", detected: true, skillsDir }],
            skillSourceDirs: [{ label: "fixture", path: fixture }],
          }),
        );
        if (condition === "mode 0775") chmodSync(f.config, 0o775);
        else mkdirSync(join(f.config, condition), { mode: 0o700 });
        const result = f.command("sync", "--only", "skills", "--sequential", "--no-recommended");
        expect(result.status, result.stderr).toBe(0);
        expect(realpathSync(join(skillsDir, "example-skill"))).toBe(join(fixture, "example-skill"));
        const warnings = result.stderr.split("\n").filter((line) => line.includes("--recover-refresh"));
        expect(warnings).toHaveLength(condition === "refresh-pending" ? 1 : 0);
        if (condition !== "mode 0775") expect(readdirSync(f.config)).toContain(condition);
      } finally {
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    STATE_CASE_TIMEOUT_MS,
  );
  it.each(["before", "after", "edited"])(
    "checks both trees on recovery %s exchange",
    (phase) => {
      const f = refreshHome();
      try {
        expect(f.run().status).toBe(0);
        const backup = readdirSync(f.config).find((name) => name.startsWith("refresh-backup-"));
        if (!backup) throw new Error("Missing saved copy");
        const pending = join(f.config, "refresh-pending");
        renameSync(join(f.config, backup), pending);
        if (phase === "before") {
          renameSync(f.target, join(f.home, "new"));
          renameSync(join(pending, "copy"), f.target);
          renameSync(join(f.home, "new"), join(pending, "copy"));
        }
        if (phase === "edited") writeFileSync(join(f.target, "SKILL.md"), "mine");
        expect(f.run().stderr).toContain("--recover-refresh");
        const result = f.run("--recover-refresh");
        expect(result.status).toBe(phase === "edited" ? 1 : 0);
        expect(result.content).toBe(phase === "before" ? "old" : phase === "edited" ? "mine" : "new");
        if (phase !== "edited") expect(f.run().content).toBe("new");
        else expect(readdirSync(f.config)).toContain("refresh-pending");
      } finally {
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    RECOVERY_CASE_TIMEOUT_MS,
  );
  it(
    "reports the full path of a busy refresh lock",
    () => {
      const f = refreshHome();
      try {
        mkdirSync(join(f.config, "skill-writer.lock"), { mode: 0o700 });
        const result = f.run();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("retry");
        expect(result.stderr).toContain(join(f.config, "skill-writer.lock"));
        expect(result.content).toBe("old");
        expect(readdirSync(f.config)).not.toContain("refresh-pending");
      } finally {
        expect(readdirSync(f.config)).toContain("skill-writer.lock");
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    STATE_CASE_TIMEOUT_MS,
  );
  it(
    "names the config folder and the repair when others can write to it",
    () => {
      const f = refreshHome();
      try {
        chmodSync(f.config, 0o775);
        const result = f.run();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`chmod g-w,o-w '${f.config}'`);
        expect(result.content).toBe("old");
        expect(readdirSync(f.config)).not.toContain("skill-writer.lock");
      } finally {
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    STATE_CASE_TIMEOUT_MS,
  );
  it.each(["ambiguous", "alias", "missing", "edited", "dirty", "offline", "interrupted", "duplicate path"])(
    "refuses %s and retains the installed bytes",
    (fault) => {
      const f = refreshHome();
      try {
        if (fault === "ambiguous") f.seed([f.owner, { ...f.owner, url: join(f.home, "other") }]);
        if (fault === "alias") f.seed([f.owner, { ...f.owner, skillsInstalled: ["Sample"] }]);
        if (fault === "missing") f.seed([]);
        if (fault === "edited") writeFileSync(join(f.target, "SKILL.md"), "mine");
        if (fault === "dirty") f.write(f.source, "sample", "pending");
        if (fault === "offline") rmSync(f.source, { recursive: true });
        if (fault === "interrupted") mkdirSync(join(f.config, "refresh-pending"), { mode: 0o700 });
        if (fault === "duplicate path") {
          f.write(join(f.source, "nested"), "sample", "duplicate");
          f.git("add", ".");
          f.git("commit", "-qm", "duplicate");
        }
        const result = f.run();
        expect(result.status).toBe(1);
        expect(result.content).toBe(fault === "edited" ? "mine" : "old");
        expect(result.stderr.trim().split("\n")).toHaveLength(1);
        expect(result.stderr).toMatch(/check|recover|restore|resolve|retry/i);
        expect(result.stderr).not.toContain(f.home);
      } finally {
        rmSync(f.home, { recursive: true, force: true });
      }
    },
    STATE_CASE_TIMEOUT_MS,
  );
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
        f.write(f.source, "sample", "third");
        f.git("commit", "-qam", "third");
        expect(f.run().content).toBe("third");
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
    "retains both edits when state-file writes overlap",
    async () => {
      expect(await observeDiskWrites(true)).toEqual({
        current: { catalog: "first-edit", servers: ["fixture"] },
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

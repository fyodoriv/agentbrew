import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rollbackAgentConfigs, snapshotAgentConfigs } from "./ops.js";
import { BACKUPS_DIR } from "./paths.js";
import { AGENT_DEFINITIONS } from "./types.js";
import { expandHome } from "./utils.js";

const backupDir = expandHome(BACKUPS_DIR);
const configFiles = [
  ".claude.json",
  ".claude/CLAUDE.md",
  ".claude/settings.json",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".codex/agents/reviewer.toml",
  ".gemini/commands/review.toml",
  ".firebender/commands/review-ai-rules.mdc",
  ".claude/commands/review__deep.md",
  ".claude/fixture-model.json",
  ".claude/fixture-permissions.json",
  ".config/agentbrew/AGENTS.md",
  ".config/agentbrew/shared-rules.md",
  ".config/agentbrew/commands/hello.md",
  ".config/agentbrew/agents/helper.md",
  "Library/Application Support/orca/codex-accounts/fixture__account/home/config.toml",
  "Library/Application Support/orca/codex-accounts/fixture__account/home/AGENTS.md",
];

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeConfig(path: string, content: string | Buffer): void {
  write(join(homedir(), path), content);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(backupDir, { recursive: true, force: true });
  for (const path of configFiles) rmSync(join(homedir(), path), { force: true, recursive: true });
  rmSync(join(homedir(), ".claude/commands/review/deep.md"), { force: true });
});

describe("external config snapshots", () => {
  let scratch: string;
  let claudeRoot: string;
  let xdgRoot: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "agentbrew-external-config-"));
    claudeRoot = join(scratch, "claude config");
    xdgRoot = join(scratch, "xdg config");
    vi.stubEnv("CLAUDE_CONFIG_DIR", claudeRoot);
    vi.stubEnv("XDG_CONFIG_HOME", xdgRoot);
  });

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  async function loadOps() {
    vi.resetModules();
    return import("./ops.js");
  }

  it.each([false, true])("restores external config bytes (with home config: %s)", async (withHome) => {
    const ops = await loadOps();
    const files = [
      join(claudeRoot, "settings.json"),
      join(claudeRoot, "commands", "review__deep.md"),
      join(claudeRoot, "agents", "reviewer.md"),
      join(xdgRoot, "copilot", "AGENTS.md"),
    ];
    if (withHome) files.push(join(homedir(), ".codex/config.toml"));
    const original = files.map((_, index) => Buffer.from(`before ${index}\r\n`));
    for (const [index, file] of files.entries()) write(file, original[index]);
    expect(ops.snapshotAgentConfigs()).toBeDefined();
    rmSync(claudeRoot, { recursive: true });
    for (const file of files.filter((file) => !file.startsWith(claudeRoot))) write(file, "after");

    expect(await ops.rollbackAgentConfigs()).toBe(true);
    expect(files.map((file) => readFileSync(file))).toEqual(original);
  });

  it("rejects an external snapshot file that does not match a declared config target", async () => {
    const ops = await loadOps();
    const settings = join(claudeRoot, "settings.json");
    const undeclared = join(claudeRoot, "notes.json");
    write(settings, "before");
    write(undeclared, "keep");
    const snapshot = ops.snapshotAgentConfigs()!;
    write(join(snapshot, "external", relative("/", undeclared)), "unsafe");
    write(settings, "after");

    expect(await ops.rollbackAgentConfigs()).toBe(false);
    expect(readFileSync(settings, "utf8")).toBe("before");
    expect(readFileSync(undeclared, "utf8")).toBe("keep");
  });

  it("rejects a saved destination when its config override changes", async () => {
    const ops = await loadOps();
    const settings = join(claudeRoot, "settings.json");
    write(settings, "before");
    expect(ops.snapshotAgentConfigs()).toBeDefined();
    write(settings, "after");
    const newRoot = join(scratch, "new config");
    vi.stubEnv("CLAUDE_CONFIG_DIR", newRoot);

    expect(await (await loadOps()).rollbackAgentConfigs()).toBe(false);
    expect(readFileSync(settings, "utf8")).toBe("after");
    expect(existsSync(newRoot)).toBe(false);
  });

  it("rejects a link from a declared external target to an undeclared file", async () => {
    const ops = await loadOps();
    const settings = join(claudeRoot, "settings.json");
    const undeclared = join(claudeRoot, "notes.json");
    write(settings, "before");
    expect(ops.snapshotAgentConfigs()).toBeDefined();
    rmSync(settings);
    write(undeclared, "keep");
    symlinkSync(undeclared, settings);

    expect(await ops.rollbackAgentConfigs()).toBe(false);
    expect(readFileSync(undeclared, "utf8")).toBe("keep");
  });

  it("restores a hard-linked config without changing the other file", async () => {
    const ops = await loadOps();
    const settings = join(claudeRoot, "settings.json");
    const undeclared = join(scratch, "notes.json");
    write(settings, "before");
    expect(ops.snapshotAgentConfigs()).toBeDefined();
    rmSync(settings);
    write(undeclared, "keep");
    linkSync(undeclared, settings);

    expect(await ops.rollbackAgentConfigs()).toBe(true);
    expect(readFileSync(settings, "utf8")).toBe("before");
    expect(readFileSync(undeclared, "utf8")).toBe("keep");
  });

  it("rejects a home snapshot path that redirects through a directory link", async () => {
    const snapshot = join(backupDir, "config-snapshot-2020-01-01-tree");
    const undeclared = join(scratch, "settings.json");
    write(join(snapshot, ".claude", "settings.json"), "unsafe");
    write(undeclared, "keep");
    const claudeDir = join(homedir(), ".claude");
    rmSync(claudeDir, { recursive: true, force: true });
    symlinkSync(scratch, claudeDir);
    try {
      expect(await rollbackAgentConfigs()).toBe(false);
      expect(readFileSync(undeclared, "utf8")).toBe("keep");
    } finally {
      rmSync(claudeDir);
    }
  });
});

describe("snapshotAgentConfigs", () => {
  it("returns undefined when no config paths exist", () => {
    expect(snapshotAgentConfigs()).toBeUndefined();
  });

  it("warns once per unreadable personal definition and saves required configs", () => {
    const personal = [".claude/commands/mine.md", ".codex/agents/local.toml"];
    writeConfig(".codex/config.toml", "before");
    for (const path of personal) {
      writeConfig(path, "personal");
      chmodSync(join(homedir(), path), 0o200);
    }
    try {
      const snapshot = snapshotAgentConfigs()!;
      expect(readFileSync(join(snapshot, ".codex/config.toml"), "utf-8")).toBe("before");
      expect(console.warn).toHaveBeenCalledTimes(personal.length);
      for (const path of personal) {
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(path));
        expect(existsSync(join(snapshot, path))).toBe(false);
      }
    } finally {
      for (const path of personal) rmSync(join(homedir(), path), { force: true });
    }
  });

  it("snapshots and restores config targets byte-for-byte, including names containing __", async () => {
    const claude = AGENT_DEFINITIONS.find(({ name }) => name === "claude-code")!;
    // Production Claude shares these settings with hooks. Separate them to prove each field is collected.
    vi.spyOn(claude, "modelConfig", "get").mockReturnValue({
      ...claude.modelConfig!,
      file: "~/.claude/fixture-model.json",
    });
    vi.spyOn(claude, "mcpPermissionsConfig", "get").mockReturnValue({
      file: "~/.claude/fixture-permissions.json",
    });

    const original = configFiles.map((path) => Buffer.from(`before ${path}\r\n`));
    for (const [index, path] of configFiles.entries()) writeConfig(path, original[index]);

    expect(snapshotAgentConfigs()).toBeDefined();
    for (const path of configFiles) writeConfig(path, "after");
    rmSync(join(homedir(), ".codex/hooks.json"));

    expect(await rollbackAgentConfigs()).toBe(true);

    const restored = configFiles.map((path) => {
      const file = join(homedir(), path);
      return existsSync(file) ? readFileSync(file) : undefined;
    });
    expect(configFiles.filter((_, index) => !restored[index]?.equals(original[index]))).toEqual([]);
    expect(existsSync(join(homedir(), ".claude/commands/review/deep.md"))).toBe(false);
  });

  it("retains the latest snapshots across both formats", () => {
    for (let day = 1; day <= 10; day++) {
      const snapshot = `config-snapshot-2020-01-${String(day).padStart(2, "0")}`;
      write(join(backupDir, snapshot, ".claude__CLAUDE.md"), "old");
    }
    writeConfig(".claude/CLAUDE.md", "new");
    const snapshot = snapshotAgentConfigs()!;

    expect(existsSync(snapshot)).toBe(true);
    expect(readdirSync(backupDir)).toHaveLength(10);
    expect(existsSync(join(backupDir, "config-snapshot-2020-01-01"))).toBe(false);
  });
});

describe("rollbackAgentConfigs", () => {
  it.each([false, true])("reports failure with no snapshot (backup dir exists: %s)", async (backupDirExists) => {
    if (backupDirExists) mkdirSync(backupDir, { recursive: true });

    expect(await rollbackAgentConfigs()).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("No config snapshots"));
  });

  it("ignores snapshots that have not been published", async () => {
    write(join(backupDir, ".config-snapshot-fixture", ".claude", "CLAUDE.md"), "staged");

    expect(await rollbackAgentConfigs()).toBe(false);
    expect(existsSync(join(homedir(), ".claude/CLAUDE.md"))).toBe(false);
  });

  it("restores the latest legacy flat snapshot", async () => {
    write(join(backupDir, "config-snapshot-2020-01-01", ".claude__CLAUDE.md"), "older");
    write(join(backupDir, "config-snapshot-2020-01-02", ".claude__CLAUDE.md"), "latest");

    expect(await rollbackAgentConfigs()).toBe(true);

    expect(readFileSync(join(homedir(), ".claude/CLAUDE.md"), "utf-8")).toBe("latest");
  });

  it("reports an individual restore failure and restores the remaining files", async () => {
    const snapshot = join(backupDir, "config-snapshot-2020-01-01");
    write(join(snapshot, ".claude__CLAUDE.md"), "before");
    write(join(snapshot, ".claude__settings.json"), "before");
    mkdirSync(join(homedir(), ".claude/CLAUDE.md"), { recursive: true });

    expect(await rollbackAgentConfigs()).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Failed to restore"));
    expect(readFileSync(join(homedir(), ".claude/settings.json"), "utf-8")).toBe("before");
  });
});

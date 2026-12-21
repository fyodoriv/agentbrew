import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
  rmSync(backupDir, { recursive: true, force: true });
  for (const path of configFiles) rmSync(join(homedir(), path), { force: true, recursive: true });
  rmSync(join(homedir(), ".claude/commands/review/deep.md"), { force: true });
});

describe("snapshotAgentConfigs", () => {
  it("returns undefined when no config paths exist", () => {
    expect(snapshotAgentConfigs()).toBeUndefined();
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

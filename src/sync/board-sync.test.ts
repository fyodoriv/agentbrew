import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContext } from "../core/context.js";
import { setSetting } from "../settings.js";
import { defaultState, saveState } from "../state.js";
import type { AgentBrewState } from "../types.js";
import { privateFolders, syncAgentBoard } from "./board-sync.js";
import { syncHooks } from "./hooks-sync.js";

const lines: string[] = [];
const log = { log: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) };
const sync = (state: Partial<AgentBrewState>, dryRun = false) =>
  syncAgentBoard({ state: state as AgentBrewState, dryRun, log });
const file = (path: string) => join(homedir(), path);

describe("syncAgentBoard", () => {
  beforeEach(() => {
    lines.length = 0;
    vi.stubEnv("AGENTBREW_NO_AGENT_BOARD", "");
    // A source that is not the pinned file: nothing is downloaded and nothing loads.
    writeFileSync(file("not-pinned"), "nope");
    vi.stubEnv("AGENT_BOARD_PINNED_FILE", file("not-pinned"));
    mkdirSync(file(".claude"), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const path of [".claude", ".codex", ".local", ".config/agentbrew", ".agent-board"]) {
      rmSync(file(path), { recursive: true, force: true });
    }
  });

  it("installs the command by default and warns once when the file is wrong", () => {
    sync({});
    expect(existsSync(file(".local/bin/agent-board"))).toBe(true);
    expect(lines.join("\n")).toContain("agent board was not turned on");
    expect(existsSync(file(".claude/settings.json"))).toBe(false);
  });

  it("installs nothing when the setting is off from the start", () => {
    sync({ agentBoard: "off", agentBoardPrivateDirs: "~/a" });
    expect(lines).toEqual([]);
    expect(existsSync(file(".local/bin/agent-board"))).toBe(false);
    expect(existsSync(file(".config/agentbrew/agent-board"))).toBe(false);
  });

  it("records board shutdown even when every hook target is excluded", async () => {
    const board = file(".config/agentbrew/agent-board");
    mkdirSync(board, { recursive: true });
    const trial = join(board, "state.json");
    writeFileSync(trial, JSON.stringify({ startedAt: "2026-01-01T00:00:00Z" }));
    mkdirSync(file(".codex"), { recursive: true });
    const paths = [file(".claude/settings.json"), file(".codex/hooks.json")];
    const settings =
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"agent-board/trial.py hook"}]}]}}';
    for (const path of paths) writeFileSync(path, settings);
    const agents = ["claude-code", "codex"].map((name) => ({
      name,
      detected: false,
      excludedByAgentfiles: ["Agentfile.yaml"],
    }));
    saveState({ ...defaultState(), agents, agentBoard: "off" } as AgentBrewState);
    await syncHooks({ quiet: true });
    const stopped = JSON.parse(readFileSync(trial, "utf8")).stoppedAt;
    expect(stopped).toBeTruthy();
    await syncHooks({ quiet: true });
    expect(JSON.parse(readFileSync(trial, "utf8")).stoppedAt).toBe(stopped);
    for (const path of paths) expect(readFileSync(path, "utf8")).toBe(settings);
  });

  it("writes the private folders", () => {
    sync({ agentBoardPrivateDirs: "~/a, /b" });
    const written = readFileSync(file(".config/agentbrew/agent-board/private-dirs.json"), "utf-8");
    expect(JSON.parse(written)).toEqual(["~/a", "/b"]);
  });

  it("writes nothing on a dry run or with the test opt-out", () => {
    sync({}, true);
    vi.stubEnv("AGENTBREW_NO_AGENT_BOARD", "1");
    sync({});
    expect(existsSync(file(".local/bin/agent-board"))).toBe(false);
    expect(lines).toEqual(["  agent board would be on"]);
  });

  it("skips excluded Codex hooks and sandbox on the first board install", async () => {
    // Use the real installer with an offline stand-in for the board download and database.
    const python = execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim();
    mkdirSync(file(".local/bin"), { recursive: true });
    writeFileSync(
      file(".local/bin/python3"),
      `#!${python}
import os, sys
if not sys.argv[1].endswith("/trial.py"):
    os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import trial
trial.pin_ok = lambda: True
trial.seed_threads = trial.purge = lambda: None
trial.install_web = lambda source: None
sys.exit(trial.main(sys.argv[2:]))
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${file(".local/bin")}:${process.env.PATH}`);
    mkdirSync(file(".codex"), { recursive: true });
    const config = 'sandbox_mode = "workspace-write"\n';
    writeFileSync(file(".codex/config.toml"), config);
    writeFileSync(file(".codex/hooks.json"), "{}");
    const agents = [
      { name: "claude-code", detected: true },
      { name: "codex", detected: false, excludedByAgentfiles: ["Agentfile.yaml"] },
    ];
    saveState({ ...defaultState(), agents } as AgentBrewState);
    const { logger } = createContext({ quiet: false });
    vi.spyOn(logger, "log").mockImplementation(log.log);
    vi.spyOn(logger, "warn").mockImplementation(log.warn);
    await syncHooks({ verbose: true }, { logger });
    expect(readFileSync(file(".claude/settings.json"), "utf8"), lines.join("\n")).toContain("agent-board/trial.py");
    expect.soft(readFileSync(file(".codex/hooks.json"), "utf8")).toBe("{}");
    expect.soft(readFileSync(file(".codex/config.toml"), "utf8")).toBe(config);
    expect(lines.join("\n")).toContain("Skipped codex (excluded).");
    lines.length = 0;
    sync({ agents: [{ name: "codex", detected: false }] } as AgentBrewState);
    expect(lines.join("\n")).not.toContain("excluded");
    expect(readFileSync(file(".codex/hooks.json"), "utf8")).toBe("{}");
  });

  it("warns in a hook sync when it cannot remove the sandbox folder", async () => {
    vi.stubEnv("AGENTBREW_NO_AGENT_BOARD", "1");
    const config = file(".codex/config.toml");
    mkdirSync(file(".codex"), { recursive: true });
    writeFileSync(config, "broken = [");
    saveState({ ...defaultState(), agents: [{ name: "claude-code", detected: true }] } as AgentBrewState);
    const { logger } = createContext({ quiet: true });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    await syncHooks({ quiet: true }, { logger, manifest: { hashes: {}, managedBoardSandbox: [config] } });
    expect(warn.mock.calls.join("\n")).toContain("agent board folder is still in");
    rmSync(file(".codex"), { recursive: true, force: true });
  });

  it("checks the setting values", () => {
    expect(privateFolders(undefined)).toEqual([]);
    expect(privateFolders("none")).toEqual([]);
    expect(setSetting("agentBoardPrivateDirs", "relative/dir").ok).toBe(false);
    expect(setSetting("agentBoard", "off").ok).toBe(true);
  });
});

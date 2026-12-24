import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSetting } from "../settings.js";
import type { AgentBrewState } from "../types.js";
import { privateFolders, syncAgentBoard } from "./board-sync.js";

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
    for (const path of [".claude", ".local", ".config/agentbrew", ".agent-board"]) {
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

  it("checks the setting values", () => {
    expect(privateFolders(undefined)).toEqual([]);
    expect(privateFolders("none")).toEqual([]);
    expect(setSetting("agentBoardPrivateDirs", "relative/dir").ok).toBe(false);
    expect(setSetting("agentBoard", "off").ok).toBe(true);
  });
});

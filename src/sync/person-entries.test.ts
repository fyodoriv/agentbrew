// A sync and the memory commands remove no entry of a person (#3075).
// Real files in the scratch HOME of this test file (vitest.isolated-home.ts).

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Manifest } from "../manifest.js";
import { disableMemoryInState, enableMemoryInState, isManagedMemoryServer } from "../memory/enable.js";
import { saveState } from "../state.js";
import type { AgentBrewState, McpServer } from "../types.js";
import { syncHooks } from "./hooks-sync.js";
import { cleanBrokenSymlinksGlobally, syncSkills } from "./skills-sync.js";

const home = (...parts: string[]) => join(homedir(), ...parts);

function baseState(extra: Partial<AgentBrewState> = {}): AgentBrewState {
  return {
    agents: [
      { name: "claude-code", detected: true },
      { name: "codex", detected: true },
    ] as AgentBrewState["agents"],
    sources: [],
    mcpServers: [],
    catalogVersion: "0.1.0",
    ...extra,
  } as AgentBrewState;
}

beforeEach(() => {
  process.env.AGENTBREW_REPO_ROOT = home("empty-repo");
  process.env.AGENTBREW_DIR = home("empty-repo");
  mkdirSync(home("empty-repo", "hooks"), { recursive: true });
  writeFileSync(home("empty-repo", "hooks", "manifest.yaml"), "version: 1\nhooks: []\n");
});

afterEach(() => {
  delete process.env.AGENTBREW_REPO_ROOT;
  delete process.env.AGENTBREW_DIR;
  for (const dir of [".claude", ".codex", ".agents", ".config", "empty-repo", "my-source", "elsewhere"]) {
    rmSync(home(dir), { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("hooks at the first sync of Claude Code", () => {
  const settings = home(".claude", "settings.json");
  const own = "bash /opt/person/own-check.sh";
  const desired = "bash /opt/shared/managed-check.sh";

  function prepare(command: string): void {
    saveState(
      baseState({
        hooks: [{ event: "PreToolUse", matcher: "Bash", type: "command", command: desired, source: "agentfile" }],
      }),
    );
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } }),
    );
  }

  it("keeps a hook of the person when only another agent was synced before", async () => {
    prepare(own);
    const manifest: Manifest = {
      hashes: {},
      managedHookKeys: ["PreToolUse:Bash"],
      managedHookKeysByAgent: { codex: ["PreToolUse:Bash"] },
    };
    await syncHooks({ quiet: true }, { manifest });
    const written = readFileSync(settings, "utf-8");
    expect(written).toContain(own);
    expect(written).toContain(desired);
  });

  it("still replaces its own old hook from a record without agent names", async () => {
    prepare("bash /opt/shared/old-check.sh");
    const manifest: Manifest = { hashes: {}, managedHookKeys: ["PreToolUse:Bash"] };
    await syncHooks({ quiet: true }, { manifest });
    const written = readFileSync(settings, "utf-8");
    expect(written).not.toContain("old-check.sh");
    expect(written).toContain(desired);
  });

  it("keeps a hook of the person on a second sync when no agent receives a hook", async () => {
    prepare(own);
    const unused = { event: "PreToolUse" as const, matcher: "Bash", type: "command" as const, command: desired };
    saveState(baseState({ hooks: [{ ...unused, agents: ["no-such-agent"], source: "agentfile" }] }));
    const manifest: Manifest = { hashes: {} };
    await syncHooks({ quiet: true }, { manifest });
    await syncHooks({ quiet: true }, { manifest });
    expect(readFileSync(settings, "utf-8")).toContain(own);
  });

  it("removes its old hook after a first sync that could not read the settings", async () => {
    const old = `bash ${home(".claude", "codeassist", "hooks-scripts", "old-check.sh")}`;
    prepare(old);
    const readable = readFileSync(settings, "utf-8");
    writeFileSync(settings, "{ not json");
    const manifest: Manifest = { hashes: {}, managedHookKeys: ["PreToolUse:Bash"] };
    await expect(syncHooks({ quiet: true }, { manifest })).rejects.toThrow();
    writeFileSync(settings, readable);
    await syncHooks({ quiet: true }, { manifest });
    const written = readFileSync(settings, "utf-8");
    expect(written).not.toContain("old-check.sh");
    expect(written).toContain(desired);
  });
});

describe("broken skill links", () => {
  const skills = () => home(".claude", "skills");
  const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

  function prepare(): { mine: string; stale: string } {
    mkdirSync(home("my-source"), { recursive: true });
    saveState(
      baseState({
        skillSourceDirs: [{ label: "my-source", path: home("my-source") }],
      }),
    );
    mkdirSync(skills(), { recursive: true });
    const mine = join(skills(), "on-a-drive");
    const stale = join(skills(), "retired");
    symlinkSync(home("elsewhere", "on-a-drive"), mine);
    symlinkSync(home("my-source", "retired"), stale);
    return { mine, stale };
  }

  it("removes only a broken link into a known source folder", () => {
    const { mine, stale } = prepare();
    expect(cleanBrokenSymlinksGlobally()).toBe(1);
    expect(isLink(mine)).toBe(true);
    expect(isLink(stale)).toBe(false);
  });

  it("keeps a link of the person during a sync and names it once", async () => {
    const { mine, stale } = prepare();
    const lines: string[] = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    }
    await syncSkills({});
    expect(isLink(mine)).toBe(true);
    expect(existsSync(stale)).toBe(false);
    expect(isLink(stale)).toBe(false);
    expect(lines.join("\n").split(mine).length - 1).toBe(1);
  });

  it("leaves a broken link of the person that has the name of a wanted skill", async () => {
    prepare();
    mkdirSync(home("my-source", "review"), { recursive: true });
    writeFileSync(home("my-source", "review", "SKILL.md"), "---\nname: review\ndescription: fixture\n---\n");
    const clash = join(skills(), "review");
    symlinkSync(home("elsewhere", "review"), clash);
    const lines: string[] = [];
    for (const method of ["log", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    }
    const result = await syncSkills({});
    expect(result.failed).toBe(0);
    expect(readlinkSync(clash)).toBe(home("elsewhere", "review"));
    expect(lines.join("\n").split(clash).length - 1).toBe(1);
  });
});

describe("a server named memory that a person added", () => {
  const person: McpServer = {
    name: "memory",
    command: "npx",
    args: ["-y", "person-memory-server"],
    env: { STORE: "/opt/person/store" },
    source: "manual",
    addedAt: "2026-01-01T00:00:00.000Z",
  };
  const named = (state: AgentBrewState) => state.mcpServers?.filter((server) => server.name === "memory") ?? [];

  it("comes back with its settings on disable", () => {
    const state = baseState({ mcpServers: [structuredClone(person)] });
    enableMemoryInState(state);
    enableMemoryInState(state);
    expect(named(state)).toHaveLength(1);
    expect(isManagedMemoryServer(named(state)[0])).toBe(true);
    disableMemoryInState(state);
    expect(named(state)).toEqual([person]);
    expect(state.memory?.replacedServer).toBeUndefined();
  });

  it("stays in place when a person put it back before disable", () => {
    const state = baseState({ mcpServers: [structuredClone(person)] });
    enableMemoryInState(state);
    const newer: McpServer = { ...person, args: ["-y", "newer-server"] };
    state.mcpServers = [newer];
    disableMemoryInState(state);
    expect(named(state)).toEqual([newer]);
    expect(state.memory?.replacedServer).toEqual(person);
  });
});

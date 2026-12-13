import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// No ai-rules subprocess. opencode is not an ai-rules canary, so it takes the native write path.
vi.mock("./commands-delegate.js", () => ({ delegateCommandsGenerate: vi.fn(() => new Map()) }));

import { loadManifest } from "../manifest.js";
import { defaultState, invalidateState, saveState } from "../state.js";
import { syncAgentDefs } from "./agents-sync.js";
import { syncCommands } from "./command-sync.js";

// #1924: the in-place Exec/Shell → Bash migration rewrote prose and code in a
// user's own file and stored its hash, so the next sync took the file over.
const USER_FILE = `---
description: my deploy
allowed-tools: Exec(git *), Shell(ls)
---
# mine

\`\`\`go
db.Exec(x)
\`\`\`
`;
const MIGRATED_USER_FILE = USER_FILE.replace("Exec(git *), Shell(ls)", "Bash(git *), Bash(ls)");

function resetHome(): void {
  for (const d of [".config/agentbrew", ".config/opencode", ".claude", ".codex", "repo"]) {
    rmSync(join(homedir(), d), { recursive: true, force: true });
  }
}

function quietLogs(): string[] {
  const lines: string[] = [];
  const push = (...parts: unknown[]) => {
    lines.push(parts.join(" "));
  };
  vi.spyOn(console, "log").mockImplementation(push);
  vi.spyOn(console, "warn").mockImplementation(push);
  vi.spyOn(console, "error").mockImplementation(push);
  return lines;
}

describe("permission migration keeps a user command file the user's (#1924)", () => {
  const deployed = (): string => join(homedir(), ".config", "opencode", "commands", "deploy.md");

  beforeEach(() => {
    resetHome();
    const src = join(homedir(), "repo", "commands");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "deploy.md"), "# source deploy\n");
    saveState({ ...defaultState(), commandSourceDirs: [{ label: "repo", path: src }] });
    invalidateState();
    mkdirSync(join(homedir(), ".config", "opencode", "commands"), { recursive: true });
    writeFileSync(deployed(), USER_FILE);
  });

  it("migrates only permission lines, records no hash, and keeps the file across two syncs", async () => {
    const lines = quietLogs();
    await syncCommands({ quiet: false });
    await syncCommands({ quiet: false });
    vi.restoreAllMocks();

    const after = readFileSync(deployed(), "utf-8");
    expect(after).toBe(MIGRATED_USER_FILE);
    expect(after).toContain("# mine");
    expect(after).toContain("db.Exec(x)");
    expect(loadManifest().hashes[deployed()]).toBeUndefined();
    const out = lines.join("\n");
    expect(out).toContain("migrated permission patterns in user-modified deploy.md");
    expect(out).toContain("user-modified (skipped)");
  });
});

describe("permission migration keeps a user agent file the user's (#1924)", () => {
  const deployed = (): string => join(homedir(), ".claude", "agents", "helper.md");

  beforeEach(() => {
    resetHome();
    const src = join(homedir(), ".config", "agentbrew", "agents");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "helper.md"), "---\nname: helper\ndescription: source\n---\nsource body\n");
    saveState({ ...defaultState() });
    invalidateState();
    mkdirSync(join(homedir(), ".claude", "agents"), { recursive: true });
    writeFileSync(deployed(), USER_FILE);
  });

  it("migrates only permission lines, records no hash, and keeps the file across two syncs", async () => {
    const lines = quietLogs();
    await syncAgentDefs({ quiet: false });
    await syncAgentDefs({ quiet: false });
    vi.restoreAllMocks();

    expect(existsSync(deployed())).toBe(true);
    const after = readFileSync(deployed(), "utf-8");
    expect(after).toBe(MIGRATED_USER_FILE);
    expect(after).toContain("db.Exec(x)");
    expect(loadManifest().hashes[deployed()]).toBeUndefined();
    const out = lines.join("\n");
    expect(out).toContain("migrated permission patterns in user-modified helper");
    expect(out).toContain("skipping helper (user-modified)");
  });
});

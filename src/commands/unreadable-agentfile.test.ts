import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The commands run for real, in the scratch HOME. Only the sync after a command is off.
vi.mock("../sync-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sync-runner.js")>();
  return { ...actual, autoSync: vi.fn(async () => {}) };
});

import { saveState } from "../state.js";
import { registerCoreCommands } from "./cli-core.js";
import { registerInstallCommand } from "./cli-install.js";
import { buildTestProgram } from "./test-program.js";

const configDir = () => join(homedir(), ".config", "agentbrew");
const agentfile = () => join(configDir(), "Agentfile.yaml");
const stateFile = () => join(configDir(), "state.yaml");
/** A Git conflict mark in line 4. */
const BROKEN = "mcp:\n  - name: mine\n    command: node\n<<<<<<< HEAD\nsources:\n  - kept/repo\n";
const STOPPED = /Agentfile\.yaml, line \d+: .*Nothing was changed/;
let savedArgv: string[];

async function agentbrew(...args: string[]): Promise<void> {
  process.argv = ["node", "agentbrew", ...args];
  const program = buildTestProgram((p) => {
    registerInstallCommand(p);
    registerCoreCommands(p);
  });
  await program.parseAsync(process.argv);
}

const saved = () => yaml.load(readFileSync(stateFile(), "utf8")) as { sources?: unknown[]; mcpServers?: unknown[] };

beforeEach(() => {
  savedArgv = process.argv;
  process.exitCode = undefined;
  rmSync(configDir(), { recursive: true, force: true });
  mkdirSync(configDir(), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(mkdtempSync(join(homedir(), "project-")));
  saveState({
    agents: [],
    sources: [],
    mcpServers: [{ name: "mine", command: "node", args: [], env: {}, source: "user" }],
    catalogVersion: "0.1.0",
  } as never);
  writeFileSync(agentfile(), BROKEN);
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("a global Agentfile with a YAML error", () => {
  it("stops `install <folder>` before it changes anything", async () => {
    const folder = mkdtempSync(join(homedir(), "source-"));
    mkdirSync(join(folder, "skills", "greet"), { recursive: true });
    writeFileSync(join(folder, "skills", "greet", "SKILL.md"), "---\nname: greet\ndescription: greet\n---\nhi\n");

    await expect(agentbrew("install", folder, "--yes")).rejects.toThrow(STOPPED);

    expect(readFileSync(agentfile(), "utf8")).toBe(BROKEN);
    expect(saved().sources ?? []).toEqual([]);
  });

  it("stops `remove <name>` before it changes anything", async () => {
    await expect(agentbrew("remove", "mine", "--yes")).rejects.toThrow(STOPPED);

    expect(readFileSync(agentfile(), "utf8")).toBe(BROKEN);
    expect(saved().mcpServers).toHaveLength(1);
  });
});

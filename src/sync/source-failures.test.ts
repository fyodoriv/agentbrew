import { mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as manifest from "../manifest.js";
import { saveState } from "../state.js";
import { syncAgentDefs } from "./agents-sync.js";
import { syncCommands } from "./command-sync.js";

vi.mock("./builtin-commands.js", () => ({ builtinCommandsDir: () => undefined, builtinCommandNames: () => [] }));

function fixture() {
  const source = mkdtempSync(join(homedir(), "source-"));
  const file = join(source, "review.md");
  const commands = join(homedir(), ".claude/commands");
  mkdirSync(commands, { recursive: true });
  writeFileSync(file, "Review the patch.\n");
  const dirs = [{ label: "fixture", path: source }];
  saveState({
    catalogVersion: "fixture",
    agents: [{ name: "claude-code", detected: true, skillsDir: "skills" }],
    agentSourceDirs: dirs,
    commandSourceDirs: dirs,
  });
  return { source, file, command: join(commands, "review.md") };
}

it("#3202 keeps deployed agents when a source folder cannot be listed", async () => {
  const { source } = fixture();
  await syncAgentDefs({ quiet: true });
  const target = join(homedir(), ".claude/agents/review.md");
  const before = readFileSync(target, "utf8");
  renameSync(source, `${source}-saved`);
  writeFileSync(source, "Not a directory");

  const error = await syncAgentDefs({ quiet: true, prune: true }).catch(String);
  expect.soft(error).toMatch(/agent source folder.*read access.*retry/i);
  expect(readFileSync(target, "utf8")).toBe(before);
});

it("#3202 keeps deployed commands when a source file cannot be read", async () => {
  const { file, command } = fixture();
  await syncCommands({ quiet: true });
  const before = readFileSync(command, "utf8");
  unlinkSync(file);
  symlinkSync(file, file);

  const error = await syncCommands({ quiet: true, prune: true }).catch(String);
  expect.soft(error).toMatch(/review.md.*read access.*retry/i);
  expect(readFileSync(command, "utf8")).toBe(before);
});

it("#3202 excludes a failed command write from the success count", async () => {
  const { file, command } = fixture();
  await syncCommands({ quiet: true });
  const before = readFileSync(command, "utf8");
  writeFileSync(file, "Review the change.\n");
  const write = manifest.writeIfChanged;
  const spy = vi.spyOn(manifest, "writeIfChanged").mockImplementation((path, ...args) => {
    if (path === command) throw new Error("EACCES");
    return write(path, ...args);
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const error = await syncCommands({ verbose: true }).catch(String);
    expect(spy.mock.calls.some(([path]) => path === command)).toBe(true);
    expect.soft(log.mock.calls.flat().join("\n")).not.toMatch(/claude-code.*1 updated/);
    expect(error).toMatch(/review.md.*write access.*retry/i);
    expect(readFileSync(command, "utf8")).toBe(before);
  } finally {
    spy.mockRestore();
    log.mockRestore();
  }
});

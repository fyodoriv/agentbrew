import { mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { checkAgentDefsDrift } from "../drift-checks/agents.js";
import { checkCommandsDrift } from "../drift-checks/commands.js";
import * as manifest from "../manifest.js";
import * as contributions from "../plugins/contributions.js";
import { loadState, saveState } from "../state.js";
import { syncAgentDefs } from "./agents-sync.js";
import { codexCommandSkillName } from "./codex-command-skills.js";
import { getAllSourceCommands, syncCommands } from "./command-sync.js";

import { readSourceValue, withSourceWarnings } from "./source-read.js";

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

it("reports a missing source once per path in each invocation", () => {
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const scan = () =>
      withSourceWarnings(() => {
        for (const path of ["a.md", "a.md", "b.md"]) {
          readSourceValue("definition", () => {
            throw Object.assign(new Error(), { code: "ENOENT", path });
          });
        }
      });
    scan();
    scan();
    expect(warn.mock.calls).toEqual(
      ["a.md", "b.md", "a.md", "b.md"].map((path) => [`Source ${path} is gone. Skipping it.`]),
    );
  } finally {
    warn.mockRestore();
  }
});

it("warns once when two runs of one invocation meet the same gone source", async () => {
  const { source } = fixture();
  const gone = join(source, "gone-source");
  const state = loadState();
  if (!state) throw new Error("Missing fixture state");
  state.agentSourceDirs?.push({ label: "gone", path: gone });
  saveState(state);
  const spies = (["log", "warn", "error"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
  try {
    await withSourceWarnings(async () => {
      await syncAgentDefs();
      await syncAgentDefs();
    });
    const lines = spies.flatMap((spy) => spy.mock.calls.map((call) => call.join(" ")));
    expect(lines.filter((line) => line.includes(gone) && line.includes("is gone"))).toHaveLength(1);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

it("calls a Markdown source a file, not a folder", async () => {
  const { source } = fixture();
  const file = join(source, "review.md");
  const state = loadState();
  if (!state) throw new Error("Missing fixture state");
  state.agentSourceDirs = [{ label: "fixture", path: file }];
  saveState(state);

  const error = await syncAgentDefs({ quiet: true }).catch(String);
  expect(error).toMatch(/agent source file .*review\.md/);
});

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

it("#3202 deploys healthy commands without falling back or pruning on a failed read", async () => {
  const { source, file, command } = fixture();
  const lower = mkdtempSync(join(homedir(), "lower-"));
  writeFileSync(join(lower, "review.md"), "Lower priority");
  const state = loadState();
  if (!state) throw new Error("Missing fixture state");
  state.commandSourceDirs?.unshift({ label: "lower", path: lower });
  saveState(state);
  writeFileSync(join(source, "retired.md"), "Keep until a complete scan");
  await syncCommands({ quiet: true });
  const before = readFileSync(command, "utf8");
  unlinkSync(file);
  symlinkSync(file, file);
  unlinkSync(join(source, "retired.md"));
  writeFileSync(join(source, "healthy.md"), "New command");

  expect(getAllSourceCommands().some((entry) => entry.filename === "review.md")).toBe(false);
  expect(checkCommandsDrift().filter((item) => item.detail.includes(file))).toHaveLength(1);
  await expect(syncCommands({ quiet: true, prune: true })).rejects.toThrow(file);
  expect(readFileSync(command, "utf8")).toBe(before);
  expect(readFileSync(join(dirname(command), "healthy.md"), "utf8")).toBe("New command");
  expect(readFileSync(join(dirname(command), "retired.md"), "utf8")).toBe("Keep until a complete scan");
});

it("#3202 reports a failed agent folder alongside drift from a healthy source", async () => {
  const { source } = fixture();
  writeFileSync(join(source, "new-agent.md"), "Check the change.");
  const broken = join(source, "not-a-folder");
  writeFileSync(broken, "Not a directory");
  const state = loadState();
  if (!state) throw new Error("Missing fixture state");
  state.agentSourceDirs?.unshift({ label: "broken", path: broken });
  saveState(state);
  mkdirSync(join(homedir(), ".claude/agents"), { recursive: true });

  const details = checkAgentDefsDrift().map((item) => item.detail);
  expect(details.filter((detail) => detail.includes(broken))).toEqual([expect.stringMatching(/read access.*retry/i)]);
  expect(details).toContainEqual(expect.stringContaining("missing agent def: new-agent"));
  await expect(syncAgentDefs({ quiet: true, prune: true })).rejects.toThrow(broken);
  expect(readFileSync(join(homedir(), ".claude/agents/new-agent.md"), "utf8")).toContain("Check the change.");
});

it("#3202 skips missing targets but deploys healthy sibling sources", async () => {
  const { source } = fixture();
  const gone = join(source, "gone");
  symlinkSync(join(source, "missing"), gone);
  const state = loadState();
  if (!state) throw new Error("Missing fixture state");
  state.commandSourceDirs?.unshift({ label: "gone", path: gone });
  state.agentSourceDirs?.unshift({ label: "gone", path: gone });
  saveState(state);
  await syncAgentDefs({ quiet: true });
  await syncCommands({ quiet: true });
  expect(checkCommandsDrift().some((item) => item.detail.includes(gone))).toBe(false);
});

it("#3202 only adds missing commands and agents when the winning folder cannot be listed", async () => {
  const { source, command } = fixture();
  const lower = mkdtempSync(join(homedir(), "lower-"));
  writeFileSync(join(lower, "review.md"), "Lower priority");
  const state = loadState();
  if (!state) throw new Error("Missing fixture state");
  const dirs = [
    { label: "lower", path: lower },
    { label: "higher", path: source },
  ];
  state.agents.push({ name: "codex", detected: true, skillsDir: "~/.codex/skills" });
  saveState({ ...state, commandSourceDirs: dirs, agentSourceDirs: dirs });
  await syncCommands({ quiet: true });
  await syncAgentDefs({ quiet: true });

  const targets = (name: string) => [
    join(dirname(command), name),
    join(homedir(), ".config/agentbrew/commands", name),
    join(homedir(), ".codex/skills", codexCommandSkillName(name), "references/command.md"),
    join(homedir(), ".claude/agents", name),
  ];
  const deployed = (name: string) => targets(name).map((path) => readFileSync(path, "utf8"));
  const before = deployed("review.md");
  for (const text of before) expect(text).toContain("Review the patch.");
  renameSync(source, `${source}-saved`);
  writeFileSync(source, "Not a directory");
  writeFileSync(join(lower, "fresh.md"), "New from lower");

  await expect(syncCommands({ quiet: true, prune: true })).rejects.toThrow(source);
  await expect(syncAgentDefs({ quiet: true, prune: true })).rejects.toThrow(source);
  expect.soft(deployed("review.md")).toEqual(before);
  for (const text of deployed("fresh.md")) expect(text).toContain("New from lower");
});

it("#3202 skips dangling agent candidates and keeps deployed names without a fallback", async () => {
  const { source, file } = fixture();
  const lower = mkdtempSync(join(homedir(), "lower-"));
  const state = loadState();
  if (!state) throw new Error("Missing fixture state");
  state.agentSourceDirs?.unshift({ label: "lower", path: lower });
  saveState(state);
  const retained = join(source, "retained.md");
  writeFileSync(retained, "Keep this definition.");
  await syncAgentDefs({ quiet: true });
  for (const path of [file, retained]) {
    unlinkSync(path);
    symlinkSync(join(source, "absent"), path);
  }
  writeFileSync(join(lower, "review.md"), "Healthy lower definition.");

  await syncAgentDefs({ quiet: true, prune: true });
  const deployed = join(homedir(), ".claude/agents");
  expect(readFileSync(join(deployed, "review.md"), "utf8")).toBe("Healthy lower definition.");
  expect(readFileSync(join(deployed, "retained.md"), "utf8")).toBe("Keep this definition.");
});

it("#3202 deploys healthy commands after a plugin folder fails during mirror refresh", async () => {
  const { source, command } = fixture();
  const broken = join(source, "broken-plugin");
  writeFileSync(broken, "Not a directory");
  const plugin = mkdtempSync(join(homedir(), "plugin-"));
  writeFileSync(join(plugin, "inspect-plugin.md"), "Inspect the change.");
  writeFileSync(join(source, "local-command.md"), "Local command.");
  const dirs = vi.spyOn(contributions, "pluginCommandDirs").mockReturnValue([broken, plugin]);
  try {
    await expect(syncCommands({ quiet: true, prune: true })).rejects.toThrow(/broken-plugin.*read access.*retry/i);
    expect(readFileSync(join(dirname(command), "inspect-plugin.md"), "utf8")).toBe("Inspect the change.");
    const mirror = join(homedir(), ".config/agentbrew/commands");
    expect(readFileSync(join(mirror, "local-command.md"), "utf8")).toBe("Local command.");
    expect(() => readFileSync(join(mirror, "inspect-plugin.md"))).toThrow(/ENOENT/);
  } finally {
    dirs.mockRestore();
  }
});

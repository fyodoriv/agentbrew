import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@inquirer/prompts", () => ({
  confirm: vi.fn(),
}));

vi.mock("./types.js", () => ({
  AGENT_DEFINITIONS: [
    {
      name: "claude-code",
      skillsDir: "PLACEHOLDER_SKILLS_CLAUDE",
      commandsDir: "PLACEHOLDER_COMMANDS_CLAUDE",
    },
    {
      name: "amp",
      skillsDir: "PLACEHOLDER_SKILLS_AMP",
      commandsDir: "PLACEHOLDER_COMMANDS_AMP",
    },
    {
      name: "augment",
      skillsDir: "PLACEHOLDER_SKILLS_AUGMENT",
      // no commandsDir
    },
  ],
}));

vi.mock("./utils.js", () => ({
  expandHome: (path: string) => path.replace(/^~/, process.env.HOME ?? ""),
}));

/** Hashes of the command files that agentbrew wrote in a test. */
const written = vi.hoisted(() => ({}) as Record<string, string>);

vi.mock("./manifest.js", async () => {
  const actual = await vi.importActual("./manifest.js");
  return {
    ...actual,
    loadManifest: vi.fn(() => ({ hashes: { ...written } })),
    saveManifest: vi.fn(),
  };
});

vi.mock("./state.js", () => ({
  loadState: vi.fn(),
  saveState: vi.fn(),
}));

vi.mock("./agentfile.js", () => ({
  getStateSources: vi.fn(
    (state: { sources?: Array<{ url: string; skillsInstalled: string[] }> }) => state.sources ?? [],
  ),
}));

import { ExitPromptError } from "@inquirer/core";
import { confirm } from "@inquirer/prompts";
import { clean } from "./clean.js";
import { loadState, saveState } from "./state.js";
import { AGENT_DEFINITIONS } from "./types.js";

const mockLoadState = vi.mocked(loadState);
const mockSaveState = vi.mocked(saveState);
const mockConfirm = vi.mocked(confirm);

let testDir: string;
let skillsDirClaude: string;
let skillsDirAmp: string;
let skillsDirAugment: string;
let commandsDirClaude: string;
let commandsDirAmp: string;
let commandsSourceDir: string;
let skillPluginsDir: string;

beforeEach(() => {
  vi.restoreAllMocks();
  mockLoadState.mockReset();
  mockSaveState.mockReset();
  mockConfirm.mockReset();
  mockConfirm.mockResolvedValue(true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  testDir = mkdtempSync(join(tmpdir(), "clean-test-"));

  skillsDirClaude = join(testDir, "claude", "skills");
  skillsDirAmp = join(testDir, "amp", "skills");
  skillsDirAugment = join(testDir, "augment", "skills");
  commandsDirClaude = join(testDir, "claude", "commands");
  commandsDirAmp = join(testDir, "amp", "commands");
  commandsSourceDir = join(testDir, "config", "agentbrew", "commands");
  skillPluginsDir = join(testDir, "agentbrew-repo", "skill-plugins", "dev");

  // Create all directories
  for (const dir of [
    skillsDirClaude,
    skillsDirAmp,
    skillsDirAugment,
    commandsDirClaude,
    commandsDirAmp,
    commandsSourceDir,
    skillPluginsDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  // Point AGENT_DEFINITIONS to test paths
  const defs = AGENT_DEFINITIONS as Array<{
    name: string;
    skillsDir: string;
    commandsDir?: string;
  }>;
  defs[0].skillsDir = skillsDirClaude;
  defs[0].commandsDir = commandsDirClaude;
  defs[1].skillsDir = skillsDirAmp;
  defs[1].commandsDir = commandsDirAmp;
  defs[2].skillsDir = skillsDirAugment;

  // Point env to test directories
  process.env.AGENTBREW_DIR = join(testDir, "agentbrew-repo");
  process.env.HOME = testDir;
});

function createSkillSymlink(agentSkillsDir: string, name: string): void {
  const sourceDir = join(skillPluginsDir, name);
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "SKILL.md"), `---\nname: ${name}\n---\n`);
  symlinkSync(sourceDir, join(agentSkillsDir, name));
}

/** A command file that agentbrew wrote and still has a record of. */
function createCommand(agentCommandsDir: string, name: string): void {
  const path = join(agentCommandsDir, `${name}.md`);
  writeFileSync(path, `# ${name}\n`);
  written[path] = createHash("sha256").update(`# ${name}\n`).digest("hex");
}

describe("clean — skills", () => {
  it("removes a skill symlink from all agents", async () => {
    createSkillSymlink(skillsDirClaude, "debug");
    createSkillSymlink(skillsDirAmp, "debug");
    createSkillSymlink(skillsDirAugment, "debug");

    const result = await clean("debug", { type: "skill" });

    expect(result.skillsRemoved).toBe(3);
    expect(existsSync(join(skillsDirClaude, "debug"))).toBe(false);
    expect(existsSync(join(skillsDirAmp, "debug"))).toBe(false);
    expect(existsSync(join(skillsDirAugment, "debug"))).toBe(false);
  });

  it("keeps a folder with the same name that agentbrew did not make (#3212)", async () => {
    createSkillSymlink(skillsDirClaude, "debug");
    mkdirSync(join(skillsDirAmp, "debug"));
    writeFileSync(join(skillsDirAmp, "debug", "notes.txt"), "mine\n");

    const result = await clean("debug", { type: "skill" });

    expect(existsSync(join(skillsDirAmp, "debug", "notes.txt"))).toBe(true);
    expect(existsSync(join(skillsDirClaude, "debug"))).toBe(false);
    expect(result.skillsRemoved).toBe(1);
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain(
      `Kept your folder ${join(skillsDirAmp, "debug")} (notes.txt)`,
    );
  });

  it("removes a filtered folder that agentbrew made", async () => {
    mkdirSync(join(skillsDirAmp, "debug"));
    writeFileSync(join(skillsDirAmp, "debug", ".agentbrew-filtered"), "");

    const result = await clean("debug", { type: "skill" });

    expect(result.skillsRemoved).toBe(1);
    expect(existsSync(join(skillsDirAmp, "debug"))).toBe(false);
  });

  it("keeps the built-in skill folder", async () => {
    createSkillSymlink(skillsDirClaude, "my-skill");

    const result = await clean("my-skill", { type: "skill" });

    expect(result.turnedOff).toBe(true);
    expect(existsSync(join(skillPluginsDir, "my-skill"))).toBe(true);
  });

  it("does not write in dry-run mode", async () => {
    createSkillSymlink(skillsDirClaude, "debug");

    const result = await clean("debug", { type: "skill", dryRun: true });

    expect(result.skillsRemoved).toBe(1);
    expect(existsSync(join(skillsDirClaude, "debug"))).toBe(true);
    expect(existsSync(join(skillPluginsDir, "debug"))).toBe(true);
  });

  it("reports not found for nonexistent skill", async () => {
    const result = await clean("nonexistent", { type: "skill" });

    expect(result.skillsRemoved).toBe(0);
    expect(result.sourceRemoved).toBe(false);
  });
});

describe("clean — commands", () => {
  it("removes a command from all agents with commandsDir", async () => {
    createCommand(commandsDirClaude, "hello");
    createCommand(commandsDirAmp, "hello");

    const result = await clean("hello", { type: "command" });

    expect(result.commandsRemoved).toBe(2);
    expect(existsSync(join(commandsDirClaude, "hello.md"))).toBe(false);
    expect(existsSync(join(commandsDirAmp, "hello.md"))).toBe(false);
  });

  it("keeps a command file that agentbrew has no record of writing", async () => {
    createCommand(commandsDirClaude, "hello");
    const mine = join(commandsDirAmp, "hello.md");
    writeFileSync(mine, "# written by hand\n");

    const result = await clean("hello", { type: "command" });

    expect(result.commandsRemoved).toBe(1);
    expect(readFileSync(mine, "utf-8")).toBe("# written by hand\n");
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`Kept your file ${mine}`));
  });

  it("says that a kept link is a link, also when its content matches", async () => {
    const real = join(testDir, "hello.md");
    const link = join(commandsDirAmp, "hello.md");
    writeFileSync(real, "# hello\n");
    symlinkSync(real, link);
    written[link] = createHash("sha256").update("# hello\n").digest("hex");

    await clean("hello", { type: "command" });

    expect(existsSync(link)).toBe(true);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`Kept your file ${link}. It is a link.`));
    delete written[link];
  });

  it("removes command source file", async () => {
    createCommand(commandsDirClaude, "deploy");
    writeFileSync(join(commandsSourceDir, "deploy.md"), "# Deploy\n");

    const result = await clean("deploy", { type: "command" });

    expect(result.commandsRemoved).toBe(1);
  });

  it("handles name with .md extension", async () => {
    createCommand(commandsDirClaude, "test");

    const result = await clean("test.md", { type: "command" });

    expect(result.commandsRemoved).toBe(1);
    expect(existsSync(join(commandsDirClaude, "test.md"))).toBe(false);
  });
});

describe("clean — auto-detect", () => {
  it("auto-detects skill type", async () => {
    createSkillSymlink(skillsDirClaude, "review");

    const result = await clean("review");

    expect(result.skillsRemoved).toBe(1);
  });

  it("auto-detects command type", async () => {
    createCommand(commandsDirClaude, "minsky");

    const result = await clean("minsky");

    expect(result.commandsRemoved).toBe(1);
  });

  it("cleans both when name matches skill and command", async () => {
    createSkillSymlink(skillsDirClaude, "dual");
    createCommand(commandsDirClaude, "dual");

    const result = await clean("dual");

    expect(result.skillsRemoved).toBe(1);
    expect(result.commandsRemoved).toBe(1);
  });

  it("reports not found when nothing matches", async () => {
    const result = await clean("ghost");

    expect(result.skillsRemoved).toBe(0);
    expect(result.commandsRemoved).toBe(0);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("not found"));
  });
});

describe("clean — installed-skills staging dir", () => {
  it("removes skill from installed-skills staging directory", async () => {
    const installedSkillsDir = join(testDir, ".config", "agentbrew", "installed-skills");
    const skillDir = join(installedSkillsDir, "frontend-design");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: frontend-design\n---\n");

    // Also create a symlink in an agent dir pointing to it
    symlinkSync(skillDir, join(skillsDirClaude, "frontend-design"));

    mockLoadState.mockReturnValue(undefined);

    const result = await clean("frontend-design", { type: "skill" });

    expect(result.skillsRemoved).toBe(1);
    expect(result.sourceRemoved).toBe(true);
    expect(existsSync(skillDir)).toBe(false);
  });

  it("does not remove installed-skills staging dir in dry-run mode", async () => {
    const installedSkillsDir = join(testDir, ".config", "agentbrew", "installed-skills");
    const skillDir = join(installedSkillsDir, "taste");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: taste\n---\n");

    symlinkSync(skillDir, join(skillsDirClaude, "taste"));

    const result = await clean("taste", { type: "skill", dryRun: true });

    expect(result.skillsRemoved).toBe(1);
    expect(existsSync(skillDir)).toBe(true);
  });
});

describe("clean — skillsInstalled state update", () => {
  it("removes skill from skillsInstalled in all sources", async () => {
    createSkillSymlink(skillsDirClaude, "my-skill");

    const state = {
      agents: [],
      sources: [
        {
          url: "anthropics/skills",
          type: "github" as const,
          skillsInstalled: ["my-skill", "other"],
          availableItems: [],
          addedAt: "",
        },
        {
          url: "vercel/skills",
          type: "github" as const,
          skillsInstalled: ["my-skill"],
          availableItems: [],
          addedAt: "",
        },
      ],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    mockLoadState.mockReturnValue(state);

    await clean("my-skill", { type: "skill" });

    expect(mockSaveState).toHaveBeenCalledOnce();
    expect(state.sources[0].skillsInstalled).toEqual(["other"]);
    expect(state.sources[1].skillsInstalled).toEqual([]);
  });

  it("does not call saveState when skill is not in any source", async () => {
    createSkillSymlink(skillsDirClaude, "orphan-skill");

    const state = {
      agents: [],
      sources: [
        {
          url: "some/repo",
          type: "github" as const,
          skillsInstalled: ["different-skill"],
          availableItems: [],
          addedAt: "",
        },
      ],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    mockLoadState.mockReturnValue(state);

    await clean("orphan-skill", { type: "skill" });

    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it("does not update state in dry-run mode", async () => {
    createSkillSymlink(skillsDirClaude, "dry-skill");

    const state = {
      agents: [],
      sources: [
        {
          url: "repo/skills",
          type: "github" as const,
          skillsInstalled: ["dry-skill"],
          availableItems: [],
          addedAt: "",
        },
      ],
      mcpServers: [],
      catalogVersion: "0.1.0",
    };
    mockLoadState.mockReturnValue(state);

    await clean("dry-skill", { type: "skill", dryRun: true });

    expect(mockSaveState).not.toHaveBeenCalled();
    expect(state.sources[0].skillsInstalled).toEqual(["dry-skill"]);
  });

  it("handles missing state gracefully", async () => {
    createSkillSymlink(skillsDirClaude, "no-state-skill");
    mockLoadState.mockReturnValue(undefined);

    const result = await clean("no-state-skill", { type: "skill" });

    expect(result.skillsRemoved).toBe(1);
    expect(mockSaveState).not.toHaveBeenCalled();
  });
});

describe("clean — confirmation prompt", () => {
  it("prompts for confirmation before cleaning", async () => {
    createSkillSymlink(skillsDirClaude, "prompt-skill");

    await clean("prompt-skill", { type: "skill" });

    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ default: false }));
    expect(existsSync(join(skillsDirClaude, "prompt-skill"))).toBe(false);
  });

  it("does not clean when user declines confirmation", async () => {
    mockConfirm.mockResolvedValue(false);
    createSkillSymlink(skillsDirClaude, "declined-skill");

    const result = await clean("declined-skill", { type: "skill" });

    expect(result.skillsRemoved).toBe(0);
    expect(existsSync(join(skillsDirClaude, "declined-skill"))).toBe(true);
  });

  it("skips confirmation when yes option is passed", async () => {
    createSkillSymlink(skillsDirClaude, "yes-skill");

    await clean("yes-skill", { type: "skill", yes: true });

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(existsSync(join(skillsDirClaude, "yes-skill"))).toBe(false);
  });

  it("skips confirmation in dry-run mode", async () => {
    createSkillSymlink(skillsDirClaude, "dry-skill-confirm");

    await clean("dry-skill-confirm", { type: "skill", dryRun: true });

    expect(mockConfirm).not.toHaveBeenCalled();
    expect(existsSync(join(skillsDirClaude, "dry-skill-confirm"))).toBe(true);
  });

  it("cancels gracefully on Ctrl+C (ExitPromptError)", async () => {
    mockConfirm.mockRejectedValue(new ExitPromptError());
    createSkillSymlink(skillsDirClaude, "ctrl-c-skill");

    const result = await clean("ctrl-c-skill", { type: "skill" });

    expect(result.skillsRemoved).toBe(0);
    expect(existsSync(join(skillsDirClaude, "ctrl-c-skill"))).toBe(true);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Cancelled"));
  });

  it("re-throws non-ExitPromptError from confirm", async () => {
    mockConfirm.mockRejectedValue(new Error("boom"));
    createSkillSymlink(skillsDirClaude, "error-skill");

    await expect(clean("error-skill", { type: "skill" })).rejects.toThrow("boom");
  });
});

describe("detectItemTypes — skill known only to state", () => {
  it("detects a skill whose folders are gone but state still lists it", async () => {
    const { detectItemTypes } = await import("./clean.js");
    mockLoadState.mockReturnValue({
      sources: [{ url: "owner/repo", skillsInstalled: ["ghost-skill"] }],
    } as never);

    expect(detectItemTypes("ghost-skill")).toEqual(["skill"]);
  });

  it("detects a skill that only exists in the installed-skills staging dir", async () => {
    const { detectItemTypes } = await import("./clean.js");
    mockLoadState.mockReturnValue({ sources: [] } as never);
    mkdirSync(join(testDir, ".config", "agentbrew", "installed-skills", "staged-only"), { recursive: true });

    expect(detectItemTypes("staged-only")).toEqual(["skill"]);
  });

  it("clears the state entry for a skill with no folders left", async () => {
    const state = { sources: [{ url: "owner/repo", skillsInstalled: ["ghost-skill", "keep"] }] };
    mockLoadState.mockReturnValue(state as never);

    await clean("ghost-skill", { type: "skill", yes: true });

    expect(state.sources[0].skillsInstalled).toEqual(["keep"]);
    expect(mockSaveState).toHaveBeenCalled();
  });
});

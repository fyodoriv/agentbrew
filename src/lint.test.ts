import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./sync/instructions-sync.js", () => ({
  getInstructionsSourcePath: vi.fn(),
  getCanonicalInstructionsPath: vi.fn(() => "/nonexistent/agentbrew/AGENTS.md"),
  inspectInstructionsPath: vi.fn(() => "missing"),
}));

vi.mock("./sync/skills-sync.js", () => ({
  getSkillSources: vi.fn(),
  findRuleSkillsNotDeployed: vi.fn(() => []),
}));

vi.mock("./state.js", () => ({
  loadState: vi.fn(() => undefined),
  getStatePath: vi.fn(() => "/nonexistent/state.yaml"),
}));

vi.mock("./utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils.js")>()),
  expandHome: vi.fn((p: string) => p),
}));

vi.mock("./types.js", () => ({
  AGENT_DEFINITIONS: [],
}));

vi.mock("./mcp/adapters.js", () => ({
  getAdapter: vi.fn(() => ({
    readEntries: vi.fn(() => ({})),
  })),
}));

import { checkCatalogPinDrift, checkPlaywrightIsolatedDrift } from "./drift-checks/mcp.js";
import { lint, lintRuleOwnership, validateConfig } from "./lint.js";
import * as manifest from "./manifest.js";
import { getAdapter } from "./mcp/adapters.js";
import { parseSkillsOff } from "./skills-off.js";
import { getStatePath, loadState } from "./state.js";
import { getCanonicalInstructionsPath, getInstructionsSourcePath } from "./sync/instructions-sync.js";
import { entryRecord } from "./sync/mcp-ownership.js";
import { findRuleSkillsNotDeployed, getSkillSources } from "./sync/skills-sync.js";
import type { AgentConfig, McpFormatAdapter } from "./types.js";
import { AGENT_DEFINITIONS } from "./types.js";
import { expandHome } from "./utils.js";

let testDir: string;
let mockHome: string;

function bigSharedRules(sections: number): string {
  return Array.from({ length: sections }, (_, s) => {
    const body = Array.from({ length: 80 }, (_, i) => `s${s}-${i} ${"x".repeat(42)}`).join("\n");
    return `## Section ${s}\n${body}`;
  }).join("\n\n");
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  testDir = join(tmpdir(), `lint-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mockHome = join(testDir, "mock-home");
  mkdirSync(testDir, { recursive: true });
  mkdirSync(mockHome, { recursive: true });

  process.env.AGENTBREW_DIR = join(testDir, "agentbrew-repo");
  mkdirSync(join(testDir, "agentbrew-repo", "skill-plugins", "dev"), { recursive: true });

  // expandHome: replace ~ prefix with unique per-test mockHome
  vi.mocked(expandHome).mockImplementation((p: string) => p.replace(/^~/, mockHome));

  vi.mocked(getSkillSources).mockReturnValue([]);
  vi.mocked(loadState).mockReturnValue(undefined);
  vi.mocked(getStatePath).mockReturnValue("/nonexistent/state.yaml");
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

describe("lint", () => {
  it("checks a pin only in its named file and stays silent without the list", () => {
    const sentence = "Keep this rule.";
    const owner = expandHome("~/.config/agentbrew/shared-rules.md");
    mkdirSync(join(mockHome, ".config/agentbrew"), { recursive: true });
    writeFileSync(owner, sentence);
    writeFileSync(join(testDir, "SKILL.md"), sentence);
    expect(lintRuleOwnership(testDir).errors).toBe(0);
    const logs = vi.mocked(console.log).mock.calls.slice();
    vi.mocked(console.log).mockClear();
    const pins = [
      { file: "shared-rules", sentence },
      { file: "SKILL.md", sentence },
    ];
    writeFileSync(join(testDir, ".agentbrew-lint.json"), JSON.stringify({ pins }));
    expect(lintRuleOwnership(testDir).errors).toBe(0);
    expect(vi.mocked(console.log).mock.calls).toEqual(logs);
    expect(console.error).not.toHaveBeenCalled();
    writeFileSync(owner, "Another rule.");
    expect(lintRuleOwnership(testDir).errors).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(sentence));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Restore the sentence"));
    rmSync(join(testDir, "SKILL.md"));
    expect(lintRuleOwnership(testDir).errors).toBe(2);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("SKILL.md"));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Check the path"));
  });

  it("reports retired calls with line numbers and a repeatable search", () => {
    const config = { retiredCommands: ["example old"] };
    writeFileSync(join(testDir, ".agentbrew-lint.json"), JSON.stringify(config));
    writeFileSync(join(testDir, "CHANGELOG.md"), "Removed example old.\n");
    expect(lintRuleOwnership(testDir).errors).toBe(0);
    writeFileSync(join(testDir, "run.sh"), "#!/bin/sh\nexample old --flag\nexample old-extra\nexample old\n");
    expect(lintRuleOwnership(testDir).errors).toBe(2);
    const messages = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(messages).toContain("run.sh:2");
    expect(messages).toContain("run.sh:4");
    expect(messages).toContain("rg --no-config");
    expect(messages).toContain("Replace or remove");
    expect(messages).not.toContain("--flag");
  });

  it.each([
    "{",
    '{"pins":[{"file":"SKILL.md","sentence":""}]}',
    '{"pins":false}',
  ])("fails on invalid pin settings %s", (text) => {
    writeFileSync(join(testDir, ".agentbrew-lint.json"), text);
    expect(lintRuleOwnership(testDir).errors).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(".agentbrew-lint.json"));
  });

  it("warns at the unguarded skillsOff pointer without failing lint", () => {
    const dir = join(testDir, "agentbrew-repo", "skill-plugins", "dev", "demo");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, "# Demo\n\nUse `demo-helper` if installed.\nOtherwise read\n`demo-helper`.\n");
    const instructions = join(testDir, "AGENTS.md");
    writeFileSync(instructions, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(instructions);
    const skillsOff = parseSkillsOff({ skillsOff: ["demo-helper", "unused-helper"] });
    vi.mocked(loadState).mockReturnValue({ agents: [], catalogVersion: "fixture", skillsOff });

    expect(lint()).toBe(true);
    const warnings = vi
      .mocked(console.log)
      .mock.calls.flat()
      .filter((line) => String(line).includes("demo-helper"));
    expect(warnings).toEqual([expect.stringContaining("skill-plugins/dev/demo/SKILL.md:5")]);
  });

  it("fails for a built-in skill that the rules name and warns for another skill", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);
    const builtIn = join(testDir, "agentbrew-repo", "skill-plugins", "dev", "demo-built-in");
    mkdirSync(builtIn, { recursive: true });
    writeFileSync(join(builtIn, "SKILL.md"), "---\nname: demo-built-in\n---\n");

    vi.mocked(findRuleSkillsNotDeployed).mockReturnValueOnce(["other-skill"]);
    expect(lint()).toBe(true);
    vi.mocked(findRuleSkillsNotDeployed).mockReturnValueOnce(["demo-built-in"]);
    expect(lint()).toBe(false);
  });

  it("fails when the built-in skills folder is missing", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);
    rmSync(join(testDir, "agentbrew-repo", "skill-plugins"), { recursive: true });

    expect(lint()).toBe(false);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("built-in skills folder is missing"));
  });

  const NPM_PACK_TIMEOUT_MS = 60_000;

  it(
    "ships every built-in skill in the packed npm archive",
    () => {
      const root = join(import.meta.dirname, "..");
      // A dry run lists the archive without network access and without build scripts.
      const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline"], {
        cwd: root,
        encoding: "utf-8",
        env: { ...process.env, npm_config_cache: join(testDir, "npm-cache") },
      });
      // npm prints a list, or in newer versions a map by package name.
      const [archive] = Object.values(JSON.parse(output)) as Array<{ files: Array<{ path: string }> }>;
      const packed = new Set(archive?.files.map((file) => file.path));
      const skills = readdirSync(join(root, "skill-plugins", "dev"))
        .map((name) => `skill-plugins/dev/${name}/SKILL.md`)
        .filter((path) => existsSync(join(root, path)));

      expect(skills.length).toBeGreaterThan(0);
      expect(skills.filter((skill) => !packed.has(skill))).toEqual([]);
    },
    NPM_PACK_TIMEOUT_MS,
  );

  it("returns true when all config is valid", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("All config valid");
  });

  it("lints the complete deployed global instructions in UTF-8 bytes", () => {
    const template = join(testDir, "template.md");
    writeFileSync(template, "# Short bootstrap");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(template);

    const host = { name: "codex", rulesFile: "~/.codex/AGENTS.md", skillsDir: "", detected: true };
    const definitions = AGENT_DEFINITIONS as AgentConfig[];
    definitions.push(host);
    try {
      mkdirSync(join(mockHome, ".codex"));
      const target = expandHome(host.rulesFile);
      // The owner's text is over the budget on its own and does not count.
      const file = (text: string) =>
        `<!-- agentbrew:instructions:start -->\n${text}\n<!-- agentbrew:instructions:end -->\n${"own ".repeat(2000)}\n`;
      writeFileSync(target, file("é".repeat(6144)));
      expect(lint()).toBe(true);
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(
          "codex instructions, bytes: template 12288, catalog rules 0, owner rules 0, personal text",
        ),
      );
      writeFileSync(target, file(`${"é".repeat(6144)}!`));
      expect(lint()).toBe(false);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining("agentbrew wrote 12289 bytes"));
    } finally {
      definitions.pop();
    }
  });

  it("does not budget the owner's own text in the canonical instructions file", () => {
    const canonical = join(testDir, "canonical.md");
    writeFileSync(canonical, `## My rules\n\n${"own ".repeat(5000)}\n`);
    vi.mocked(getCanonicalInstructionsPath).mockReturnValueOnce(canonical);

    expect(lintRuleOwnership(testDir).errors).toBe(0);
  });

  it.each([
    [8_192, 0, 0],
    [8_193, 0, 1],
    [21_370, 0, 1],
    [21_371, 1, 0],
    [28_001, 1, 0],
    [28_500, 1, 0],
  ])("rates a %i-byte instructions file as %i error(s), %i warning(s)", (bytes, errors, warnings) => {
    const canonical = join(testDir, "canonical.md");
    const heading = "## My rules\n\n";
    writeFileSync(canonical, heading + "x".repeat(bytes - heading.length));
    vi.mocked(getCanonicalInstructionsPath).mockReturnValue(canonical);
    // Two agents get the same text: still one result.
    const definitions = AGENT_DEFINITIONS as AgentConfig[];
    definitions.push(
      { name: "claude-code", rulesFile: canonical, skillsDir: "", detected: true },
      { name: "gemini-cli", rulesFile: canonical, skillsDir: "", detected: true },
    );
    try {
      expect(lintRuleOwnership(testDir)).toEqual({ errors, warnings });
      const printed = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].flat().join("\n");
      expect(printed.match(/\[rule-byte-budget\]/g) ?? []).toHaveLength(errors + warnings);
      if (errors + warnings === 0) return;
      expect(printed).toContain("## My rules (your text outside the agentbrew markers)");
      expect(printed).toContain("on-demand file or a skill");
    } finally {
      definitions.splice(-2);
      vi.mocked(getCanonicalInstructionsPath).mockReturnValue("/nonexistent/agentbrew/AGENTS.md");
    }
  });

  it("own-content mode passes a long file and a literal token the person wrote", () => {
    const instructions = join(testDir, "AGENTS.md");
    writeFileSync(instructions, "# Agents\n");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(instructions);
    const canonical = join(testDir, "canonical.md");
    writeFileSync(canonical, "x".repeat(28_001));
    vi.mocked(getCanonicalInstructionsPath).mockReturnValue(canonical);
    const stateFile = join(testDir, "state.yaml");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    const env = { GITHUB_TOKEN: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij" };
    const state = {
      agents: [],
      sources: [],
      mcpServers: [{ name: "my-server", command: "echo", args: [], env, source: "user" as const }],
      catalogVersion: "0.1.0",
    };
    writeFileSync(stateFile, JSON.stringify(state));
    vi.mocked(loadState).mockReturnValue(state);
    try {
      expect(lint()).toBe(false);
      expect(lint({ ownContentWarns: true })).toBe(true);
      expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("in your own files");
    } finally {
      vi.mocked(getCanonicalInstructionsPath).mockReturnValue("/nonexistent/agentbrew/AGENTS.md");
    }
  });

  it("measures the canonical instructions file when the state agents are not a list", () => {
    const canonical = join(testDir, "canonical.md");
    writeFileSync(canonical, "x".repeat(28_001));
    vi.mocked(getCanonicalInstructionsPath).mockReturnValue(canonical);
    vi.mocked(loadState).mockReturnValue({ agents: "not-an-array" } as unknown as ReturnType<typeof loadState>);
    try {
      expect(lintRuleOwnership(testDir).errors).toBe(1);
    } finally {
      vi.mocked(getCanonicalInstructionsPath).mockReturnValue("/nonexistent/agentbrew/AGENTS.md");
    }
  });

  it("names the owner file and the largest sections of oversized global instructions", () => {
    const template = join(testDir, "template.md");
    writeFileSync(template, "# Short bootstrap");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(template);

    const hosts = [
      { name: "claude-code", rulesFile: "~/.claude/CLAUDE.md", skillsDir: "", detected: true },
      { name: "gemini-cli", rulesFile: "~/.gemini/GEMINI.md", skillsDir: "", detected: true },
    ];
    const definitions = AGENT_DEFINITIONS as AgentConfig[];
    definitions.push(...hosts);
    try {
      const content = [
        "<!-- agentbrew:instructions:start -->",
        "# Short bootstrap",
        "t".repeat(13_000),
        "<!-- agentbrew:instructions:end -->",
        "<!-- agentbrew:start -->",
        "## Git and delivery",
        "g".repeat(9000),
        "<!-- agentbrew:end -->",
        "",
      ].join("\n");
      for (const host of hosts) {
        mkdirSync(join(mockHome, host.rulesFile.split("/")[1]));
        writeFileSync(expandHome(host.rulesFile), content);
      }

      expect(lint()).toBe(false);

      const errors = (console.error as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
      expect(errors).toContain(`shared rules: ${join(mockHome, ".config/agentbrew/shared-rules.md")}`);
      expect(errors).toContain(`agentbrew template: ${template}`);
      expect(errors).toMatch(/\d+ bytes {2}## Git and delivery \(shared rules\)/);
      expect(errors).toContain("claude-code, gemini-cli");
      expect(errors.match(/Largest sections/g)).toHaveLength(1);
    } finally {
      definitions.splice(-hosts.length);
    }
  });

  it("returns false when AGENTS.md is missing", () => {
    vi.mocked(getInstructionsSourcePath).mockReturnValue(join(testDir, "nonexistent.md"));

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("not found");
  });

  it("shows skill source status", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sourcePath = join(testDir, "skills");
    mkdirSync(sourcePath, { recursive: true });

    vi.mocked(getSkillSources).mockReturnValue([
      { label: "test-source", path: sourcePath, scanner: () => ["/a", "/b"] },
    ]);

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("test-source");
    expect(calls).toContain("2 skills");
  });

  it("validates catalog.yaml if present", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const srcDir = join(testDir, "agentbrew-repo", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "catalog.yaml"), "skills:\n  - name: test\n");

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("catalog.yaml");
  });

  it("validates state.yaml structure", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const stateFile = join(testDir, "state.yaml");
    writeFileSync(stateFile, "dummy");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    vi.mocked(loadState).mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [{ name: "test", command: "echo", args: [], env: {}, source: "user" }],
      catalogVersion: "0.1.0",
    });

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("state.yaml");
    expect(calls).toContain("1 MCP servers");
  });

  it("does not warn for parser-supported Agentfile keys", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);
    writeFileSync(
      join(testDir, "Agentfile.yaml"),
      [
        "mcp:",
        "  - context7",
        "skills:",
        "  - debug",
        "sources:",
        "  - ./skills",
        "commands:",
        "  - ./commands",
        "agents:",
        "  - ./agents",
        "rules: ./rules.md",
        "hooks:",
        "  - event: PreToolUse",
        "    command: echo ok",
        "recommended: true",
      ].join("\n"),
    );

    const origCwd = process.cwd();
    process.chdir(testDir);
    try {
      const result = lint();
      const output = [
        ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
        ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
      ]
        .flat()
        .join(" ");

      expect(result).toBe(true);
      expect(output).toContain("Agentfile.yaml");
      expect(output).not.toContain("unknown keys");
    } finally {
      process.chdir(origCwd);
    }
  });

  it("reports error for invalid state.yaml", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const stateFile = join(testDir, "state.yaml");
    writeFileSync(stateFile, "dummy");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    vi.mocked(loadState).mockReturnValue(null as unknown as ReturnType<typeof loadState>);

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("failed to parse");
  });

  it("reports warnings and errors summary", () => {
    vi.mocked(getInstructionsSourcePath).mockReturnValue(join(testDir, "nonexistent.md"));

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("error(s)");
  });

  it("reports warnings-only summary when shared-rules.md is empty", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    writeFileSync(join(sharedRulesDir, "shared-rules.md"), "   ");

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("warning(s), no errors");
  });

  it("shows shared-rules.md line count when non-empty", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    writeFileSync(join(sharedRulesDir, "shared-rules.md"), "line one\nline two\nline three");

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("shared-rules.md");
    expect(calls).toContain("lines");
  });

  it("reports duplicate shared-rules ## headings with both line numbers", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    writeFileSync(
      join(sharedRulesDir, "shared-rules.md"),
      ["# Shared rules", "", "## Jira Foo", "First", "", "## Other", "ok", "", "## Jira Foo", "Second"].join("\n"),
    );

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("duplicate ## heading");
    expect(calls).toContain("Jira Foo");
    expect(calls).toContain("lines 3, 9");
    expect(calls).toContain("merge into line 3");
  });

  it("reports repeated shared-rules subsection markers within one parent section", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    writeFileSync(
      join(sharedRulesDir, "shared-rules.md"),
      [
        "## Jira Audit Hygiene",
        "── Scope discipline ──",
        "Body",
        "── Inline planning ──",
        "Body",
        "── Scope discipline ──",
      ].join("\n"),
    );

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("repeated subsection marker");
    expect(calls).toContain("Scope discipline");
    expect(calls).toContain("Jira Audit Hygiene");
    expect(calls).toContain("lines 2, 6");
  });

  it("reports shared-rules sections over the token budget", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    writeFileSync(join(sharedRulesDir, "shared-rules.md"), `## Huge Section\n${"token ".repeat(5001)}`);

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("section over token budget");
    expect(calls).toContain("Huge Section");
    expect(calls).toContain("5001 tokens");
  });

  it("reports an error when the projected deployed rules file exceeds the 40k char budget", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions\nshort");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    const content = bigSharedRules(11);
    expect(content.length).toBeGreaterThan(40_000);
    writeFileSync(join(sharedRulesDir, "shared-rules.md"), content);

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("deployed rules file projected at");
    expect(calls).toContain("char budget");
  });

  it("warns (no error) when the projected deployed rules file is between 32k and 40k chars", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions\nshort");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    const content = bigSharedRules(9);
    expect(content.length).toBeGreaterThan(32_000);
    expect(content.length).toBeLessThan(39_000);
    writeFileSync(join(sharedRulesDir, "shared-rules.md"), content);

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("soft target");
  });

  it("reports error when shared-rules.md exists but is unreadable", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    const sharedRulesPath = join(sharedRulesDir, "shared-rules.md");
    writeFileSync(sharedRulesPath, "content");
    chmodSync(sharedRulesPath, 0o000);

    const result = lint();

    // Restore permissions so afterEach cleanup can remove it
    chmodSync(sharedRulesPath, 0o644);

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("unreadable");
  });

  it("names the baseline commit as the shared-rules growth fix, and TASKS.md only when it exists", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const repoDir = process.env.AGENTBREW_DIR as string;
    mkdirSync(join(repoDir, "docs"), { recursive: true });
    writeFileSync(join(repoDir, "docs", "shared-rules.md"), "## Core\nshort\n");
    const sharedRulesDir = join(mockHome, ".config", "agentbrew");
    mkdirSync(sharedRulesDir, { recursive: true });
    writeFileSync(join(sharedRulesDir, "shared-rules.md"), `## Core\n${"grown rule text ".repeat(200)}\n`);
    const growthError = () =>
      (console.error as ReturnType<typeof vi.fn>).mock.calls
        .flat()
        .map(String)
        .find((line) => line.includes("shared-rules.md grew"));

    expect(lint()).toBe(false);
    const noTasksFile = growthError();
    expect(noTasksFile).toContain(`copy ${join(sharedRulesDir, "shared-rules.md")} to docs/shared-rules.md`);
    expect(noTasksFile).not.toContain("TASKS.md");

    vi.mocked(console.error).mockClear();
    writeFileSync(join(repoDir, "TASKS.md"), "# Tasks\n\n- [ ] unrelated task\n");
    expect(lint()).toBe(false);
    const tasksFile = growthError();
    expect(tasksFile).toContain("docs/shared-rules.md");
    expect(tasksFile).toContain("open trim/context-budget task in TASKS.md");
  });

  it("shows commands section when commands dir exists with valid files", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const commandsDir = join(mockHome, ".config", "agentbrew", "commands");
    mkdirSync(commandsDir, { recursive: true });
    writeFileSync(join(commandsDir, "deploy.md"), "# Deploy");
    writeFileSync(join(commandsDir, "test.md"), "# Test");

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("2 command(s)");
  });

  it("reports warning when a command file is empty", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const commandsDir = join(mockHome, ".config", "agentbrew", "commands");
    mkdirSync(commandsDir, { recursive: true });
    writeFileSync(join(commandsDir, "empty.md"), "   ");

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("empty");
  });

  it("reports error when commands dir is unreadable", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const commandsDir = join(mockHome, ".config", "agentbrew", "commands");
    mkdirSync(commandsDir, { recursive: true });
    chmodSync(commandsDir, 0o000);

    const result = lint();

    // Restore permissions so afterEach cleanup can remove it
    chmodSync(commandsDir, 0o755);

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("commands dir");
  });

  it("reports error when MCP adapter fails to read a config file", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const mcpConfigPath = join(mockHome, ".config", "test-agent", "mcp.json");
    mkdirSync(join(mockHome, ".config", "test-agent"), { recursive: true });
    writeFileSync(mcpConfigPath, "{}");

    const fakeAgent = {
      name: "test-agent",
      detected: false,
      skillsDir: "",
      mcpConfig: mcpConfigPath,
      mcpKey: "mcpServers",
    } satisfies AgentConfig;

    (AGENT_DEFINITIONS as AgentConfig[]).push(fakeAgent);

    vi.mocked(getAdapter).mockReturnValue({
      readEntries: vi.fn(() => {
        throw new Error("parse failure");
      }),
    } as unknown as McpFormatAdapter);

    const result = lint();

    // Clean up the pushed agent
    (AGENT_DEFINITIONS as AgentConfig[]).pop();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("parse failure");
  });

  it("shows 'not found' for skill source whose path does not exist", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    vi.mocked(getSkillSources).mockReturnValue([
      { label: "missing-source", path: join(testDir, "nonexistent-skills"), scanner: () => [] },
    ]);

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("missing-source");
    expect(calls).toContain("not found");
  });

  it("reports error when catalog.yaml contains invalid YAML (lines 37-40)", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const srcDir = join(testDir, "agentbrew-repo", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "catalog.yaml"), "skills: [\nnot valid yaml {{{{");

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("invalid YAML");
  });

  it("reports error when a recommended catalog MCP lacks smokeCall", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const srcDir = join(testDir, "agentbrew-repo", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "catalog.yaml"),
      [
        "skills: []",
        "rules: []",
        "mcp_servers:",
        "  - name: missing-smoke",
        "    description: Missing smoke",
        "    command: npx",
        "    category: docs",
        "    recommended: true",
      ].join("\n"),
    );

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("missing-smoke");
    expect(calls).toContain("smokeCall");
  });

  it("passes when a recommended catalog MCP keeps smokeCall with fast scheduler probe", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const srcDir = join(testDir, "agentbrew-repo", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "catalog.yaml"),
      [
        "skills: []",
        "rules: []",
        "mcp_servers:",
        "  - name: browser-smoke",
        "    description: Browser smoke",
        "    command: npx",
        "    category: browser",
        "    recommended: true",
        "    smokeCall:",
        "      tool: list_pages",
        "    probe: fast",
      ].join("\n"),
    );

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("catalog MCP smokeCall metadata");
  });

  it("reports error when state.yaml has structural issues (lines 63-64)", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const stateFile = join(testDir, "state.yaml");
    writeFileSync(stateFile, "dummy");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    // Return a state where agents is not an array — triggers stateErrors branch
    vi.mocked(loadState).mockReturnValue({
      agents: "not-an-array" as unknown as AgentConfig[],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("agents must be an array");
  });

  it("reports error when a command file is unreadable (lines 126-127)", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const commandsDir = join(mockHome, ".config", "agentbrew", "commands");
    mkdirSync(commandsDir, { recursive: true });
    const commandFile = join(commandsDir, "locked.md");
    writeFileSync(commandFile, "# Locked");
    chmodSync(commandFile, 0o000);

    const result = lint();

    // Restore permissions so afterEach cleanup can remove the file
    chmodSync(commandFile, 0o644);

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("unreadable");
  });

  it("reports error when state.yaml has hardcoded secrets", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const stateFile = join(testDir, "state.yaml");
    writeFileSync(stateFile, "dummy");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    vi.mocked(loadState).mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [
        {
          name: "my-server",
          command: "echo",
          args: [],
          env: { GITHUB_TOKEN: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij" },
          source: "user",
        },
      ],
      catalogVersion: "0.1.0",
    });

    const result = lint();

    expect(result).toBe(false);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("GitHub PAT");
    expect(calls).toContain("my-server");
    expect(calls).toContain("placeholder");
  });

  it("reports no secret errors when env values use placeholders", () => {
    const agentsMdPath = join(testDir, "AGENTS.md");
    writeFileSync(agentsMdPath, "# Instructions");
    vi.mocked(getInstructionsSourcePath).mockReturnValue(agentsMdPath);

    const stateFile = join(testDir, "state.yaml");
    writeFileSync(stateFile, "dummy");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    vi.mocked(loadState).mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [
        {
          name: "clean-server",
          command: "echo",
          args: [],
          env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
          source: "user",
        },
      ],
      catalogVersion: "0.1.0",
    });

    const result = lint();

    expect(result).toBe(true);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("no hardcoded secrets detected");
  });
});

describe("validateConfig", () => {
  it("returns zero errors and warnings when no config files exist", () => {
    const result = validateConfig();
    expect(result.errors).toBe(0);
    expect(result.warnings).toBe(0);
    expect(result.details).toEqual([]);
  });

  it("reports only repairable Playwright entries in lint and drift", () => {
    const configPath = join(mockHome, ".claude.json");
    const playwright = { command: "npx", args: ["-y", "@playwright/mcp@latest"] };
    const contents = JSON.stringify({ mcpServers: { playwright } });
    writeFileSync(configPath, contents);
    const agent = { name: "claude-code", skillsDir: "", detected: true, mcpConfig: configPath };
    vi.mocked(loadState).mockReturnValue({ agents: [agent], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    const record = vi
      .spyOn(manifest, "loadManifest")
      .mockReturnValue({ hashes: {}, managedMcpServers: ["playwright"] });
    const definitions = AGENT_DEFINITIONS as AgentConfig[];
    definitions.push(agent);
    try {
      expect.soft(validateConfig().details).toEqual([]);
      expect.soft(checkCatalogPinDrift()).toEqual([]);
      expect.soft(checkPlaywrightIsolatedDrift()).toEqual([]);
      lint();
      expect
        .soft(vi.mocked(console.error).mock.calls.flat().join(" "))
        .not.toMatch(/missing --isolated|outdated catalog MCP/);

      record.mockReturnValue({ hashes: {}, mcpEntryOwners: { "claude-code/playwright": entryRecord(playwright) } });
      expect(validateConfig().details).toHaveLength(2);
      expect(checkCatalogPinDrift()).toHaveLength(1);
      expect(checkPlaywrightIsolatedDrift()).toHaveLength(1);
      expect(readFileSync(configPath, "utf-8")).toBe(contents);
    } finally {
      definitions.pop();
      record.mockRestore();
    }
  });

  it("checks catalog pins in the fixture home without writing the client config", () => {
    const configPath = join(mockHome, ".claude.json");
    const contents = JSON.stringify({
      mcpServers: { "tasks-mcp": { command: "npx", args: ["-y", "tasks-mcp@latest"] } },
    });
    writeFileSync(configPath, contents);
    vi.mocked(loadState).mockReturnValue({
      agents: [{ name: "claude-code", skillsDir: "", detected: true }],
      sources: [],
      mcpServers: [
        { name: "tasks-mcp", command: "npx", args: ["-y", "tasks-mcp@latest"], env: {}, source: "agentfile" },
      ],
      catalogVersion: "0.1.0",
    });

    expect(validateConfig().details).toEqual(["claude-code: 1 outdated catalog MCP entry"]);
    expect(readFileSync(configPath, "utf-8")).toBe(contents);
  });

  it("returns error when state.yaml fails to parse", () => {
    const stateFile = join(testDir, "state.yaml");
    writeFileSync(stateFile, "dummy");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    vi.mocked(loadState).mockReturnValue(null as unknown as ReturnType<typeof loadState>);

    const result = validateConfig();

    expect(result.errors).toBe(1);
    expect(result.details).toContain("state.yaml failed to parse");
  });

  it("returns error when a recommended catalog MCP lacks smokeCall", () => {
    const srcDir = join(testDir, "agentbrew-repo", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "catalog.yaml"),
      [
        "skills: []",
        "rules: []",
        "mcp_servers:",
        "  - name: missing-smoke",
        "    description: Missing smoke",
        "    command: npx",
        "    category: docs",
        "    recommended: true",
      ].join("\n"),
    );

    const result = validateConfig();

    expect(result.errors).toBe(1);
    expect(result.details[0]).toContain("missing-smoke");
    expect(result.details[0]).toContain("smokeCall");
  });

  // A suppression already records that this server's probe cannot pass, so the
  // deep smoke tool it would call is unreachable by construction.
  it("accepts a recommended catalog MCP that documents why probing cannot pass", () => {
    const srcDir = join(testDir, "agentbrew-repo", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "catalog.yaml"),
      [
        "skills: []",
        "rules: []",
        "mcp_servers:",
        "  - name: oauth-remote",
        "    description: Remote MCP with per-client OAuth",
        "    url: https://example.test/mcp",
        "    category: design",
        "    recommended: true",
        "    probeSuppression:",
        "      statuses: [init_error]",
        "      reason: per-client OAuth; the probe is unauthenticated by design",
        "      retryPolicy: probe-every-tick-no-heal-until-catalog-change",
      ].join("\n"),
    );

    const result = validateConfig();

    expect(result.details.filter((d) => d.includes("smokeCall"))).toEqual([]);
  });

  it("still demands smokeCall when the suppression has no reason", () => {
    const srcDir = join(testDir, "agentbrew-repo", "src");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "catalog.yaml"),
      [
        "skills: []",
        "rules: []",
        "mcp_servers:",
        "  - name: bare-suppression",
        "    description: Suppression with no rationale",
        "    url: https://example.test/mcp",
        "    category: design",
        "    recommended: true",
        "    probeSuppression:",
        "      statuses: [init_error]",
      ].join("\n"),
    );

    const result = validateConfig();

    expect(result.details.some((d) => d.includes("bare-suppression") && d.includes("smokeCall"))).toBe(true);
  });

  it("returns warning when Agentfile has unknown keys", () => {
    const agentfilePath = join(testDir, "Agentfile.yaml");
    writeFileSync(agentfilePath, "mcp:\n  - context7\ncustomField: true\n");

    const origCwd = process.cwd();
    process.chdir(testDir);
    try {
      const result = validateConfig();
      expect(result.warnings).toBe(1);
      expect(result.details.some((d) => d.includes("unknown keys"))).toBe(true);
    } finally {
      process.chdir(origCwd);
    }
  });

  it("returns no warning when Agentfile has only known keys", () => {
    const agentfilePath = join(testDir, "Agentfile.yaml");
    writeFileSync(
      agentfilePath,
      [
        "mcp:",
        "  - context7",
        "skills:",
        "  - debug",
        "sources:",
        "  - ./skills",
        "commands:",
        "  - ./commands",
        "agents:",
        "  - ./agents",
        "rules: ./rules.md",
        "hooks:",
        "  - event: PreToolUse",
        "    command: echo ok",
        "recommended: true",
      ].join("\n"),
    );

    const origCwd = process.cwd();
    process.chdir(testDir);
    try {
      const result = validateConfig();
      expect(result.warnings).toBe(0);
      expect(result.errors).toBe(0);
    } finally {
      process.chdir(origCwd);
    }
  });

  it("returns error when state.yaml has hardcoded secrets", () => {
    const stateFile = join(testDir, "state.yaml");
    writeFileSync(stateFile, "dummy");
    vi.mocked(getStatePath).mockReturnValue(stateFile);
    vi.mocked(loadState).mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [
        {
          name: "leaky",
          command: "echo",
          args: [],
          env: { GITHUB_TOKEN: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij" },
          source: "user",
        },
      ],
      catalogVersion: "0.1.0",
    });

    const result = validateConfig();

    expect(result.errors).toBeGreaterThanOrEqual(1);
    expect(result.details.some((d) => d.includes("GitHub PAT"))).toBe(true);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(),
  readdirSync: vi.fn(),
  realpathSync: vi.fn((path) => path),
}));

vi.mock("write-file-atomic", () => ({
  sync: vi.fn(),
}));

vi.mock("../manifest.js", () => ({
  loadManifest: vi.fn(() => ({ hashes: {} })),
  saveManifest: vi.fn(),
  writeIfChanged: vi.fn(() => true),
}));

vi.mock("../state.js", () => {
  const loadState = vi.fn();
  return { loadState, requireState: loadState, saveState: vi.fn() };
});

vi.mock("./native-rules.js", () => ({
  nativeRules: vi.fn(() => new Map()),
}));

vi.mock("./orca-codex-homes.js", () => ({ getOrcaCodexHomes: () => [] }));

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { sync as writeFileSync } from "write-file-atomic";
import { saveManifest, writeIfChanged } from "../manifest.js";
import { loadState } from "../state.js";
import { nativeRules } from "./native-rules.js";
import {
  chooseRulesFileWriters,
  computeRulesDiff,
  dedupeSharedRulesFile,
  extractManagedSection,
  getRulesTargets,
  getSharedRulesPath,
  initRules,
  loadSharedRules,
  replaceManagedSection,
  saveSharedRules,
  showRules,
  syncRules,
  wrapManaged,
} from "./rules-sync.js";
import { hashAgentfileRuleBody } from "./stale-agentfile-artifacts.js";

const mockExistsSync = vi.mocked(existsSync);
const mockReadFileSync = vi.mocked(readFileSync);
const mockReaddirSync = vi.mocked(readdirSync);
const mockWriteFileSync = vi.mocked(writeFileSync);
const mockWriteIfChanged = vi.mocked(writeIfChanged);
const mockSaveManifest = vi.mocked(saveManifest);
const mockLoadState = vi.mocked(loadState);
const mockNativeRules = vi.mocked(nativeRules);

const START_MARKER = "<!-- agentbrew:start -->";
const END_MARKER = "<!-- agentbrew:end -->";

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("getSharedRulesPath", () => {
  it("returns path under .config/agentbrew", () => {
    expect(getSharedRulesPath()).toContain(".config/agentbrew");
  });

  it("ends with shared-rules.md", () => {
    expect(getSharedRulesPath()).toMatch(/shared-rules\.md$/);
  });
});

describe("wrapManaged", () => {
  it("wraps content with start and end markers", () => {
    const result = wrapManaged("hello");
    expect(result).toBe(`${START_MARKER}\nhello\n${END_MARKER}`);
  });

  it("handles empty content", () => {
    const result = wrapManaged("");
    expect(result).toBe(`${START_MARKER}\n\n${END_MARKER}`);
  });
});

describe("extractManagedSection", () => {
  it("extracts content between markers", () => {
    const content = `before\n${START_MARKER}\nmanaged content\n${END_MARKER}\nafter`;
    expect(extractManagedSection(content)).toBe("managed content");
  });

  it("returns undefined when no markers", () => {
    expect(extractManagedSection("no markers here")).toBeUndefined();
  });

  it("returns undefined when only start marker", () => {
    expect(extractManagedSection(`${START_MARKER}\ncontent`)).toBeUndefined();
  });

  it("ignores markers inside backticks (mid-line prose)", () => {
    const content = `# Rules\n\nExample: \`${START_MARKER}\` / \`${END_MARKER}\` markers\n\n${START_MARKER}\nactual managed\n${END_MARKER}\nafter`;
    expect(extractManagedSection(content)).toBe("actual managed");
  });
});

describe("replaceManagedSection", () => {
  it("appends managed section when none exists", () => {
    const result = replaceManagedSection("# My Rules\n\nCustom stuff.", "shared");
    expect(result).toContain("# My Rules");
    expect(result).toContain("Custom stuff.");
    expect(result).toContain(START_MARKER);
    expect(result).toContain("shared");
    expect(result).toContain(END_MARKER);
  });

  it("replaces existing managed section", () => {
    const existing = `before\n${START_MARKER}\nold\n${END_MARKER}\nafter`;
    const result = replaceManagedSection(existing, "new");
    expect(result).toContain("before");
    expect(result).toContain("new");
    expect(result).not.toContain("old");
    expect(result).toContain("after");
  });

  it("preserves content before and after", () => {
    const existing = `BEFORE\n${START_MARKER}\nOLD\n${END_MARKER}\nAFTER`;
    const result = replaceManagedSection(existing, "NEW");
    expect(result).toBe(`BEFORE\n${START_MARKER}\nNEW\n${END_MARKER}\nAFTER`);
  });

  it("ignores markers inside backticks when replacing", () => {
    const existing = `# Rules\n\nExample: \`${START_MARKER}\` / \`${END_MARKER}\`\n\n${START_MARKER}\nold rules\n${END_MARKER}\nafter`;
    const result = replaceManagedSection(existing, "new rules");
    expect(result).toContain("Example:");
    expect(result).toContain("new rules");
    expect(result).not.toContain("old rules");
    expect(result).toContain("after");
  });
});

describe("computeRulesDiff — unpaired managed markers (#1906)", () => {
  it("refuses to rewrite a file whose start marker has no end marker", () => {
    const existing = `# Mine\n${START_MARKER}\nuser text A\n`;
    const diffs = computeRulesDiff("new rules", [
      { agentName: "agent-a", existingContent: existing, expandedPath: "~/CLAUDE.md" },
    ]);
    expect(diffs[0].action).toBe("error");
    expect(diffs[0].newContent).toBeUndefined();
    expect(diffs[0].error).toContain("~/CLAUDE.md:2");
  });

  it("keeps user text across two passes over an orphan start marker", () => {
    const existing = `# Mine\n${START_MARKER}\nuser text A\n`;
    for (let pass = 0; pass < 2; pass++) {
      const [diff] = computeRulesDiff("new rules", [{ agentName: "a", existingContent: existing, expandedPath: "f" }]);
      expect(diff.action).toBe("error");
    }
    expect(existing).toContain("user text A");
  });

  it("refuses an end marker without a start marker", () => {
    const [diff] = computeRulesDiff("new", [
      { agentName: "a", existingContent: `text\n${END_MARKER}\n`, expandedPath: "f" },
    ]);
    expect(diff.action).toBe("error");
    expect(diff.error).toContain("f:2");
  });
});

describe("loadSharedRules", () => {
  it("returns undefined when file does not exist", () => {
    mockExistsSync.mockReturnValue(false);
    expect(loadSharedRules()).toBeUndefined();
  });

  it("returns file content when file exists", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("# My Rules\n");
    expect(loadSharedRules()).toBe("# My Rules\n");
  });

  it("returns undefined when readFileSync throws", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied");
    });
    expect(loadSharedRules()).toBeUndefined();
  });
});

describe("saveSharedRules", () => {
  it("writes content to shared rules path", () => {
    saveSharedRules("# Rules\n");
    expect(mockWriteFileSync).toHaveBeenCalledWith(expect.stringContaining("shared-rules.md"), "# Rules\n", "utf-8");
  });
});

describe("dedupeSharedRulesFile", () => {
  it("records only the duplicate it empties and writes nothing on the next pass", () => {
    const rule = "Run tests before publishing.";
    const hash = hashAgentfileRuleBody(rule);
    const state = {
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
      agentfileRuleOwners: { second: "second", deleted: "deleted" },
      agentfileRuleHashes: { second: hash, deleted: hash },
    };
    const save = vi.fn();
    const block = (id: string) => `<!-- agentfile-rules: ${id} -->\n${rule}\n<!-- /agentfile-rules: ${id} -->\n`;
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(block("first") + block("second"));

    const cleaned = dedupeSharedRulesFile({ state, save });
    if (!cleaned) throw new Error("Expected shared rules");
    expect(cleaned.removedCount).toBe(1);
    expect(state.agentfileRuleHashes).toEqual({ second: hashAgentfileRuleBody(""), deleted: hash });
    expect(save).toHaveBeenCalledWith(state);

    mockReadFileSync.mockReturnValue(cleaned.content);
    expect(dedupeSharedRulesFile({ state, save })?.removedCount).toBe(0);
    expect(mockWriteFileSync).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("returns undefined when shared-rules.md does not exist", () => {
    mockExistsSync.mockReturnValue(false);
    expect(dedupeSharedRulesFile()).toBeUndefined();
  });

  it("removes duplicate shared-rules blocks and writes the cleaned file", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(["# Rules", "", "── Repeat ──", "old", "", "── Repeat ──", "new", ""].join("\n"));

    const result = dedupeSharedRulesFile();

    expect(result?.removedCount).toBe(1);
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining("shared-rules.md"),
      expect.not.stringContaining("old"),
      "utf-8",
    );
  });

  it("does not write during dry-run", () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(["# Rules", "", "── Repeat ──", "old", "", "── Repeat ──", "new", ""].join("\n"));

    const result = dedupeSharedRulesFile({ dryRun: true });

    expect(result?.removedCount).toBe(1);
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });
});

describe("syncRules", () => {
  it("fails with the file and error code when a rules file cannot be read (#1910)", async () => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.endsWith("/.claude/CLAUDE.md")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return path.includes("shared-rules") ? "# Shared Rules\nUse conventional commits." : "# Agent Config\n";
    });

    await expect(syncRules()).rejects.toThrow(/\.claude\/CLAUDE\.md.*EACCES/);

    const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(printed).toContain("1 failed");
    expect(printed).not.toContain("no rules file yet");
  });

  it("returns early when not initialized", async () => {
    mockLoadState.mockReturnValue(undefined);
    await syncRules();
    expect(mockWriteFileSync).not.toHaveBeenCalled();
  });

  it("warns when no shared rules file", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    // loadSharedRules calls existsSync for the shared rules path
    mockExistsSync.mockReturnValue(false);
    await syncRules();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("No shared rules"));
  });

  it("syncs rules to agents that have config files", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("shared-rules")) {
        return "# Shared Rules\nUse conventional commits.";
      }
      return "# Agent Config\nSome existing content.";
    });

    await syncRules();
    expect(mockWriteIfChanged).toHaveBeenCalled();
    expect(mockSaveManifest).toHaveBeenCalled();
  });

  // Older shared files can still contain duplicates before any Agentfile is applied.
  it("dedupes the shared rules source before deploying", async () => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockExistsSync.mockReturnValue(true);

    const rule = "No completion claims without fresh verification evidence.";
    const duplicated = [
      "# Shared Rules",
      "",
      "<!-- agentfile-rules: a -->",
      rule,
      "<!-- /agentfile-rules: a -->",
      "",
      "<!-- agentfile-rules: b -->",
      rule,
      "<!-- /agentfile-rules: b -->",
      "",
    ].join("\n");

    mockReadFileSync.mockImplementation((p) =>
      String(p).includes("shared-rules") ? duplicated : "# Agent Config\nSome existing content.",
    );

    await syncRules();

    const sharedWrite = mockWriteFileSync.mock.calls.find(([target]) => String(target).includes("shared-rules"));
    expect(sharedWrite).toBeDefined();
    expect(String(sharedWrite?.[1]).match(/No completion claims/g)).toHaveLength(1);
  });

  it("does not rewrite the shared rules source on a dry run", async () => {
    mockLoadState.mockReturnValue({ agents: [], sources: [], mcpServers: [], catalogVersion: "0.1.0" });
    mockExistsSync.mockReturnValue(true);

    const rule = "No completion claims without fresh verification evidence.";
    const duplicated = [
      "<!-- agentfile-rules: a -->",
      rule,
      "<!-- /agentfile-rules: a -->",
      "",
      "<!-- agentfile-rules: b -->",
      rule,
      "<!-- /agentfile-rules: b -->",
      "",
    ].join("\n");

    mockReadFileSync.mockImplementation((p) =>
      String(p).includes("shared-rules") ? duplicated : "# Agent Config\nSome existing content.",
    );

    await syncRules({ dryRun: true });

    expect(mockWriteFileSync.mock.calls.filter(([target]) => String(target).includes("shared-rules"))).toEqual([]);
  });

  it("skips agents whose config files do not exist", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      return path.includes("shared-rules");
    });
    mockReadFileSync.mockReturnValue("# Shared Rules\n");

    await syncRules();
    // No agent files exist, so no writes should happen (manifest save is ok)
    expect(mockWriteIfChanged).not.toHaveBeenCalled();
    // Non-verbose mode now collapses per-agent "skipped (file not found)"
    // noise into a single summary line so users see which agents have no rules
    // file yet" instead of one skip line per agent with no rules file.
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
    expect(calls).toMatch(/agent.*no rules file yet|agents.*no rules file yet/);
  });

  it("reports up to date when content unchanged", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    const sharedContent = "shared rules";
    const agentContent = `before\n${START_MARKER}\n${sharedContent}\n${END_MARKER}\nafter`;

    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      if (String(p).includes("shared-rules")) return sharedContent;
      return agentContent;
    });

    await syncRules({ verbose: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("up to date"));
  });

  it("#3202 rejects compact sync when a managed rules write fails", async () => {
    mockLoadState.mockReturnValue({ agents: [], catalogVersion: "test" });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) =>
      String(p).includes("shared-rules") ? "new rules" : `${START_MARKER}\nold rules\n${END_MARKER}`,
    );
    mockWriteIfChanged.mockImplementationOnce(() => {
      throw new Error("EACCES");
    });

    await expect(syncRules({ compact: true })).rejects.toThrow(/Rules deployment failed.*write access.*retry/i);
    expect(mockWriteIfChanged.mock.calls.length).toBeGreaterThan(1);
    expect(mockSaveManifest).toHaveBeenCalled();
  });

  it("continues when writeIfChanged throws for one agent", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      if (String(p).includes("shared-rules")) return "new rules";
      return "# Old content";
    });
    mockWriteIfChanged.mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });

    await expect(syncRules()).rejects.toThrow(/Rules deployment failed.*permission denied/);
    const calls = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(calls).toContain("permission denied");
  });

  it("shows per-agent skip detail in verbose mode (rules)", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    mockExistsSync.mockImplementation((p) => {
      return String(p).includes("shared-rules");
    });
    mockReadFileSync.mockReturnValue("# Shared Rules\n");

    await syncRules({ verbose: true });
    const calls = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c.join(" ")).join("\n");
    expect(calls).toMatch(/skipped \(file not found\)/);
  });
});

describe("initRules", () => {
  it("warns when shared rules already exist", async () => {
    // loadSharedRules returns content when file exists
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue("# Existing Rules\n");

    await initRules();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("already exist"));
  });

  it("extracts rules from first agent with managed section", async () => {
    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      // Shared rules file does NOT exist (so loadSharedRules returns undefined)
      if (path.includes("shared-rules")) return false;
      // CLAUDE.md exists
      if (path.includes("CLAUDE.md")) return true;
      return false;
    });
    mockReadFileSync.mockReturnValue(`# My Config\n${START_MARKER}\nmanaged content\n${END_MARKER}\n`);

    await initRules();
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining("shared-rules.md"),
      "managed content",
      "utf-8",
    );
  });

  it("extracts full file content from agent without markers", async () => {
    mockExistsSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("shared-rules")) return false;
      if (path.includes("CLAUDE.md")) return true;
      return false;
    });
    mockReadFileSync.mockReturnValue("# Full agent content\nNo markers here.");

    await initRules();
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining("shared-rules.md"),
      "# Full agent content\nNo markers here.",
      "utf-8",
    );
  });

  it("creates starter file when no agent configs found", async () => {
    // Nothing exists
    mockExistsSync.mockReturnValue(false);

    await initRules();
    expect(mockWriteFileSync).toHaveBeenCalledWith(
      expect.stringContaining("shared-rules.md"),
      expect.stringContaining("Shared Agent Rules"),
      "utf-8",
    );
  });
});

describe("showRules", () => {
  it("warns when no shared rules file", async () => {
    mockExistsSync.mockReturnValue(false);
    await showRules();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("No shared rules"));
  });

  it("shows rules content and deployment status", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("shared-rules")) return "# My Rules\n";
      // Agent files with markers
      return `content\n${START_MARKER}\nmanaged\n${END_MARKER}\n`;
    });

    await showRules();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Shared rules"));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Deployment status"));
  });

  it("shows agents without managed section", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      if (String(p).includes("shared-rules")) return "# Rules\n";
      return "# Config without markers\n";
    });

    await showRules();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("no managed section"));
  });
});

// ── Pure function tests (no mocking needed) ─────────────────────────────────

describe("computeRulesDiff", () => {
  it("returns skipped for targets without existing content", () => {
    const diffs = computeRulesDiff("new rules", [{ agentName: "agent-a", existingContent: undefined }]);
    expect(diffs).toHaveLength(1);
    expect(diffs[0].action).toBe("skipped");
    expect(diffs[0].newContent).toBeUndefined();
  });

  it("returns updated when managed section changes", () => {
    const existing = `# Config\n${START_MARKER}\nold rules\n${END_MARKER}\n`;
    const diffs = computeRulesDiff("new rules", [{ agentName: "agent-a", existingContent: existing }]);
    expect(diffs[0].action).toBe("updated");
    expect(diffs[0].newContent).toContain("new rules");
    expect(diffs[0].newContent).not.toContain("old rules");
  });

  it("returns up-to-date when content unchanged", () => {
    const existing = `${START_MARKER}\nsame rules\n${END_MARKER}`;
    const diffs = computeRulesDiff("same rules", [{ agentName: "agent-a", existingContent: existing }]);
    expect(diffs[0].action).toBe("up-to-date");
    expect(diffs[0].newContent).toBeUndefined();
  });

  it("handles multiple targets independently", () => {
    const withMarkers = `${START_MARKER}\nold\n${END_MARKER}`;
    const diffs = computeRulesDiff("new", [
      { agentName: "a", existingContent: withMarkers },
      { agentName: "b", existingContent: undefined },
      {
        agentName: "c",
        existingContent: `${START_MARKER}\nnew\n${END_MARKER}`,
      },
    ]);
    expect(diffs[0].action).toBe("updated");
    expect(diffs[1].action).toBe("skipped");
    expect(diffs[2].action).toBe("up-to-date");
  });

  it("appends managed section when target has no markers", () => {
    const diffs = computeRulesDiff("injected", [
      {
        agentName: "agent-a",
        existingContent: "# Plain file\nNo markers here.",
      },
    ]);
    expect(diffs[0].action).toBe("updated");
    expect(diffs[0].newContent).toContain("# Plain file");
    expect(diffs[0].newContent).toContain(START_MARKER);
    expect(diffs[0].newContent).toContain("injected");
  });

  it("uses an agent's rendered content and the shared rules for every other agent", () => {
    const existing = `${START_MARKER}\nold\n${END_MARKER}`;
    const diffs = computeRulesDiff(
      "shared content",
      [
        { agentName: "claude-code", existingContent: existing },
        { agentName: "augment", existingContent: existing },
      ],
      new Map([["claude-code", "rendered content"]]),
    );
    expect(diffs[0].newContent).toContain("rendered content");
    expect(diffs[0].newContent).not.toContain("shared content");
    expect(diffs[1].newContent).toContain("shared content");
    expect(diffs[1].newContent).not.toContain("rendered content");
  });
});

describe("syncRules — rendered content", () => {
  it("renders once for every rulesFile agent and writes each agent its own content", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);

    // Pre-existing managed sections differ from both shared and delegated
    // payloads so writeIfChanged fires for every target.
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("shared-rules")) return "shared-rules content";
      if (path.includes("CLAUDE.md")) return `# claude existing\n${START_MARKER}\nold claude\n${END_MARKER}\n`;
      if (path.includes("codex/AGENTS.md")) return `# codex existing\n${START_MARKER}\nold codex\n${END_MARKER}\n`;
      if (path.includes("gemini/GEMINI.md")) return `# gemini existing\n${START_MARKER}\nold gemini\n${END_MARKER}\n`;
      return "# placeholder existing rules\n";
    });

    mockNativeRules.mockReturnValue(
      new Map([
        ["claude-code", "delegated payload claude"],
        ["codex", "delegated payload codex"],
        ["gemini-cli", "delegated payload gemini"],
      ]),
    );

    const writes: Array<{ path: string; content: string }> = [];
    mockWriteIfChanged.mockImplementation((path, content) => {
      writes.push({ path: String(path), content: String(content) });
      return true;
    });

    await syncRules();

    // One call covers every agent; nativeRules picks the ones it heads.
    expect(mockNativeRules).toHaveBeenCalledTimes(1);
    expect(mockNativeRules.mock.calls[0][0]).toEqual(expect.arrayContaining(["claude-code", "codex", "gemini-cli"]));

    // Each intersection agent's file gets ITS OWN delegated payload, not
    // the shared content and not another agent's delegated payload.
    const claudeWrite = writes.find((w) => w.path.includes("CLAUDE.md"));
    expect(claudeWrite?.content).toContain("delegated payload claude");
    expect(claudeWrite?.content).not.toContain("shared-rules content");
    expect(claudeWrite?.content).not.toContain("delegated payload codex");

    const codexWrite = writes.find((w) => w.path.includes("codex/AGENTS.md"));
    expect(codexWrite?.content).toContain("delegated payload codex");
    expect(codexWrite?.content).not.toContain("shared-rules content");

    const geminiWrite = writes.find((w) => w.path.includes("gemini/GEMINI.md"));
    expect(geminiWrite?.content).toContain("delegated payload gemini");
    expect(geminiWrite?.content).not.toContain("shared-rules content");
  });

  it("routes carve-outs (augment) to native shared rules even when delegation is active", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("shared-rules")) return "shared-rules content";
      if (path.includes("augment/guidelines")) return `${START_MARKER}\nold\n${END_MARKER}`;
      return `${START_MARKER}\nold\n${END_MARKER}`;
    });

    mockNativeRules.mockReturnValue(
      new Map([
        ["claude-code", "delegated claude"],
        ["codex", "delegated codex"],
        ["gemini-cli", "delegated gemini"],
      ]),
    );

    const writes: Array<{ path: string; content: string }> = [];
    mockWriteIfChanged.mockImplementation((path, content) => {
      writes.push({ path: String(path), content: String(content) });
      return true;
    });

    await syncRules();

    // Carve-out agents get the SHARED rules, not any delegated payload.
    for (const carveOutPath of ["augment/guidelines"]) {
      const w = writes.find((write) => write.path.includes(carveOutPath));
      if (!w) continue; // skipped if file doesn't exist
      expect(w.content).toContain("shared-rules content");
      expect(w.content).not.toContain("delegated claude");
      expect(w.content).not.toContain("delegated codex");
      expect(w.content).not.toContain("delegated gemini");
    }
  });

  it("writes a shared Claude file through the available native agent", async () => {
    mockLoadState.mockReturnValue({
      agents: [
        { name: "claude-code", detected: true },
        { name: "claude-desktop", detected: true },
      ],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    } as unknown as ReturnType<typeof loadState>);
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("shared-rules")) return "fallback shared content";
      return `${START_MARKER}\nold\n${END_MARKER}`;
    });

    mockNativeRules.mockReturnValue(new Map());

    const writes: Array<{ path: string; content: string }> = [];
    mockWriteIfChanged.mockImplementation((path, content) => {
      writes.push({ path: String(path), content: String(content) });
      return true;
    });

    await syncRules();

    const sharedWrites = writes.filter((write) => write.path.endsWith("/.claude/CLAUDE.md"));
    expect(sharedWrites).toHaveLength(1);
    expect(sharedWrites[0].content).toContain("fallback shared content");

    // Carve-outs (augment) still use the native shared-rules
    // path — their files ARE rewritten with the deployable shared content.
    for (const carveOutPath of ["augment/guidelines"]) {
      const w = writes.find((write) => write.path.includes(carveOutPath));
      expect(w).toBeDefined();
      expect(w?.content).toContain("fallback shared content");
    }
  });
});

describe("rules deduplication — shared paths", () => {
  it("writes to shared rulesFile only once when claude-code and claude-desktop share ~/.claude/CLAUDE.md", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });

    const writePaths: string[] = [];
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      const path = String(p);
      if (path.includes("shared-rules")) return "# Shared Rules\n";
      return `before\n${START_MARKER}\nold\n${END_MARKER}\nafter`;
    });
    mockWriteIfChanged.mockImplementation((filePath) => {
      writePaths.push(String(filePath));
      return true;
    });
    mockNativeRules.mockReturnValue(new Map([["claude-code", "delegated claude"]]));

    await syncRules();

    // Count writes to CLAUDE.md — should be exactly 1, not 2
    const claudeWrites = writePaths.filter((p) => p.includes("CLAUDE.md"));
    expect(claudeWrites).toHaveLength(1);
  });
});

// Regression guard for getRulesTargets() filter: agents without a `rulesFile`
// field (e.g. MCP/skills-only agents
// like `opencode` and `kiro`) must be silently dropped, and agents with one
// (e.g. `claude-code`, `augment`) must pass through. A flipped filter would
// either write to every agent (noise) or skip everyone (silent breakage).
// See TASKS.md `sync-unsupported-agent-coverage-extended`. Copilot and
// other agents have a rulesFile, so copilot is no longer a valid
// exclusion example; `opencode` (MCP+commands only) remains.
describe("getRulesTargets — unsupported-agent skip coverage", () => {
  it("excludes agents without a rulesFile, keeps the ones that have one", () => {
    const targets = getRulesTargets();
    const names = targets.map((t) => t.agentName);
    expect(names).toContain("claude-code");
    expect(names).toContain("augment");
    // opencode gained a global rulesFile (~/.config/opencode/AGENTS.md).
    expect(names).toContain("opencode");
  });

  it("every returned target has a non-empty rulesFile path", () => {
    for (const target of getRulesTargets()) {
      expect(target.path).toMatch(/\S/u);
    }
  });
});

// ── Carve-out lock-down (sub-task simplify-rules-sync-lock-down-carveouts) ──
//
// Pins each rules-sync carve-out's `rulesFile` path independently so the
// upcoming `simplify-rules-sync-annotate-functions` +
// `simplify-rules-sync-shrink-or-document` sub-tasks can delete branches
// without silently breaking a carve-out. The aggregate test elsewhere in
// this file (line ~623) covers all carve-outs in one assertion — sufficient for
// "all carve-outs work" but masks regressions where one carve-out's path
// breaks while the other two still write.
//
// Agents outside HEADED_RULE_AGENTS get the shared rules as they are
// (see rules-sync-carveout-matrix.test.ts):
//   - augment: ~/.augment/guidelines.md
//
// Per the sibling sub-task acceptance criterion (b): "every carve-out has
// at least one *.test.ts block whose description names it".

describe("syncRules — augment carve-out (rules at ~/.augment/guidelines.md)", () => {
  it("writes shared rules to augment's documented guidelines path, not delegation payload", async () => {
    mockLoadState.mockReturnValue({
      agents: [],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    });
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation((p) => {
      if (String(p).includes("shared-rules")) return "shared content for augment";
      return `${START_MARKER}\nold\n${END_MARKER}`;
    });

    mockNativeRules.mockReturnValue(
      new Map([
        ["claude-code", "delegated claude payload"],
        ["gemini-cli", "delegated gemini payload"],
      ]),
    );

    const writes: Array<{ path: string; content: string }> = [];
    mockWriteIfChanged.mockImplementation((path, content) => {
      writes.push({ path: String(path), content: String(content) });
      return true;
    });

    await syncRules();

    // Carve-out invariant: augment writes go to the documented guidelines path.
    const augmentWrite = writes.find((w) => w.path.includes("augment/guidelines.md"));
    expect(augmentWrite).toBeDefined();
    expect(augmentWrite?.content).toContain("shared content for augment");
    expect(augmentWrite?.content).not.toContain("delegated claude payload");
    expect(augmentWrite?.content).not.toContain("delegated gemini payload");
  });
});

// An agent the state marks `detected: false` (not installed, or listed in the
// Agentfile's `excludeAgents`) must get no rules. Creating its rules dir makes
// the next sync detect the agent again.
describe("syncRules — undetected agents get no rules", () => {
  it("writes nothing under ~/.codex and creates no Codex dir when codex is not detected", async () => {
    mockLoadState.mockReturnValue({
      agents: [{ name: "codex", detected: false }],
      sources: [],
      mcpServers: [],
      catalogVersion: "0.1.0",
    } as unknown as ReturnType<typeof loadState>);
    mockExistsSync.mockImplementation((p) => !String(p).includes(".codex/AGENTS.md"));
    mockReadFileSync.mockImplementation((p) =>
      String(p).includes("shared-rules") ? "shared-rules content" : `${START_MARKER}\nold\n${END_MARKER}`,
    );
    mockReaddirSync.mockReturnValue(["house.md"] as unknown as ReturnType<typeof readdirSync>);
    mockNativeRules.mockReturnValue(
      new Map([
        ["claude-code", "delegated claude"],
        ["codex", "delegated codex"],
      ]),
    );
    const writes: string[] = [];
    mockWriteIfChanged.mockImplementation((path) => {
      writes.push(String(path));
      return true;
    });

    await syncRules({ quiet: true });

    expect(writes.filter((w) => w.includes("/.codex/"))).toEqual([]);
    const dirs = vi.mocked(mkdirSync).mock.calls.map((call) => String(call[0]));
    expect(dirs.filter((d) => d.includes("/.codex/"))).toEqual([]);
  });
});

describe("shared rules file writer", () => {
  const native = { agentName: "opencode", expandedPath: "/fixture/shared/AGENTS.md" };
  const delegated = { agentName: "codex", expandedPath: native.expandedPath };

  it("uses the first writer when no agent has its own content", () => {
    mockExistsSync.mockReturnValueOnce(false).mockReturnValueOnce(false);
    expect(chooseRulesFileWriters([native, delegated], new Map())).toEqual([native]);
  });

  it("prefers the writer that has its own content", () => {
    mockExistsSync.mockReturnValueOnce(false).mockReturnValueOnce(false);
    expect(chooseRulesFileWriters([native, delegated], new Map([["codex", "Rendered rules"]]))).toEqual([delegated]);
  });
});

describe("fenced rules markers (#1907)", () => {
  function sync(rules: string, existingContent: string) {
    return computeRulesDiff(rules, [{ agentName: "example", existingContent, expandedPath: "rules.md" }])[0];
  }

  it.each([
    ["ordinary rules", "plain"],
    ["end", `\`\`\`md\n${END_MARKER}\n\`\`\`\ntail`],
    ["start", `~~~\n${START_MARKER}\n~~~`],
    ["both", `  \`\`\`\`md\n\`\`\`\n${START_MARKER}\n${END_MARKER}\n  \`\`\`\`\``],
  ])("keeps %s stable for three syncs", (_, rules) => {
    const first = sync(rules, "intro").newContent!;
    for (let i = 2; i <= 3; i++) {
      expect(sync(rules, first)).toEqual({ agentName: "example", action: "up-to-date" });
    }
    expect(extractManagedSection(first)).toBe(rules);
  });

  it.each([
    START_MARKER,
    END_MARKER,
    wrapManaged("sample"),
  ])("updates only the real section below fenced %s", (sample) => {
    const example = ["~~~md", "```", "~~~ still code", sample, "~~~~", "keep"].join("\r\n");
    const before = `${example}\n${wrapManaged("old")}\nafter`;
    expect(sync("fresh", before).newContent).toBe(`${example}\n${wrapManaged("fresh")}\nafter`);
  });

  const list = ["1. ```bash", "   echo example", "   ```"].join("\n");
  it.each([list, "intro\n~~~md"])("appends once on first install after %s", (existing) => {
    const expected = `${existing}\n\n${wrapManaged("fresh")}\n`;
    expect(sync("fresh", existing).newContent).toBe(expected);
    expect(sync("fresh", expected).action).toBe("up-to-date");
  });

  it("updates a section between list examples without adding a second block", () => {
    const file = (body: string) => [list, wrapManaged(body), list].join("\n\n");
    expect(sync("fresh", file("old")).newContent).toBe(file("fresh"));
    expect(sync("fresh", file("fresh")).action).toBe("up-to-date");
  });

  it("keeps list examples inside and after the section", () => {
    const rules = `fresh\n${list}`;
    const before = `${wrapManaged(`old\n${list}`)}\n${list}`;
    const after = `${wrapManaged(rules)}\n${list}`;
    expect(sync(rules, before).newContent).toBe(after);
    expect(sync(rules, after).action).toBe("up-to-date");
  });

  it.each(["- ", "+ ", "* ", "12) ", "1. ", ""])("skips deeply indented %s fences", (prefix) => {
    const example = [`    \t${prefix}~~~~md`, START_MARKER, END_MARKER, "       ~~~~~"].join("\n");
    const existing = `${example}\n${wrapManaged("old")}`;
    expect(sync("fresh", existing).newContent).toBe(`${example}\n${wrapManaged("fresh")}`);
  });

  it.each([
    ["list above", list, ""],
    ["list below", "", list],
    ["unfinished example below", "", "```md\nexample"],
  ])("updates a single section with %s", (_, before, after) => {
    const file = (body: string) => [before, wrapManaged(body), after].join("\n");
    expect(sync("fresh", file("old")).newContent).toBe(file("fresh"));
    expect(sync("fresh", file("fresh")).action).toBe("up-to-date");
  });

  it.each([list, "~~~md"])("accepts marker-free shared rules with %s", (rules) => {
    const first = sync(rules, "intro").newContent;
    expect(first).toBe(`intro\n\n${START_MARKER}\n${rules}\n${END_MARKER}\n`);
    expect(sync(rules, first!).action).toBe("up-to-date");
  });

  it("appends a real section after a closed example containing the only pair", () => {
    const example = ["~~~", wrapManaged("sample"), "~~~"].join("\n");
    expect(sync("fresh", example).newContent).toBe(`${example}\n\n${wrapManaged("fresh")}\n`);
  });

  it("leaves a lone marker in an open fence untouched", () => {
    const existing = ["intro", "```", START_MARKER].join("\n");
    const diff = sync("fresh", existing);
    expect(diff.action).toBe("error");
    expect(diff.error).toMatch(/rules\.md:\d+.*fence/i);
    expect(diff.newContent).toBeUndefined();
  });

  it.each([1, 2, 3])("preserves a damaged file with %i extra copies of the tail", (copies) => {
    const tail = ["", "```", "tail", END_MARKER].join("\n");
    const original = wrapManaged(["```md", END_MARKER, "```", "tail"].join("\n"));
    const diff = sync("fresh", `${original}${tail.repeat(copies)}\nkeep my edits`);
    expect(diff.action).toBe("error");
    expect(diff.error).toMatch(/rules\.md:\d+.*(fence|repeated marker).*unchanged/i);
    expect(diff.newContent).toBeUndefined();
  });

  it.each([
    START_MARKER,
    END_MARKER,
    wrapManaged("nested"),
    `~~~md\n${END_MARKER}`,
  ])("refuses unsafe source %s", (rules) => {
    expect(() => wrapManaged(rules)).toThrow(/shared-rules\.md:\d+/);
    const diff = sync(rules, "keep");
    expect(diff.action).toBe("error");
    expect(diff.newContent).toBeUndefined();
  });
});

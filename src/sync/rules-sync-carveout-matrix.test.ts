import { describe, expect, it } from "vitest";
import { AGENT_DEFINITIONS, type AgentConfig } from "../types.js";
import { COMMAND_TARGETS, RULE_TARGETS } from "./rulesync-render.js";

/**
 * Per-agent matrix for rules sync: which agents get their own rendered content
 * (`RULE_TARGETS`) and which get the shared rules as they are.
 *
 * Sister to `src/sync/mcp-sync-carveout-matrix.test.ts` (PR #1078). It locks the
 * per-agent metadata, so a change that flips an agent's rulesFile or moves it
 * across that boundary fails loudly here even when the integration tests pass.
 */

/**
 * Helper: look up an agent's static def from AGENT_DEFINITIONS.
 *
 * AGENT_DEFINITIONS is typed `Omit<AgentConfig, "detected">[]` — `detected`
 * is populated at agentbrew runtime by `detectInstalledAgents`, not at
 * static-config load time. Preserves that omission so the matrix doesn't
 * accidentally assert against a runtime-only field.
 */
function defOf(name: string): Omit<AgentConfig, "detected"> {
  const def = AGENT_DEFINITIONS.find((a) => a.name === name);
  if (!def) {
    throw new Error(`Agent '${name}' not found in AGENT_DEFINITIONS. The matrix below is stale.`);
  }
  return def;
}

// ── Carve-out matrix (native rules write target) ──────────────────────────
//
// Each row pins (a) the expected rulesFile path, (b) the
// classification (not in RULE_TARGETS).
// A carve-out that drifts on either path silently breaks rules sync for that
// agent — this matrix is the regression fence.

interface CarveoutRow {
  /** Agent name as it appears in agents.yaml + AGENT_DEFINITIONS. */
  name: string;
  /**
   * Expected rulesFile (tilde-prefixed). `undefined` when the agent
   * has no single-file rules surface.
   */
  expectedRulesFile?: string;
}

const CARVEOUT_MATRIX: CarveoutRow[] = [
  { name: "augment", expectedRulesFile: "~/.augment/guidelines.md" },
  // Shares ~/.claude/CLAUDE.md with claude-code through readsFrom in agents.yaml.
  { name: "claude-desktop", expectedRulesFile: "~/.claude/CLAUDE.md" },
  { name: "opencode", expectedRulesFile: "~/.config/opencode/AGENTS.md" },
];

describe("Rules carve-out matrix — per-agent metadata invariants", () => {
  describe.each(CARVEOUT_MATRIX)("$name", (row) => {
    it("appears in AGENT_DEFINITIONS (sourced from agents.yaml)", () => {
      expect(() => defOf(row.name)).not.toThrow();
    });

    it(`rulesFile is ${row.expectedRulesFile}`, () => {
      const def = defOf(row.name);
      expect(def.rulesFile).toBe(row.expectedRulesFile);
    });

    it("gets the shared rules as they are (not in RULE_TARGETS)", () => {
      expect(Object.hasOwn(RULE_TARGETS, row.name)).toBe(false);
    });
  });
});

// ── Rendered matrix (own content, from Rulesync or its native copy) ─────────

interface RenderedRow {
  /** Agent name. */
  name: string;
  /** Rules surface shape; every live agent writes a single rules file. */
  shape: "rulesFile-only";
}

const RENDERED_MATRIX: RenderedRow[] = [
  // claude-code: single CLAUDE.md (no per-file dir for global rules).
  { name: "claude-code", shape: "rulesFile-only" },
  // codex: single AGENTS.md.
  { name: "codex", shape: "rulesFile-only" },
  // gemini-cli: single GEMINI.md.
  { name: "gemini-cli", shape: "rulesFile-only" },
  // amp: single AGENTS.md.
  { name: "amp", shape: "rulesFile-only" },
  // cline: single AGENTS.md.
  { name: "cline", shape: "rulesFile-only" },
  // copilot: single AGENTS.md.
  { name: "copilot", shape: "rulesFile-only" },
  // firebender: single AGENTS.md.
  { name: "firebender", shape: "rulesFile-only" },
  // goose: single AGENTS.md.
  { name: "goose", shape: "rulesFile-only" },
  // kilo (kilocode): single AGENTS.md.
  { name: "kilo", shape: "rulesFile-only" },
  // roo-code (roo): single AGENTS.md.
  { name: "roo-code", shape: "rulesFile-only" },
];

describe("Rules rendered matrix", () => {
  describe.each(RENDERED_MATRIX)("$name", (row) => {
    it("appears in AGENT_DEFINITIONS (agents.yaml)", () => {
      expect(() => defOf(row.name)).not.toThrow();
    });

    it("is in RULE_TARGETS", () => {
      expect(Object.hasOwn(RULE_TARGETS, row.name)).toBe(true);
    });

    it(`has expected rules-surface shape: ${row.shape}`, () => {
      const def = defOf(row.name);
      expect(def.rulesFile).toBeDefined();
    });
  });

  it("RENDERED_MATRIX matches RULE_TARGETS", () => {
    expect(Object.keys(RULE_TARGETS).sort()).toEqual(RENDERED_MATRIX.map((row) => row.name).sort());
  });

  it("maps each agent to its Rulesync target name", () => {
    const names = Object.entries(RULE_TARGETS).map(([agent, t]) => [agent, t?.target ?? null]);
    expect(Object.fromEntries(names)).toEqual({
      "claude-code": "claudecode",
      codex: "codexcli",
      "gemini-cli": "antigravity-cli",
      amp: "amp",
      cline: "cline",
      copilot: "copilot",
      firebender: null,
      goose: "goose",
      kilo: "kilo",
      "roo-code": "roo",
    });
    expect(Object.entries(COMMAND_TARGETS).map(([agent, t]) => [agent, t.target])).toEqual([
      ["claude-code", "claudecode"],
    ]);
  });
});

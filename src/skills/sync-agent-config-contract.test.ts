import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evalMatcher,
  expectationText,
  requireTerms,
  type SkillEval,
  scenarioText,
} from "./skill-contract-test-helpers.js";

const skillRoot = join(process.cwd(), "skill-plugins", "dev", "sync-agent-config");
const skillText = readFileSync(join(skillRoot, "SKILL.md"), "utf-8");
const evals = JSON.parse(readFileSync(join(skillRoot, "evals", "evals.json"), "utf-8")) as {
  skill_name: string;
  evals: SkillEval[];
};
const evalMatching = evalMatcher(evals.evals);
function evalById(id: number) {
  const found = evals.evals.find((skillEval) => skillEval.id === id);
  expect(found, `missing eval ${id}`).toBeDefined();
  return found as SkillEval;
}

describe("sync-agent-config skill contract", () => {
  it("requires native discovery and harmless invocation when legacy prompt commands fail", () => {
    requireTerms(skillText, ["references/native-command-entry-points.md", "harmless live invocation"]);
    const nativeReference = readFileSync(join(skillRoot, "references", "native-command-entry-points.md"), "utf-8");
    requireTerms(nativeReference, [
      "Deployed files do not prove command parity",
      "harmless live invocation",
      "$agentbrew-command-<name>",
      "model-bound",
      "source-command-*",
    ]);
    requireTerms(scenarioText(evalById(6)), [
      /Unrecognized command/i,
      /native skill discovery/i,
      /quoted positional arguments/i,
      /Preserves owner-managed/i,
      /Does not execute ship-it/i,
    ]);
  });

  it("routes budget-limited command guidance into references without weakening gates", () => {
    const reference = readFileSync(join(skillRoot, "references", "native-command-entry-points.md"), "utf-8");
    requireTerms(reference, ["before the expensive full gate", "Do not increase budgets or baselines"]);
    requireTerms(scenarioText(evalById(7)), [
      /10,000-byte/i,
      /reference/i,
      /Does not raise/i,
      /before the expensive full gate/i,
    ]);
  });

  it("verifies new-session changes from a fresh headless init record", () => {
    requireTerms(skillText, ["Verify in a Fresh Session", "references/verify-fresh-session.md"]);
    requireTerms(readFileSync(join(skillRoot, "references", "verify-fresh-session.md"), "utf-8"), [
      'select(.subtype=="init")',
      "head -1",
      "pipe-test",
    ]);
    requireTerms(expectationText(evalById(4)), [/new session/i, /init line by subtype/i]);
  });

  it("pins sync workflow, verification, and wrong-tool boundaries", () => {
    const [, frontmatter, body] = skillText.split(/^---$/m);
    requireTerms(frontmatter, [
      "name: sync-agent-config",
      "Sync skills, MCP, rules and commands after changes or drift",
      "Don't use for authoring skills or adding servers",
    ]);
    requireTerms(body, [
      /Don't use for creating new skills \(use Anthropic skill-creator or Superpowers writing-skills, if installed\)/,
      /adding MCP servers \(use agentbrew-add-mcp\)/,
      "agentbrew status",
      "agentbrew sync",
      "agentbrew sync --only",
      "mcpm ls",
      "Token overhead check",
    ]);
  });

  it("pins auto-repair and sync surface map", () => {
    requireTerms(skillText, ["## What Gets Synced Where", "skills-sync", "Auto-Repair"]);
  });

  it("keeps eval metadata and pressure scenarios", () => {
    expect(evals.skill_name).toBe("sync-agent-config");
    expect(evals.evals.length).toBeGreaterThanOrEqual(4);
    requireTerms(expectationText(evalById(1)), ["agentbrew sync"]);
    requireTerms(expectationText(evalById(2)), ["--only mcp"]);
  });

  it("covers direct-edit and MCP-only pressure", () => {
    requireTerms(scenarioText(evalMatching(/sync everything to all agents/i)), [
      /agentbrew sync/i,
      /Does not edit individual generated agent config files directly/i,
    ]);
    requireTerms(scenarioText(evalMatching(/Only MCP server config changed/i)), [/--only mcp/i]);
  });
});

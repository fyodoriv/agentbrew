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

const skillRoot = join(process.cwd(), "skill-plugins", "dev", "write-vision");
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

describe("write-vision skill contract", () => {
  it("pins decision-framework role, doctrines, and wrong-tool boundaries", () => {
    const [, frontmatter, body] = skillText.split(/^---$/m);
    requireTerms(frontmatter, [
      "name: write-vision",
      "Write or revise VISION.md when users, competitors or markets change",
      "Don't use for one-off analysis",
    ]);
    requireTerms(body, [
      /Don't use for code-level bugs \(use project-audit, if installed\)/,
      /one-shot strategic analysis with no durable output \(use strategic-review, if installed\)/,
      "## The four non-negotiable doctrines",
      "Delegate → Contribute → Absorb",
      "Permanent scope = ecosystem gaps",
      "decision frameworks",
    ]);
  });

  it("pins competitor verdicts and canonical reference", () => {
    requireTerms(skillText, [
      "agentbrew/docs/VISION.md",
      "overlap percentage",
      "90-day engagement window",
      "triggers for re-evaluation",
    ]);
  });

  it("keeps eval metadata and pressure scenarios", () => {
    expect(evals.skill_name).toBe("write-vision");
    expect(evals.evals).toHaveLength(6);
    requireTerms(expectationText(evalById(1)), ["delegate"]);
  });

  it("covers marketing-copy and skip-competitor pressure", () => {
    requireTerms(scenarioText(evalMatching(/one-time strategic analysis/i)), [
      /strategic-review|one-shot strategic analysis/i,
    ]);
    requireTerms(scenarioText(evalMatching(/two tools that cover everything/i)), [
      /fatal-gap|dissolution into upstream|may not need to exist/i,
    ]);
  });
});

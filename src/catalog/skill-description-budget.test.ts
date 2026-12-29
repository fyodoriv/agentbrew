import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findSkillDirInCache, parseFrontmatter, scanDirectoryForSkills } from "./index-source.js";

// A fixed cohort lets unrelated skills join the catalog without using its budget.
const originalCatalogChars = 28_761;
const originalCohortChars = 12_106;
const routes = [
  ["ui-ux-rankings", "UX audit", "web-quality-audit"],
  ["companion-skill-curate", "check for skill updates", "agentbrew-add-skill"],
  ["new-project", "start a repo", "agentfile-init"],
  ["prefer-reuse-over-reinvent", "find an existing open-source tool", "bespoke"],
  ["companion-researcher", "companion mode", "source edits"],
  ["write-vision", "VISION.md", "strategic-review"],
  ["code-smells-aware", "TS/React", "styling"],
  ["markdown-for-gdoc", "Google Docs", "GitHub-only"],
  ["task-command-center", "Jira", "session entry"],
  ["companion-competitor-watch", "scan the market", "write-vision"],
  ["project-audit", "find work", "assess direction"],
  ["review-pr", "re-review", "receiving-code-review"],
  ["strategic-review", "should we pivot", "code audits"],
  ["watch-issues", "watch for new issues", "next-task"],
  ["sourced-calculations", "forecast", "reading a figure"],
  ["grind", "sweep and implement", "single task"],
  ["companion-docs-sync", "audit docs for drift", "write-vision"],
];

function description(name: string): string {
  const folder = findSkillDirInCache(join(import.meta.dirname, "../../skill-plugins"), name);
  if (!folder) throw new Error(`Missing skill: ${name}`);
  return parseFrontmatter(readFileSync(join(folder, "SKILL.md"), "utf8")).description ?? "";
}

describe("S29 skill descriptions", () => {
  it("keeps every built-in skill description within 250 characters", () => {
    const root = join(import.meta.dirname, "../../skill-plugins");
    const skills = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => scanDirectoryForSkills(join(root, entry.name)));
    expect(skills.length).toBeGreaterThan(0);
    const lengths = skills.map((skill) => skill.description.length);
    const total = lengths.reduce((sum, length) => sum + length, 0);
    console.log(`Skill descriptions: longest ${Math.max(...lengths)}, total ${total}`);
    // #3200, main 124631c3e (2026-12-29). Save at least 40%.
    expect(total).toBeLessThanOrEqual(Math.floor(14_821 * 0.6));
    for (const skill of skills) {
      expect(skill.description.length, skill.name).toBeLessThanOrEqual(250);
    }
  });

  it("names the tools and contribution guide that trigger upstream reports", () => {
    const report = description("report-upstream");
    for (const trigger of ["agentbrew", "dotfiles", "careerbrew", "CONTRIBUTING.md"]) {
      expect(report).toContain(trigger);
    }
  });

  // The review trigger used to appear only after the skill had already loaded.
  it("routes reviews with missing citations to competitor-spot-check", () => {
    expect(description("competitor-spot-check")).toContain("review of a pull request with a missing citation");
  });

  it.each(routes)("keeps the trigger and exclusion for %s", (name, trigger, exclusion) => {
    const [when, avoid] = description(name).split(/don't use/i);
    expect(when.slice(0, 100)).toContain(trigger);
    expect(avoid).toContain(exclusion);
  });

  it("saves at least 20% of the original built-in description total", () => {
    const chars = routes.reduce((total, [name]) => total + description(name).length, 0);
    expect(originalCohortChars - chars).toBeGreaterThanOrEqual(Math.ceil(originalCatalogChars * 0.2));
  });
});

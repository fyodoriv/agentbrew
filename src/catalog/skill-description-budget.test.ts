import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findSkillDirInCache, parseFrontmatter } from "./index-source.js";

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
  ["project-audit", "find work", "strategic-review"],
  ["review-pr", "re-review", "receiving-code-review"],
  ["strategic-review", "should we pivot", "project-audit"],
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
  it.each(routes)("keeps the trigger and exclusion for %s", (name, trigger, exclusion) => {
    const [when, avoid] = description(name).split(/don't use/i);
    expect(when).toContain(trigger);
    expect(avoid).toContain(exclusion);
  });

  it("saves at least 20% of the original built-in description total", () => {
    const chars = routes.reduce((total, [name]) => total + description(name).length, 0);
    expect(originalCohortChars - chars).toBeGreaterThanOrEqual(Math.ceil(originalCatalogChars * 0.2));
  });
});

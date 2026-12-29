import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { catalogToMarkdown } from "./browse.js";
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

function builtInSkills() {
  const root = join(import.meta.dirname, "../../skill-plugins");
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => scanDirectoryForSkills(join(root, entry.name)));
}

describe("S29 skill descriptions", () => {
  it("keeps every built-in skill description within 250 characters", () => {
    const skills = builtInSkills();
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

  it("keeps user phrases in the first 100 characters of the skill that answers them", () => {
    const phrases = {
      grind: ["grind"],
      "project-audit": ["find work"],
      "review-pr": ["why is this PR red"],
      "run-goal": ["don't stop until", "keep going until", "here is your goal"],
      "watch-issues": ["keep implementing new tasks", "keep on the lookup"],
      "wrap-up": ["save state"],
      "agentbrew-add-skill": ["add a skill"],
      "agentbrew-status": ["is everything in sync", "what skills do I have", "check agentbrew", "what's deployed"],
      "agentfile-init": ["set up agentbrew", "add agentbrew to this project"],
      "load-project-context": ["what does this repo do and how do I test it"],
      "sourced-calculations": ["can we afford", "how much do we need", "how did you get that"],
      "companion-docs-sync": ["are the docs in sync"],
      "companion-task-groom": ["clean up TASKS.md"],
      "companion-test-gaps": ["what's untested"],
      "companion-competitor-watch": ["what are competitors doing"],
      "companion-skill-curate": ["any duplicate skills"],
      "pre-register": ["hypothesis"],
      "ui-ux-rankings": ["rate my UI"],
      "perf-review": ["what took longest"],
      "new-project": ["bootstrap", "side project"],
      "quota-sprint": ["reset today"],
      "agentbrew-add-mcp": ["connect to X"],
    };
    const skills = builtInSkills();
    for (const [name, prompts] of Object.entries(phrases)) {
      const visible = description(name).slice(0, 100);
      for (const phrase of prompts) {
        expect(visible, name).toContain(phrase);
        const owners = skills.filter((skill) => skill.description.toLowerCase().includes(phrase.toLowerCase()));
        expect(
          owners.map((skill) => skill.name),
          phrase,
        ).toEqual([name]);
      }
    }
  });

  it("keeps scope and permission boundaries visible", () => {
    expect(description("pre-register")).toContain("non-trivial");
    expect(description("agentbrew-manage-permissions")).toContain("add MCP server permissions");
    expect(description("load-project-context")).toContain("Don't use for read-only one-line questions");
    expect(description("companion-docs-sync")).toContain("Edit only clean docs outside active work");
    for (const name of [
      "analyze",
      "companion-researcher",
      "companion-task-groom",
      "companion-test-gaps",
      "companion-skill-curate",
    ]) {
      expect(description(name)).toMatch(/read-only/i);
    }
  });

  it.each([
    [">-", "first line\nsecond"],
    ["|-", "first\nline\n\nsecond"],
  ])("reads both paragraphs of a %s description without the next field", (style, expected) => {
    const text = `---\ndescription: ${style}\n  first\n  line\n\n  second\nrecommended: true\n---`;
    expect(parseFrontmatter(text)).toEqual({ description: expected, recommended: true });
  });

  it("renders a two-paragraph skill as one table row from either catalog layout", () => {
    const root = mkdtempSync(join(tmpdir(), "catalog-row-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, "demo");
    mkdirSync(folder);
    const text = "---\nname: demo\ndescription: |-\n  First   paragraph.\n\n  Second paragraph.\n---\n";
    writeFileSync(join(folder, "SKILL.md"), text);
    expect(parseFrontmatter(text).description).toBe("First   paragraph.\n\nSecond paragraph.");
    for (const path of [root, folder]) {
      const skills = scanDirectoryForSkills(path).map(({ name, description }) => ({
        name,
        description,
        category: "custom",
        source: "fixture",
        recommended: false,
        installed: false,
      }));
      const table = catalogToMarkdown({ skills, mcpServers: [], rules: [], cliTools: [] });
      expect(table.split("\n")).toContain("| demo | First paragraph. Second paragraph. | custom |  |  |");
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

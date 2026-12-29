import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BLOAT_RULE,
  collectAgentBloatFindings,
  lintCommandBloat,
  lintDocQuality,
  lintMdcBloat,
  lintSkillBloat,
  loadSkillBaselines,
  README_MAX_BYTES,
  SKILL_BODY_TOKEN_HARD,
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILL_MAX_RULES,
  summarizeAgentBloat,
} from "./agent-bloat-lint.js";
import { isAlwaysApplied, isBroadGlob, parseMdcFrontmatter } from "./measure/mdc-frontmatter.js";

const temporaryRoots: string[] = [];

function temporaryRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "agentbrew-bloat-lint-"));
  temporaryRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("mdc-frontmatter", () => {
  it("detects broad globs and always-applied rules", () => {
    const raw = `---\ndescription: test\nglobs: ["**/*.md"]\nalwaysApply: true\n---\n# Body\n`;
    const meta = parseMdcFrontmatter(raw);
    expect(isAlwaysApplied(meta)).toBe(true);
    expect(isBroadGlob("**/*.md")).toBe(true);
    expect(isBroadGlob("**/TASKS.md")).toBe(false);
  });
});

describe("lintSkillBloat", () => {
  it("errors when description exceeds agentskills.io max", () => {
    const desc = "x".repeat(SKILL_DESCRIPTION_MAX_CHARS + 1);
    const content = `---\nname: big\ndescription: ${desc}\n---\n# Skill\n`;
    const findings = lintSkillBloat(content, { path: "SKILL.md", dirName: "big" });
    expect(findings).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.SKILL_DESCRIPTION_MAX, severity: "error" }),
    );
  });

  it("warns on body token budget and missing references/", () => {
    const body = `${"word ".repeat(SKILL_BODY_TOKEN_HARD * 2)}\n`;
    const content = `---\nname: huge\ndescription: ${"Use when testing bloat ".repeat(3)}\n---\n${body}`;
    const skillDir = temporaryRepo();
    const findings = lintSkillBloat(content, { path: "SKILL.md", dirName: "huge", skillDir });
    expect(findings.some((f) => f.ruleId === BLOAT_RULE.SKILL_BODY_HARD)).toBe(true);
    expect(findings.some((f) => f.ruleId === BLOAT_RULE.SKILL_NO_PROGRESSIVE_DISCLOSURE)).toBe(true);
  });

  it("errors on baseline growth without trim task", () => {
    const content = `---\nname: grow\ndescription: Use when you need to grow this skill for tests\n---\n${"grow ".repeat(4000)}\n`;
    const findings = lintSkillBloat(content, {
      path: "skill-plugins/dev/grow/SKILL.md",
      dirName: "grow",
      baseline: { tokens: 100, lines: 20 },
      hasOpenTrimTask: false,
    });
    expect(findings).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.SKILL_BASELINE_GROWTH, severity: "error" }),
    );
  });

  it("names the baseline update as the fix, and a trim task only when TASKS.md exists", () => {
    const content = `---\nname: grow\ndescription: Use when you need to grow this skill for tests\n---\n${"grow ".repeat(4000)}\n`;
    const growthMessage = (hasOpenTrimTask: boolean | undefined) =>
      lintSkillBloat(content, {
        path: "skill-plugins/workflow/grow/SKILL.md",
        dirName: "grow",
        baseline: { tokens: 100, lines: 20 },
        hasOpenTrimTask,
      }).find((f) => f.ruleId === BLOAT_RULE.SKILL_BASELINE_GROWTH)?.message;

    const noTasksFile = growthMessage(undefined);
    expect(noTasksFile).toMatch(/set "grow"\.tokens in docs\/skill-baselines\.json to \d+/);
    expect(noTasksFile).not.toContain("TASKS.md");

    const tasksFile = growthMessage(false);
    expect(tasksFile).toMatch(/set "grow"\.tokens in docs\/skill-baselines\.json to \d+/);
    expect(tasksFile).toContain("open trim task that names grow in TASKS.md");
  });
});

describe("doc quality", () => {
  it("requires purpose in the opening prose and ignores badges, comments and examples", () => {
    const above = [
      "---",
      "title: Fixture",
      "---",
      "# Docs",
      "",
      "[![build](badge.svg)](checks)",
      "<!--",
      "```",
      "This guide shows how to set up a tool.",
      "-->",
      "```md",
      "<!--",
      "This guide shows how to set up a tool.",
      "```",
      "",
    ].join("\r\n");
    const purpose = "This guide shows how to set up the tool.";
    expect(lintDocQuality(`${above}Add a document.\r\n\r\n${purpose}`, "AGENTS.md")).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.DOC_OPENING_PURPOSE, severity: "error" }),
    );
    expect(lintDocQuality(above + purpose, "AGENTS.md")).toEqual([]);
    expect(lintDocQuality("Agentbrew synchronizes agent settings across tools.", "AGENTS.md")).toEqual([]);
    expect(lintDocQuality("This guide exists.", "AGENTS.md")).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.DOC_OPENING_PURPOSE }),
    );
  });

  it("enforces the README limit in UTF-8 bytes", () => {
    const intro = "One CLI that syncs agent settings.\n\n";
    const remaining = README_MAX_BYTES - Buffer.byteLength(intro);
    const atLimit = intro + "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2);
    expect(lintDocQuality(atLimit, "README.md")).toEqual([]);
    expect(lintDocQuality(`${atLimit}é`, "README.md")).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.README_BYTE_BUDGET, measured: README_MAX_BYTES + 2 }),
    );
  });

  it("caps only top-level entries in the skill Rules section", () => {
    const skill = "---\nname: test\ndescription: Use this skill for a check.\n---\n## Rules\n";
    const options = { path: "SKILL.md", dirName: "test" };
    const entries = "- Keep it safe.\n".repeat(SKILL_MAX_RULES - 2);
    const excluded = "  - Detail.\n```md\n<!--\n- Example.\n```\n<!-- - Hidden. -->\n";
    const headings = "### Check input\n- Detail.\n### Check output\n";
    const outside = "## Notes\n- This is separate.\n";
    expect(lintSkillBloat(skill + entries + excluded + headings + outside, options)).toEqual([]);
    expect(lintSkillBloat(`${skill}${entries}${excluded}${headings}### Extra\n${outside}`, options)).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.SKILL_RULE_CAP, measured: SKILL_MAX_RULES + 1 }),
    );
  });

  it("reads indented rule sections and line endings used in Markdown sources", () => {
    const body = `  ## Rules ##\r\n${"  - Keep it safe.\r\n".repeat(SKILL_MAX_RULES + 1)}`;
    const skill = "\uFEFF---\r\nname: test\r\ndescription: Use this skill for a check.\r\n---\r\n";
    expect(lintSkillBloat(skill + body, { path: "SKILL.md", dirName: "test" })).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.SKILL_RULE_CAP, measured: SKILL_MAX_RULES + 1 }),
    );
  });

  it("ignores headings inside list details and resumes at a new top-level list", () => {
    const skill = "---\nname: test\ndescription: Use this skill for a check.\n---\n";
    const parts = [
      "- Outside list.\n  ## Rules\n  - This is a nested list.\n",
      "## Rules\n- First rule.\n  ## Nested detail\n  - This is a nested list.\n",
      "\nNext group.\n\n",
      "  - A top-level rule.\n".repeat(SKILL_MAX_RULES),
    ];
    expect(lintSkillBloat(skill + parts.join(""), { path: "SKILL.md", dirName: "test" })).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.SKILL_RULE_CAP, measured: SKILL_MAX_RULES + 1 }),
    );
  });

  it("reports root docs through the existing artifact scan", () => {
    const repoRoot = temporaryRepo();
    writeFileSync(join(repoRoot, "AGENTS.md"), "# Guide\n\nA list of notes.\n");
    const findings = collectAgentBloatFindings({ repoRoot, commandsDir: join(repoRoot, "commands") });
    expect(findings).toEqual([expect.objectContaining({ ruleId: BLOAT_RULE.DOC_OPENING_PURPOSE, path: "AGENTS.md" })]);
  });
});

describe("lintCommandBloat", () => {
  it("errors when command exceeds hard char budget", () => {
    const findings = lintCommandBloat("x".repeat(9000), "/tmp/huge.md");
    expect(findings).toContainEqual(expect.objectContaining({ ruleId: BLOAT_RULE.COMMAND_HARD, severity: "error" }));
  });
});

describe("lintMdcBloat", () => {
  it("errors on always-applied broad glob", () => {
    const content = `---\ndescription: scope creep\nglobs: ["**/*"]\nalwaysApply: true\n---\n# Rule\n`;
    const findings = lintMdcBloat(content, "templates/rules/bad.mdc");
    expect(findings).toContainEqual(
      expect.objectContaining({ ruleId: BLOAT_RULE.MDC_ALWAYS_APPLY_BROAD, severity: "error" }),
    );
  });
});

describe("collectAgentBloatFindings", () => {
  it("loads committed skill baselines from docs/skill-baselines.json", () => {
    const repoRoot = join(import.meta.dirname, "..");
    const baselines = loadSkillBaselines(repoRoot);
    expect(Object.keys(baselines).length).toBeGreaterThan(10);
    expect(baselines.grind?.tokens).toBeGreaterThan(1000);
    expect(baselines.grind?.tokens).toBeLessThanOrEqual(SKILL_BODY_TOKEN_HARD);
  });

  it("lints built-in skills without baseline regression on clean tree", () => {
    const repoRoot = join(import.meta.dirname, "..");
    const findings = collectAgentBloatFindings({ repoRoot, commandsDir: join(repoRoot, "empty-commands") });
    const growthErrors = findings.filter(
      (f) => f.ruleId === BLOAT_RULE.SKILL_BASELINE_GROWTH && f.severity === "error",
    );
    expect(growthErrors).toEqual([]);
    const errors = findings.filter((finding) => finding.severity === "error");
    expect(summarizeAgentBloat(findings).errors, errors.map((f) => `${f.path}: ${f.message}`).join("\n")).toBe(0);
  });

  it("relaxes baseline growth only for the skill an open trim task names", () => {
    const repoRoot = temporaryRepo();
    const body = `${"grow ".repeat(4000)}\n`;
    for (const name of ["alpha", "beta"]) {
      mkdirSync(join(repoRoot, "skill-plugins", "workflow", name, "references"), { recursive: true });
      writeFileSync(
        join(repoRoot, "skill-plugins", "workflow", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Use when testing per-skill trim tasks in the bloat lint\n---\n${body}`,
      );
    }
    mkdirSync(join(repoRoot, "docs"), { recursive: true });
    writeFileSync(
      join(repoRoot, "docs", "skill-baselines.json"),
      JSON.stringify({ alpha: { tokens: 100, lines: 5 }, beta: { tokens: 100, lines: 5 } }),
    );
    const tasksMdPath = join(repoRoot, "TASKS.md");
    writeFileSync(
      tasksMdPath,
      "# Tasks\n\n## P2\n\n- [ ] Cut the alpha skill\n  - **ID**: trim-alpha-skill\n  - **Files**: `skill-plugins/workflow/alpha/SKILL.md`\n",
    );
    const growth = collectAgentBloatFindings({ repoRoot, commandsDir: join(repoRoot, "none"), tasksMdPath }).filter(
      (f) => f.ruleId === BLOAT_RULE.SKILL_BASELINE_GROWTH,
    );
    expect(growth.map((f) => [f.path.split("/")[2], f.severity]).sort()).toEqual([
      ["alpha", "warning"],
      ["beta", "error"],
    ]);
  });

  it("does not point at TASKS.md in a repo that has none", () => {
    const repoRoot = temporaryRepo();
    mkdirSync(join(repoRoot, "skill-plugins", "workflow", "alpha", "references"), { recursive: true });
    writeFileSync(
      join(repoRoot, "skill-plugins", "workflow", "alpha", "SKILL.md"),
      `---\nname: alpha\ndescription: Use when testing growth messages in the bloat lint\n---\n${"grow ".repeat(4000)}\n`,
    );
    mkdirSync(join(repoRoot, "docs"), { recursive: true });
    writeFileSync(join(repoRoot, "docs", "skill-baselines.json"), JSON.stringify({ alpha: { tokens: 100, lines: 5 } }));
    const growth = collectAgentBloatFindings({ repoRoot, commandsDir: join(repoRoot, "none") }).filter(
      (f) => f.ruleId === BLOAT_RULE.SKILL_BASELINE_GROWTH,
    );
    expect(growth).toHaveLength(1);
    expect(growth[0].severity).toBe("error");
    expect(growth[0].message).toContain("docs/skill-baselines.json");
    expect(growth[0].message).not.toContain("TASKS.md");
  });

  it("reports template mdc broad glob warnings", () => {
    const repoRoot = temporaryRepo();
    mkdirSync(join(repoRoot, "templates", "rules"), { recursive: true });
    writeFileSync(
      join(repoRoot, "templates", "rules", "browser.mdc"),
      `---\ndescription: browser\nglobs: ["**/*.md"]\n---\n# Rule\n`,
    );
    mkdirSync(join(repoRoot, "docs"), { recursive: true });
    writeFileSync(join(repoRoot, "docs", "skill-baselines.json"), "{}\n");
    const findings = collectAgentBloatFindings({ repoRoot, commandsDir: join(repoRoot, "commands") });
    expect(findings.some((f) => f.ruleId === BLOAT_RULE.MDC_BROAD_GLOB)).toBe(true);
  });

  it("catalog-owned templates/rules pass bloat lint without broad-glob errors", () => {
    const repoRoot = join(import.meta.dirname, "..");
    const findings = collectAgentBloatFindings({ repoRoot, commandsDir: join(repoRoot, "empty-commands") }).filter(
      (f) => f.path.includes("templates/rules/"),
    );
    const errors = findings.filter((f) => f.severity === "error");
    expect(errors).toEqual([]);
    expect(findings.some((f) => f.ruleId === BLOAT_RULE.MDC_BROAD_GLOB && f.path.includes("browser-tasks"))).toBe(
      false,
    );
  });
});

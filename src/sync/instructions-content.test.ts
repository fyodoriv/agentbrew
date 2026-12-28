import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compressSkillsListing,
  DEFAULT_TOKEN_WARNING_THRESHOLD,
  deduplicateByHeading,
  estimateTokens,
  extractHeadings,
  isInstructionsUpToDate,
  measureSections,
  mergeInstructionsWithManagedSection,
  usesAgentsMdStandardPath,
} from "./instructions-content.js";

const instructionsTemplatePath = join(import.meta.dirname, "..", "..", "templates", "AGENTS.md");

describe("templates/AGENTS.md token budget", () => {
  it("keeps the wrapped startup template within its 4,750-byte budget", () => {
    const template = readFileSync(instructionsTemplatePath, "utf8");

    expect(Buffer.byteLength(mergeInstructionsWithManagedSection(template, undefined))).toBeLessThanOrEqual(4750);
    expect(template.length).toBeLessThanOrEqual(DEFAULT_TOKEN_WARNING_THRESHOLD);
    expect(estimateTokens(template)).toBeLessThanOrEqual(8000);
  });
});

describe("templates/AGENTS.md path lookup", () => {
  it("skips empty optional files without hiding a failed read", () => {
    const template = readFileSync(instructionsTemplatePath, "utf8");
    const rendered = mergeInstructionsWithManagedSection(template, undefined);
    const guard = '[ -s "$f" ] || continue';

    // Use a known nonempty file and a final empty input in both loops.
    const loop = (body: string) =>
      spawnSync("bash", ["-c", `for f in "$@"; do ${body}; done`, "fixture", instructionsTemplatePath, "/dev/null"], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin" },
      });
    expect(loop('[ -s "$f" ] && echo read').status).toBe(1);
    expect(rendered).toContain(`\`${guard}\``);
    expect(rendered).toContain("Propagate read errors");
    const skipped = loop(`${guard}; echo read`);
    expect(skipped.status).toBe(0);
    expect(skipped.stdout).toBe("read\n");
    expect(loop(`${guard}; cat "$f/missing" || exit $?`).status).toBe(1);
  });

  it("asks agents to look up uncertain paths first", () => {
    const template = readFileSync(instructionsTemplatePath, "utf8");
    expect(mergeInstructionsWithManagedSection(template, undefined)).toContain(
      "Unsure of a path? Search with `fd` first.",
    );
  });
});

describe("templates/AGENTS.md shared memory rule", () => {
  it("asks for one search before a third fix try", () => {
    const template = readFileSync(instructionsTemplatePath, "utf8");

    expect(template).toContain("`memory_search` before context decisions and, once, a third fix try");
  });
});

describe("estimateTokens", () => {
  it("returns ceil(charCount / 4) for a number", () => {
    expect(estimateTokens(100)).toBe(25);
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(5)).toBe(2);
  });

  it("returns ceil(string.length / 4) for a string", () => {
    expect(estimateTokens("hello")).toBe(2); // 5 / 4 = 1.25 → 2
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
  });
});

describe("measureSections", () => {
  it("returns sections sorted largest-first", () => {
    const content = ["## Small", "one line", "## Big", "line 1", "line 2", "line 3", "line 4"].join("\n");

    const sections = measureSections(content);
    expect(sections).toHaveLength(2);
    expect(sections[0].heading).toBe("Big");
    expect(sections[1].heading).toBe("Small");
    expect(sections[0].chars).toBeGreaterThan(sections[1].chars);
  });

  it("returns empty array for content with no H2 headings", () => {
    expect(measureSections("# Title\nSome text")).toEqual([]);
  });

  it("handles single section", () => {
    const sections = measureSections("## Only\ncontent here");
    expect(sections).toHaveLength(1);
    expect(sections[0].heading).toBe("Only");
  });
});

describe("compressSkillsListing", () => {
  it("returns content unchanged when no Skills section exists", () => {
    const content = "## Other\nSome text";
    expect(compressSkillsListing(content)).toBe(content);
  });

  it("returns content unchanged when skills section is below compress threshold", () => {
    const content = ["## Skills", "", "**Category:** `skill1`, `skill2`"].join("\n");
    expect(compressSkillsListing(content)).toBe(content);
  });

  it("compresses inline skill listings", () => {
    const content = [
      "# Title",
      "",
      "## Skills",
      "",
      "**Workflow:** `s1`, `s2`, `s3`",
      "**Dev:** `s4`, `s5`, `s6`",
      "",
      "## Next",
      "other content",
    ].join("\n");

    const result = compressSkillsListing(content);
    expect(result).toContain("6 skills installed");
    expect(result).toContain("**Workflow:** 3 skills");
    expect(result).toContain("**Dev:** 3 skills");
    expect(result).toContain("## Next");
    expect(result).not.toContain("`s1`");
  });

  it("compresses bullet-list skill listings", () => {
    const content = [
      "## Skills",
      "",
      "**Category A:**",
      "- `skill-1` — does something",
      "- `skill-2` — does another thing",
      "- `skill-3` — third thing",
      "**Category B:**",
      "- `skill-4` — fourth",
      "- `skill-5` — fifth",
    ].join("\n");

    const result = compressSkillsListing(content);
    expect(result).toContain("5 skills installed");
    expect(result).toContain("**Category A:** 3 skills");
    expect(result).toContain("**Category B:** 2 skills");
  });

  it("handles case-insensitive Skills heading", () => {
    const content = ["## SKILLS", "", "**Cat:** `a`, `b`, `c`, `d`, `e`"].join("\n");
    const result = compressSkillsListing(content);
    expect(result).toContain("5 skills installed");
  });
});

describe("usesAgentsMdStandardPath", () => {
  it("matches AGENTS.md basename only", () => {
    expect(usesAgentsMdStandardPath("/home/user/.codex/AGENTS.md")).toBe(true);
    expect(usesAgentsMdStandardPath("/home/user/.claude/CLAUDE.md")).toBe(false);
    expect(usesAgentsMdStandardPath("/home/user/.gemini/GEMINI.md")).toBe(false);
  });
});

describe("extractHeadings", () => {
  it("extracts H2–H6 headings, normalized lowercase", () => {
    const content = "# Title\n## Section One\n### SubSection\n#### Deep\nText";
    const headings = extractHeadings(content);
    expect(headings.has("section one")).toBe(true);
    expect(headings.has("subsection")).toBe(true);
    expect(headings.has("deep")).toBe(true);
    expect(headings.has("title")).toBe(false); // H1 not extracted
  });

  it("returns empty set for no headings", () => {
    expect(extractHeadings("plain text only").size).toBe(0);
  });
});

describe("deduplicateByHeading", () => {
  it("returns instructions unchanged when managed rules are empty", () => {
    const instructions = "## Foo\nContent";
    expect(deduplicateByHeading(instructions, "")).toBe(instructions);
    expect(deduplicateByHeading(instructions, "  \n  ")).toBe(instructions);
  });

  it("removes sections whose heading appears in managed rules", () => {
    const instructions = [
      "## Keep This",
      "keep content",
      "",
      "## Duplicate",
      "should be removed",
      "",
      "## Also Keep",
      "more content",
    ].join("\n");
    const managedRules = "## Duplicate\nmanaged version";

    const result = deduplicateByHeading(instructions, managedRules);
    expect(result).toContain("## Keep This");
    expect(result).toContain("## Also Keep");
    expect(result).not.toContain("should be removed");
  });

  it("is case-insensitive when matching headings", () => {
    const instructions = "## My Section\nContent here";
    const managedRules = "## my section\nother content";

    const result = deduplicateByHeading(instructions, managedRules);
    expect(result).not.toContain("Content here");
  });
});

describe("mergeInstructionsWithManagedSection", () => {
  it("wraps instructions in markers when no existing file", () => {
    const result = mergeInstructionsWithManagedSection("Hello", undefined);
    expect(result).toContain("<!-- agentbrew:instructions:start -->");
    expect(result).toContain("Hello");
    expect(result).toContain("<!-- agentbrew:instructions:end -->");
  });

  it("replaces instructions between existing markers", () => {
    const existing = [
      "<!-- agentbrew:instructions:start -->",
      "old content",
      "<!-- agentbrew:instructions:end -->",
    ].join("\n");

    const result = mergeInstructionsWithManagedSection("new content", existing);
    expect(result).toContain("new content");
    expect(result).not.toContain("old content");
  });

  it("preserves content outside instruction markers", () => {
    const existing = [
      "User content before",
      "",
      "<!-- agentbrew:instructions:start -->",
      "old template",
      "<!-- agentbrew:instructions:end -->",
      "",
      "User content after",
    ].join("\n");

    const result = mergeInstructionsWithManagedSection("new template", existing);
    expect(result).toContain("User content before");
    expect(result).toContain("User content after");
    expect(result).toContain("new template");
    expect(result).not.toContain("old template");
  });

  it("prepends instructions to user-only content (no markers, no template)", () => {
    const existing = "My custom rules\n\nMore content";
    const result = mergeInstructionsWithManagedSection("Template content", existing);
    expect(result).toContain("<!-- agentbrew:instructions:start -->");
    expect(result).toContain("Template content");
    expect(result).toContain("My custom rules");
  });

  it("preserves managed rules section from existing file", () => {
    const existing = [
      "<!-- agentbrew:instructions:start -->",
      "old template",
      "<!-- agentbrew:instructions:end -->",
      "",
      "<!-- agentbrew:start -->",
      "managed rules content",
      "<!-- agentbrew:end -->",
    ].join("\n");

    const result = mergeInstructionsWithManagedSection("new template", existing);
    expect(result).toContain("<!-- agentbrew:start -->");
    expect(result).toContain("managed rules content");
    expect(result).toContain("<!-- agentbrew:end -->");
  });

  describe("text after the managed-rules end marker", () => {
    const notes = "\n\n## My notes\n\nKeep this line.\n";
    const managed = ["<!-- agentbrew:start -->", "managed rules content", "<!-- agentbrew:end -->"].join("\n");

    it("keeps the notes byte-identical when instruction markers exist", () => {
      const existing = [
        "<!-- agentbrew:instructions:start -->",
        "old template",
        "<!-- agentbrew:instructions:end -->",
        "",
        managed,
      ].join("\n");
      const result = mergeInstructionsWithManagedSection("new template", existing + notes);
      expect(result).toContain("new template");
      expect(result.endsWith(`<!-- agentbrew:end -->${notes}`)).toBe(true);
      expect(mergeInstructionsWithManagedSection("new template", result)).toBe(result);
    });

    it("keeps the notes on first deployment of a user-only file", () => {
      const existing = `My custom rules\n\n${managed}`;
      const result = mergeInstructionsWithManagedSection("Template content", existing + notes);
      expect(result).toContain("My custom rules");
      expect(result.endsWith(`<!-- agentbrew:end -->${notes}`)).toBe(true);
      expect(mergeInstructionsWithManagedSection("Template content", result)).toBe(result);
    });

    it("keeps the notes written below a legacy unmarked template (#3051)", () => {
      const existing = "Template content\n\nMy note below the template\n";
      const result = mergeInstructionsWithManagedSection("Template content", existing);
      expect(result).toContain("<!-- agentbrew:instructions:end -->\n\nMy note below the template");
      expect(result.split("Template content")).toHaveLength(2);
      expect(mergeInstructionsWithManagedSection("Template content", result)).toBe(result);
    });

    it("keeps a line that only begins like the template (#3051)", () => {
      const result = mergeInstructionsWithManagedSection("Use tabs", "Use tabs in Makefiles only\n");
      expect(result).toContain("\nUse tabs in Makefiles only");
    });

    it("keeps the notes when a legacy unmarked template is replaced", () => {
      const existing = `Template content\n\n${managed}`;
      const result = mergeInstructionsWithManagedSection("Template content", existing + notes);
      expect(result).toContain("<!-- agentbrew:instructions:start -->");
      expect(result.endsWith(`<!-- agentbrew:end -->${notes}`)).toBe(true);
      expect(mergeInstructionsWithManagedSection("Template content", result)).toBe(result);
    });
  });
});

describe("mergeInstructionsWithManagedSection — unpaired markers (#1906)", () => {
  it("throws on a managed start marker with no end marker, naming file and line", () => {
    const existing = "# Mine\n<!-- agentbrew:start -->\nuser text A\n";
    expect(() => mergeInstructionsWithManagedSection("tpl", existing, "~/CLAUDE.md")).toThrow("~/CLAUDE.md:2");
  });

  it("throws on an instructions start marker with no end marker", () => {
    const existing = "<!-- agentbrew:instructions:start -->\nuser text A\n";
    expect(() => mergeInstructionsWithManagedSection("tpl", existing, "f.md")).toThrow("f.md:1");
  });

  it("throws on a managed end marker with no start marker", () => {
    const existing = "user text A\n<!-- agentbrew:end -->\n";
    expect(() => mergeInstructionsWithManagedSection("tpl", existing, "f.md")).toThrow("f.md:2");
  });
});

describe("isInstructionsUpToDate", () => {
  it("returns true when deployed matches new marker format", () => {
    const deployed = [
      "<!-- agentbrew:instructions:start -->",
      "Instructions content",
      "<!-- agentbrew:instructions:end -->",
    ].join("\n");

    expect(isInstructionsUpToDate(deployed, "Instructions content")).toBe(true);
  });

  it("returns false when deployed content differs", () => {
    const deployed = [
      "<!-- agentbrew:instructions:start -->",
      "Old content",
      "<!-- agentbrew:instructions:end -->",
    ].join("\n");

    expect(isInstructionsUpToDate(deployed, "New content")).toBe(false);
  });

  it("returns true for legacy format (content starts with template)", () => {
    const deployed = "Template content\n\nUser additions";
    expect(isInstructionsUpToDate(deployed, "Template content")).toBe(true);
  });

  it("returns false when legacy content does not match", () => {
    expect(isInstructionsUpToDate("Something else", "Template content")).toBe(false);
  });

  it("returns true when deployed omits template headings that are deduplicated against managed rules", () => {
    // Template has two H2s; one is duplicated in managed rules, so sync strips it before writing.
    // Deployed file therefore has only the non-duplicate template section in the instructions block.
    const template = ["## Shared Rule", "", "shared body", "", "## Template Only", "", "template body"].join("\n");
    const deployed = [
      "<!-- agentbrew:instructions:start -->",
      "## Template Only",
      "",
      "template body",
      "<!-- agentbrew:instructions:end -->",
      "",
      "<!-- agentbrew:start -->",
      "## Shared Rule",
      "",
      "managed-side content",
      "<!-- agentbrew:end -->",
    ].join("\n");

    expect(isInstructionsUpToDate(deployed, template)).toBe(true);
  });

  it("returns false when deployed is missing a non-duplicate template section", () => {
    // Same template; deployed dropped a section that was NOT a duplicate — real drift.
    const template = ["## Shared Rule", "", "shared body", "", "## Template Only", "", "template body"].join("\n");
    const deployed = [
      "<!-- agentbrew:instructions:start -->",
      "## Something Else",
      "",
      "stale body",
      "<!-- agentbrew:instructions:end -->",
      "",
      "<!-- agentbrew:start -->",
      "## Shared Rule",
      "",
      "managed-side content",
      "<!-- agentbrew:end -->",
    ].join("\n");

    expect(isInstructionsUpToDate(deployed, template)).toBe(false);
  });
});

describe("a moved rules block", () => {
  const rules = "<!-- agentbrew:start -->\nrule\n<!-- agentbrew:end -->";
  const block = (text: string) => `<!-- agentbrew:instructions:start -->\n${text}\n<!-- agentbrew:instructions:end -->`;

  it.each([
    ["above", (b: string) => `top\n\n${rules}\n\nmiddle\n\n${b}\n\nbottom\n`],
    ["below", (b: string) => `top\n\n${b}\n\nmiddle\n\n${rules}\n\nbottom\n`],
  ])("stays where it stands when it is %s the instructions block", (_where, layout) => {
    const merged = mergeInstructionsWithManagedSection("new text", layout(block("old text")));

    expect(merged.split("<!-- agentbrew:start -->")).toHaveLength(2);
    expect(mergeInstructionsWithManagedSection("new text", merged)).toBe(merged);
    for (const text of ["top", "middle", "bottom", "new text"]) expect(merged).toContain(text);
    if (_where === "above") expect(merged).toBe(layout(block("new text")));
  });
});

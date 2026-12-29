import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dropCoveredRules, renderDeployRules } from "./covered-rules.js";
import { loadCatalog } from "./types.js";

const rules = loadCatalog().rules;
const covered = rules.filter((rule) => rule.coveredBy);
const sharedDocs = readFileSync(join(process.cwd(), "docs", "shared-rules.md"), "utf-8");

const block = (name: string): string =>
  `<!-- rule: ${name} -->\n${rules.find((r) => r.name === name)?.content.trim()}\n`;
const section = "## Scope discipline\n\n- Make the smallest change that satisfies\n  the request.\n";

describe("catalog rules that a shared-rules section already states", () => {
  it("removes only the framing bars from deployed section labels", () => {
    const rest = "\n<!-- rule: example -->\nKeep ── inline ── text.\n────\n── One side\n";
    expect(renderDeployRules(`── Review (before ── after) ──────${rest}`)).toBe(`Review (before ── after)${rest}`);
  });

  it("drops every covered rule when docs/shared-rules.md is the deployed text", () => {
    const deployed = renderDeployRules(`${sharedDocs}\n${covered.map((rule) => block(rule.name)).join("\n")}`);
    expect(covered.map((rule) => rule.name)).not.toEqual([]);
    for (const rule of covered) expect(deployed).not.toContain(`<!-- rule: ${rule.name} -->`);
    expect(deployed).toContain("## Scope discipline");
  });

  it("drops only the covered block and keeps its neighbours", () => {
    const content = `${section}\n${block("minimal-changes")}\n${block("conventional-commits")}`;
    expect(dropCoveredRules(content, rules)).toBe(`${section}\n${block("conventional-commits")}`);
  });

  it.each(
    covered.map((rule) => [rule.name, rule] as const),
  )("keeps %s until the section holds every part of it", (_name, rule) => {
    const { section: heading, phrases } = rule.coveredBy ?? { section: "", phrases: [] };
    for (const missing of phrases) {
      const rest = phrases.filter((phrase) => phrase !== missing).join(". ");
      const content = `## ${heading}\n\n${rest}\n\n${block(rule.name)}`;
      expect(dropCoveredRules(content, rules)).toBe(content);
    }
  });

  it.each([
    ["the section is absent", block("minimal-changes")],
    ["the section does not state the rule", `## Scope discipline\n\nStay in scope.\n\n${block("minimal-changes")}`],
    ["only the rule block holds the words", `## Scope discipline\n\n${block("minimal-changes")}`],
    ["the user edited the rule", `${section}\n${block("minimal-changes").trim()} Ask first.\n`],
    ["the user added lines after the rule", `${section}\n${block("minimal-changes")}\nAsk before a rewrite.\n`],
  ])("keeps the rule when %s", (_why, content) => {
    expect(dropCoveredRules(content, rules)).toBe(content);
  });
});

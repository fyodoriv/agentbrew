import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import { lintRuleConflicts, REPO_GUIDE_BYTE_BUDGET, type RuleSource } from "./rules-conflict-lint.js";

/** Bytes the bootstrap template may use; the deployed file adds owner rules. */
const TEMPLATE_BYTE_BUDGET = 12_000;

const root = process.cwd();
const read = (rel: string) => readFileSync(join(root, rel), "utf-8");

function catalogRules(): RuleSource {
  const catalog = yaml.load(read("src/catalog.yaml")) as {
    rules?: { name: string; recommended?: boolean; content?: string }[];
  };
  const body = (catalog.rules ?? [])
    .filter((rule) => rule.recommended && rule.content)
    .map((rule) => `## ${rule.name}\n\n${rule.content}`)
    .join("\n\n");
  return { path: "src/catalog.yaml (recommended rules)", content: body, repoRoot: root };
}

describe("public rule sources keep one owner per rule", () => {
  it("template, repo guide, and recommended catalog rules lint clean", () => {
    const sources: RuleSource[] = [
      {
        path: "templates/AGENTS.md",
        content: read("templates/AGENTS.md"),
        budgetBytes: TEMPLATE_BYTE_BUDGET,
        repoRoot: root,
      },
      { path: "AGENTS.md", content: read("AGENTS.md"), budgetBytes: REPO_GUIDE_BYTE_BUDGET, repoRoot: root },
      catalogRules(),
    ];
    const findings = lintRuleConflicts(sources).map((f) => `${f.path}:${f.line ?? ""} [${f.ruleId}] ${f.message}`);
    expect(findings).toEqual([]);
  });
});

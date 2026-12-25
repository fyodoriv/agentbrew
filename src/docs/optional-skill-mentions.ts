/**
 * Shipped text may name a skill that a person can turn off (#2701) only with a
 * fallback: "if installed" or "when it is installed" on the same line or on the
 * line that continues it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** Names that are also plain words. They count only when written as a skill. */
const WORDS = ["migrate", "prototype", "sweep"];
const NAMES = [
  "amex-travel",
  "chase-travel",
  "cli-design",
  "hallmark",
  "markdown-for-gdoc",
  "playwright-best-practices",
  "project-audit",
  "receiving-code-review",
  "requesting-code-review",
  "session-report",
  "skill-creator",
  "spec-driven-development",
  "strategic-review",
  "writing-plans",
];
export const OPTIONAL_SKILLS = [...NAMES, ...WORDS].sort();

const word = WORDS.join("|");
const MENTION = new RegExp(
  `(?<![\\w-])(?:${NAMES.join("|")})(?![\\w-])|\`/?(?:${word})\`|\\b(?:${word}) skill\\b|\\(use (?:${word})\\b`,
);
const FALLBACK = /\b(?:if|when)\b[^.|]{0,60}\binstalled\b/i;
const NEW_BLOCK = /^\s*(?:$|[-*+|#>]|\d+\.)/;

export function bareMentions(text: string): { line: number; text: string }[] {
  const lines = text.split("\n");
  return lines.flatMap((line, index) => {
    if (!MENTION.test(line)) return [];
    const next = lines[index + 1] ?? "";
    const phrase = NEW_BLOCK.test(next) ? line : `${line} ${next.trim()}`;
    return FALLBACK.test(phrase) ? [] : [{ line: index + 1, text: line.trim() }];
  });
}

/** Text that agentbrew deploys to agents. A skill in the group may name another. */
export function shippedTextFiles(root: string): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === "evals" || OPTIONAL_SKILLS.includes(entry.name) ? [] : walk(path);
      }
      return /\.mdc?$/.test(entry.name) && !["README.md", "SOURCES.md"].includes(entry.name) ? [path] : [];
    });
  return [
    ...["skill-plugins", "templates", "commands"].flatMap((dir) => walk(join(root, dir))),
    join(root, "docs", "shared-rules.md"),
  ];
}

export function bareSkillMentions(root: string): string[] {
  return shippedTextFiles(root).flatMap((file) =>
    bareMentions(readFileSync(file, "utf8")).map((hit) => `${relative(root, file)}:${hit.line}: ${hit.text}`),
  );
}

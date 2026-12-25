/**
 * Shipped text may name a skill that a person can turn off (#2701) only with a
 * fallback in the same sentence: "if installed" or "when it is installed".
 * Wrapped lines are joined first. A paragraph that depends on the repo using
 * the skill has its own condition.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/** Names that are also plain words. They count only when written as a skill. */
const WORDS = ["hallmark", "migrate", "prototype", "sweep"];
const NAMES = [
  "amex-travel",
  "chase-travel",
  "cli-design",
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

const word = `(?:${WORDS.join("|")})`;
const MENTION = new RegExp(
  [
    `(?<![\\w-])(?:${NAMES.join("|")})(?![\\w-])`,
    `\`/?${word}\``,
    `(?<![\\w./~-])/${word}(?![\\w/-])`,
    `\\b(?:use|run|load|read|invoke)\\s+(?:[\\w-]+\\s+(?:or|and)\\s+)?${word}(?![\\w-])`,
    `\\b${word}\\s+skill\\b`,
  ].join("|"),
  "i",
);
const FALLBACK = /\b(?:if|when)\b[^.|]{0,60}\binstalled\b/i;
const REPO_CONDITION = /\b(?:if the project\b[^.]{0,20}\buses|is not used in this repo)\b/i;
const NEW_BLOCK = /^\s*(?:$|[-*+]\s|\d+\.\s|[|#>]|```)/;

/** Paragraphs, list items and table rows, each with its wrapped lines. */
function blocks(text: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  let fenced = false;
  let open = false;
  text.split("\n").forEach((line, index) => {
    const fence = line.trimStart().startsWith("```");
    if (fence) fenced = !fenced;
    if (open && !fenced && !NEW_BLOCK.test(line)) {
      found[found.length - 1].text += ` ${line.trim()}`;
      return;
    }
    found.push({ line: index + 1, text: line.trim() });
    open = !fenced && !fence && line.trim() !== "" && !/^\s*[|#]/.test(line);
  });
  return found;
}

export function bareMentions(text: string): { line: number; text: string }[] {
  return blocks(text).flatMap((block) => {
    if (REPO_CONDITION.test(block.text)) return [];
    return block.text
      .split(/(?<=[.!?;])\s+/)
      .filter((sentence) => MENTION.test(sentence) && !FALLBACK.test(sentence))
      .map((sentence) => ({ line: block.line, text: sentence }));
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

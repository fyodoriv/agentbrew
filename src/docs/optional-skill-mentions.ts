/**
 * Shipped text may name a skill that a person can turn off (#2701) only with a
 * fallback in the same sentence: "if installed" or "when it is installed".
 * Wrapped lines are joined first. A paragraph that depends on the repo using
 * the skill has its own condition.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export const OPTIONAL_SKILLS = [
  "amex-travel",
  "chase-travel",
  "cli-design",
  "hallmark",
  "markdown-for-gdoc",
  "migrate",
  "playwright-best-practices",
  "project-audit",
  "prototype",
  "receiving-code-review",
  "requesting-code-review",
  "session-report",
  "skill-creator",
  "spec-driven-development",
  "strategic-review",
  "sweep",
  "writing-plans",
];

function mentionPattern(names: string[]): RegExp {
  // Single words need a skill form. A filename such as README.md is not a skill.
  const singleWord = /^\w+$/;
  const words = names.filter((name) => singleWord.test(name));
  const other = names
    .filter((name) => !singleWord.test(name))
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const patterns: string[] = [];
  if (other.length) patterns.push(`(?<![\\w-])(?:${other.join("|")})(?![\\w-])`);
  if (words.length) {
    const word = `(?:${words.join("|")})`;
    patterns.push(
      `\`/?${word}\``,
      `(?<![\\w./~-])/${word}(?![\\w/-]|\\.\\w)`,
      `\\b(?:use|run|load|read|invoke)\\s+(?:[\\w-]+\\s+(?:or|and)\\s+)?${word}(?![\\w/-]|\\.\\w)`,
      `\\b${word}\\s+skill\\b`,
    );
  }
  return new RegExp(patterns.join("|"), "gi");
}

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
      found[found.length - 1].text += `\n${line.trim()}`;
      return;
    }
    found.push({ line: index + 1, text: line.trim() });
    open = !fenced && !fence && line.trim() !== "" && !/^\s*[|#]/.test(line);
  });
  return found;
}

export function bareMentions(text: string, mention = mentionPattern(OPTIONAL_SKILLS)) {
  return blocks(text).flatMap((block) => {
    if (REPO_CONDITION.test(block.text)) return [];
    let offset = 0;
    return block.text.split(/(?<=[.!?;])(?=\s)/).flatMap((sentence) => {
      const start = offset;
      offset += sentence.length;
      if (FALLBACK.test(sentence)) return [];
      return Array.from(sentence.matchAll(mention), (match) => {
        const line = block.line + block.text.slice(0, start + match.index).split("\n").length - 1;
        return { line, text: match[0] };
      });
    });
  });
}

function instructionFile(name: string, hooks: boolean): boolean {
  if (hooks) return name.endsWith(".sh") && !name.endsWith(".test.sh");
  return /\.mdc?$/.test(name) && !["README.md", "SOURCES.md"].includes(name);
}

/** Ignore instructions for skills that are themselves off. */
export function shippedTextFiles(root: string, names = OPTIONAL_SKILLS): string[] {
  const walk = (dir: string, hooks: boolean): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === "evals" || names.includes(entry.name.toLowerCase()) ? [] : walk(path, hooks);
      }
      return entry.isFile() && instructionFile(entry.name, hooks) ? [path] : [];
    });
  return [
    ...["skill-plugins", "templates", "commands", "hooks/checks"]
      .map((dir) => join(root, dir))
      .filter(existsSync)
      .flatMap((dir) => walk(dir, dir === join(root, "hooks/checks"))),
    join(root, "docs", "shared-rules.md"),
  ].filter(existsSync);
}

export function bareSkillMentions(root: string, names = OPTIONAL_SKILLS): string[] {
  if (!names.length) return [];
  const mention = mentionPattern(names);
  return shippedTextFiles(root, names).flatMap((file) =>
    bareMentions(readFileSync(file, "utf8"), mention).map((hit) => `${relative(root, file)}:${hit.line}: ${hit.text}`),
  );
}

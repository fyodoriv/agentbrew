import { parse, stringify } from "@iarna/toml";
import { type AST, parseTOML } from "toml-eslint-parser";

function keyParts(node: AST.TOMLKeyValue): string[] {
  return node.key.keys.map((part) => (part.type === "TOMLBare" ? part.name : part.value));
}

function entryRanges(node: AST.TOMLTable | AST.TOMLKeyValue, key: string, name: string): AST.Range[] {
  const path = node.type === "TOMLTable" ? node.resolvedKey : keyParts(node);
  if (path[0] !== key) return [];
  if (path[1] === name) return [node.range];
  if (node.type !== "TOMLTable" || path.length !== 1) return [];
  return node.body.filter((entry) => keyParts(entry)[0] === name).map((entry) => entry.range);
}

interface TomlEdit {
  range: AST.Range;
  replacement: string;
}

function serverEdits(
  text: string,
  root: AST.TOMLTopLevelTable,
  key: string,
  name: string,
  section: string,
): { edits: TomlEdit[]; append: string } {
  const ranges = root.body.flatMap((node) => entryRanges(node, key, name));
  const first = ranges[0];
  const inPlace = first && root.body.some((node) => node.type === "TOMLTable" && node.range === first);
  const edits: TomlEdit[] = [];
  for (const [start, end] of ranges) {
    const previous = edits.at(-1);
    if (previous && !text.slice(previous.range[1], start).trim()) {
      previous.range[1] = end;
    } else {
      edits.push({ range: [start, end], replacement: "" });
    }
  }
  if (inPlace && section) edits[0].replacement = section.trimEnd();
  for (const edit of edits) {
    if (!edit.replacement) edit.range[1] += text.slice(edit.range[1]).match(/^\r?\n/)?.[0].length ?? 0;
  }
  return { edits, append: inPlace ? "" : section };
}

/** Replace server tables in place. Keep the original text outside those definitions. */
export function editTomlServers(
  text: string,
  key: string,
  changes: Map<string, Record<string, unknown> | undefined>,
): string {
  try {
    const root = parseTOML(text).body[0];
    if (root.body.some((node) => node.type === "TOMLKeyValue" && keyParts(node).join(".") === key)) {
      throw new Error("This config declares the MCP server table as a single value.");
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const plan = [...changes].map(([name, entry]) => {
      const section = entry ? stringify({ [key]: { [name]: entry } } as Parameters<typeof stringify>[0]) : "";
      return serverEdits(text, root, key, name, section.replaceAll("\n", eol));
    });
    const edits = plan.flatMap(({ edits }) => edits).sort((a, b) => b.range[0] - a.range[0]);
    let next = text;
    for (const {
      range: [start, end],
      replacement,
    } of edits) {
      next = next.slice(0, start) + replacement + next.slice(end);
    }
    const append = plan
      .map(({ append }) => append)
      .filter(Boolean)
      .join(eol);
    if (append && next && !next.endsWith(eol + eol)) next += next.endsWith(eol) ? eol : eol + eol;
    next += append;
    parse(next);
    return next;
  } catch {
    throw new Error("Could not edit Codex MCP server tables without rewriting the rest of the config.");
  }
}

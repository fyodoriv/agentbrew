import { parse, stringify } from "@iarna/toml";
import { type AST, parseTOML } from "toml-eslint-parser";

function keyParts(node: AST.TOMLKeyValue): string[] {
  return node.key.keys.map((part) => (part.type === "TOMLBare" ? part.name : part.value));
}

function entryRanges(node: AST.TOMLTable | AST.TOMLKeyValue, key: string, names: Set<string>): AST.Range[] {
  const path = node.type === "TOMLTable" ? node.resolvedKey : keyParts(node);
  if (path[0] !== key) return [];
  const name = path[1];
  if (typeof name === "string" && names.has(name)) return [node.range];
  if (node.type !== "TOMLTable" || path.length !== 1) return [];
  return node.body.filter((entry) => names.has(keyParts(entry)[0])).map((entry) => entry.range);
}

/** Remove only changed server definitions and append their replacements. Keep all other bytes. */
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
    const names = new Set(changes.keys());
    const ranges = root.body.flatMap((node) => entryRanges(node, key, names));
    let next = text;
    for (const [start, end] of ranges.reverse()) {
      next = next.slice(0, start) + next.slice(end);
    }
    for (const [name, entry] of changes) {
      if (!entry) continue;
      const section = stringify({ [key]: { [name]: entry } } as Parameters<typeof stringify>[0]);
      next += `\n${section}`;
    }
    parse(next);
    return next;
  } catch {
    throw new Error("Could not edit Codex MCP server tables without rewriting the rest of the config.");
  }
}

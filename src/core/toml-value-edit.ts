import TOML from "@iarna/toml";
import { type AST, parseTOML } from "toml-eslint-parser";

/**
 * Set top-level string keys in TOML text and leave everything else as it was,
 * comments included. Returns undefined when that cannot be done: a nested key,
 * or a name that a table already uses.
 */
export function setTopLevelTomlStrings(text: string, settings: ReadonlyArray<[string, string]>): string | undefined {
  let next = text;
  for (const [key, value] of settings) {
    if (key.includes(".")) return undefined;
    next = setOne(next, key, value);
    try {
      if ((TOML.parse(next) as Record<string, unknown>)[key] !== value) return undefined;
    } catch {
      return undefined;
    }
  }
  return next;
}

function keyName(node: AST.TOMLKeyValue): string | undefined {
  const [first, ...rest] = node.key.keys;
  if (rest.length > 0) return undefined;
  return first.type === "TOMLBare" ? first.name : first.value;
}

function setOne(text: string, key: string, value: string): string {
  const pairs = parseTOML(text).body[0].body.filter((node) => node.type === "TOMLKeyValue");
  const quoted = JSON.stringify(value);
  const found = pairs.find((node) => keyName(node) === key);
  if (found) return text.slice(0, found.value.range[0]) + quoted + text.slice(found.value.range[1]);

  // A new key goes after the last top-level line, so it stays outside every table.
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const line = `${key} = ${quoted}${newline}`;
  const last = pairs.at(-1);
  if (!last) return line + text;
  const end = text.indexOf("\n", last.range[1]);
  if (end === -1) return `${text}${newline}${line}`;
  return text.slice(0, end + 1) + line + text.slice(end + 1);
}

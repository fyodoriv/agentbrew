import { parse, stringify } from "@iarna/toml";
import { type AST, parseTOML } from "toml-eslint-parser";
import type { CodexHeaderReceipts } from "../types.js";

const RECEIPT_PREFIX = "# agentbrew MCP header receipts: ";

function headerReceiptComment(text: string): AST.Range | undefined {
  if (!text.includes(RECEIPT_PREFIX)) return undefined;
  return parseTOML(text).comments.find(
    (comment) => comment.loc.start.column === 0 && text.startsWith(RECEIPT_PREFIX, comment.range[0]),
  )?.range;
}

export function readTomlHeaderReceipts(text: string): CodexHeaderReceipts | undefined {
  const range = headerReceiptComment(text);
  if (!range) return undefined;
  const [start, end] = range;
  try {
    const value: unknown = JSON.parse(text.slice(start + RECEIPT_PREFIX.length, end));
    if (
      isRecord(value) &&
      Object.values(value).every(
        (fields) => isRecord(fields) && Object.values(fields).every((field) => typeof field === "string"),
      )
    ) {
      return value as CodexHeaderReceipts;
    }
  } catch {
    // A damaged receipt cannot establish ownership.
  }
  return {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function writeTomlHeaderReceipts(text: string, receipts: CodexHeaderReceipts): string {
  const line = `${RECEIPT_PREFIX}${JSON.stringify(receipts)}`;
  const range = headerReceiptComment(text);
  if (range) return applyEdits(text, [{ range, replacement: line }]);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return `${line}${eol}${text}`;
}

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

export interface TomlArgPin {
  field: string;
  index: number;
  from: string;
  to: string;
}

function collectArgPins(
  node: AST.TOMLKeyValue,
  parent: (string | number)[],
  key: string,
  pins: ReadonlyMap<string, TomlArgPin[]>,
  edits: TomlEdit[],
): void {
  const path = [...parent, ...keyParts(node)];
  if (path[0] !== key) return;
  if (node.value.type === "TOMLInlineTable" && path.length < 3) {
    for (const entry of node.value.body) collectArgPins(entry, path, key, pins, edits);
  }
  if (path.length !== 3 || typeof path[1] !== "string" || node.value.type !== "TOMLArray") return;
  for (const pin of pins.get(path[1]) ?? []) {
    const arg = node.value.elements[pin.index];
    if (path[2] !== pin.field || arg?.type !== "TOMLValue" || arg.kind !== "string" || arg.value !== pin.from) continue;
    edits.push({
      range: arg.range,
      replacement: arg.style === "literal" ? `'${pin.to}'` : JSON.stringify(pin.to),
    });
  }
}

function applyEdits(text: string, edits: TomlEdit[]): string {
  let next = text;
  for (const {
    range: [start, end],
    replacement,
  } of edits.sort((a, b) => b.range[0] - a.range[0])) {
    next = next.slice(0, start) + replacement + next.slice(end);
  }
  return next;
}

/** Replace only the package arguments. Keep the array layout and comments. */
export function pinTomlServerArgs(text: string, key: string, pins: ReadonlyMap<string, TomlArgPin[]>): string {
  const edits: TomlEdit[] = [];
  for (const node of parseTOML(text).body[0].body) {
    if (node.type === "TOMLKeyValue") collectArgPins(node, [], key, pins, edits);
    else for (const entry of node.body) collectArgPins(entry, node.resolvedKey, key, pins, edits);
  }
  const pinCount = [...pins.values()].reduce((count, args) => count + args.length, 0);
  if (edits.length !== pinCount) throw new Error("Could not locate every Codex MCP package argument.");
  const next = applyEdits(text, edits);
  parse(next);
  return next;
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
    const inline = root.body.find(
      (node): node is AST.TOMLKeyValue =>
        node.type === "TOMLKeyValue" &&
        node.value.type === "TOMLInlineTable" &&
        node.key.keys.length === 1 &&
        keyParts(node)[0] === key,
    );
    if (inline) {
      const servers = new Map(Object.entries(parse(text)[key] as Record<string, unknown>));
      for (const [name, entry] of changes) {
        if (entry) servers.set(name, entry);
        else servers.delete(name);
      }
      const replacement = stringify.value(Object.fromEntries(servers) as Parameters<typeof stringify.value>[0]);
      const next = applyEdits(text, [{ range: inline.value.range, replacement }]);
      parse(next);
      return next;
    }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const plan = [...changes].map(([name, entry]) => {
      const section = entry ? stringify({ [key]: { [name]: entry } } as Parameters<typeof stringify>[0]) : "";
      return serverEdits(text, root, key, name, section.replaceAll("\n", eol));
    });
    let next = applyEdits(
      text,
      plan.flatMap(({ edits }) => edits),
    );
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

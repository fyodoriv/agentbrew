/**
 * Write a new JSON value back into a config file's existing text, changing
 * only the parts that differ.
 *
 * `JSON.stringify` of a parsed file rewrites every value the person wrote:
 * `\u000a` becomes `\n`, `\/` becomes `/`, `\u2192` becomes `→`, and
 * one-line arrays are spread over many lines. Sync writes shared files such
 * as `~/.claude/settings.json`, so it must not touch the person's own text.
 * This module edits the original text path by path (offsets from
 * `jsonc-parser`), so unchanged values keep their exact bytes. New values
 * use two-space JSON, indented to match their neighbours. Comments stay:
 * removing or adding a member never cuts the text around it.
 */
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createScanner, findNodeAtLocation, type Node, type ParseError, parse, parseTree, visit } from "jsonc-parser";

type JsonPath = (string | number)[];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Parse JSON with comments; undefined on a syntax error or a trailing comma. */
function parseWithComments(text: string): unknown {
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: false, disallowComments: false });
  return errors.length === 0 ? value : undefined;
}

const nodeEnd = (node: Node): number => node.offset + node.length;

// jsonc-parser declares its token kinds as a const enum, which isolated modules cannot read.
const COMMA_TOKEN = 5;
const LINE_COMMENT_TOKEN = 12;
const BLOCK_COMMENT_TOKEN = 13;
const LINE_BREAK_TOKEN = 14;
const SPACE_TOKEN = 15;

/** Offset of the first comma after `offset` with only space and comments before it, or -1. */
function commaAfter(text: string, offset: number): number {
  const scanner = createScanner(text, false);
  scanner.setPosition(offset);
  let token: number = scanner.scan();
  while ([LINE_COMMENT_TOKEN, BLOCK_COMMENT_TOKEN, LINE_BREAK_TOKEN, SPACE_TOKEN].includes(token)) {
    token = scanner.scan();
  }
  return token === COMMA_TOKEN ? scanner.getTokenOffset() : -1;
}

/** Offset just past the spaces and comments that follow `offset` on its line. */
function endOfLineNotes(text: string, offset: number): number {
  const scanner = createScanner(text, false);
  scanner.setPosition(offset);
  let end = offset;
  let token: number = scanner.scan();
  while ([LINE_COMMENT_TOKEN, BLOCK_COMMENT_TOKEN, SPACE_TOKEN].includes(token)) {
    end = scanner.getPosition();
    token = scanner.scan();
  }
  return end;
}

/** Every comment in the text, in order. */
export function commentsIn(text: string): string[] {
  const found: string[] = [];
  visit(text, { onComment: (offset, length) => void found.push(text.slice(offset, offset + length)) });
  return found;
}

/** Edits JSON text in place. Each edit re-parses, so offsets stay correct. */
class TextEditor {
  constructor(
    public text: string,
    private readonly eol: string,
  ) {}

  private node(path: JsonPath): Node {
    const root = parseTree(this.text);
    const node = root && findNodeAtLocation(root, path);
    if (!node) throw new Error(`no JSON node at ${path.join(".")}`);
    return node;
  }

  private splice(start: number, end: number, insert: string): void {
    this.text = this.text.slice(0, start) + insert + this.text.slice(end);
  }

  /** Leading whitespace of the line that holds `offset`. */
  private indentAt(offset: number): string {
    const lineStart = this.text.lastIndexOf("\n", offset - 1) + 1;
    return /^[ \t]*/u.exec(this.text.slice(lineStart))?.[0] ?? "";
  }

  private onOwnLine(offset: number): boolean {
    const lineStart = this.text.lastIndexOf("\n", offset - 1) + 1;
    return this.text.slice(lineStart, offset).trim() === "";
  }

  private render(value: unknown, indent: string): string {
    return JSON.stringify(value, null, 2)
      .split("\n")
      .join(this.eol + indent);
  }

  private replace(path: JsonPath, value: unknown): void {
    const node = this.node(path);
    this.splice(node.offset, nodeEnd(node), this.render(value, this.indentAt(node.offset)));
  }

  /** Remove an object member or array item and its comma; the text around it stays. */
  private remove(path: JsonPath): void {
    const value = this.node(path);
    const item = value.parent?.type === "property" ? value.parent : value;
    const siblings = item.parent?.children;
    if (!siblings) throw new Error(`no container at ${path.join(".")}`);
    const index = siblings.indexOf(item);
    const comma = commaAfter(this.text, nodeEnd(item));
    if (comma >= 0) {
      this.cut(item.offset, comma + 1);
      return;
    }
    this.cut(item.offset, nodeEnd(item));
    if (index > 0) {
      const previous = commaAfter(this.text, nodeEnd(siblings[index - 1]));
      this.splice(previous, previous + 1, "");
    }
  }

  /** Delete a range, with its line or the space before it when nothing else needs them. */
  private cut(start: number, end: number): void {
    const before = this.text.slice(0, start).replace(/[ \t]+$/u, "");
    const after = this.text.slice(end).replace(/^[ \t]+/u, "");
    const endsLine = /^(\r?\n|$)/u.test(after);
    if (before.endsWith("\n")) {
      // A comment or the next item on the same line keeps the indentation.
      if (endsLine) this.text = before.replace(/\r?\n$/u, "") + after;
      else this.text = this.text.slice(0, start) + after;
    } else if (/[[{]$/u.test(before)) {
      this.text = before + after;
    } else {
      this.text = before + this.text.slice(end);
    }
  }

  /** Append an object member (`key` set) or array item after the last child. */
  private append(parentPath: JsonPath, key: string | undefined, value: unknown): void {
    const parent = this.node(parentPath);
    const last = parent.children?.at(-1);
    const prefix = key === undefined ? "" : `${JSON.stringify(key)}: `;
    if (!last) {
      this.fill(parent, key, value);
    } else if (this.onOwnLine(last.offset)) {
      const indent = this.indentAt(last.offset);
      // The comma follows the value; the new line follows that value's comment.
      const lineEnd = endOfLineNotes(this.text, nodeEnd(last));
      this.splice(lineEnd, lineEnd, `${this.eol}${indent}${prefix}${this.render(value, indent)}`);
      this.splice(nodeEnd(last), nodeEnd(last), ",");
    } else {
      this.splice(nodeEnd(last), nodeEnd(last), `, ${prefix}${JSON.stringify(value)}`);
    }
  }

  /** Put the first child into an empty object or array, below any comment in it. */
  private fill(parent: Node, key: string | undefined, value: unknown): void {
    const indent = this.indentAt(parent.offset);
    const inner = this.text.slice(parent.offset + 1, nodeEnd(parent) - 1);
    if (inner.trim() === "") {
      const whole = key === undefined ? [value] : { [key]: value };
      this.splice(parent.offset, nodeEnd(parent), this.render(whole, indent));
      return;
    }
    const childIndent = `${indent}  `;
    const prefix = key === undefined ? "" : `${JSON.stringify(key)}: `;
    const child = `${childIndent}${prefix}${this.render(value, childIndent)}`;
    const close = nodeEnd(parent) - 1;
    const bodyEnd = parent.offset + 1 + inner.trimEnd().length;
    this.splice(bodyEnd, close, `${this.eol}${child}${this.eol}${indent}`);
  }

  update(path: JsonPath, before: unknown, after: unknown): void {
    if (isDeepStrictEqual(before, after)) return;
    if (isPlainObject(before) && isPlainObject(after)) {
      this.updateObject(path, before, after);
    } else if (Array.isArray(before) && Array.isArray(after)) {
      this.updateArray(path, before, after);
    } else {
      this.replace(path, after);
    }
  }

  private updateObject(path: JsonPath, before: Record<string, unknown>, after: Record<string, unknown>): void {
    for (const key of Object.keys(before)) {
      if (!Object.hasOwn(after, key)) this.remove([...path, key]);
    }
    for (const [key, value] of Object.entries(after)) {
      if (Object.hasOwn(before, key)) this.update([...path, key], before[key], value);
      else this.append(path, key, value);
    }
  }

  /**
   * Same length: edit item by item. Otherwise remove the old items that are
   * gone, then edit or append item by item.
   */
  private updateArray(path: JsonPath, before: unknown[], after: unknown[]): void {
    const kept = [...before];
    if (kept.length !== after.length) this.removeGone(path, kept, after);
    after.forEach((item, i) => {
      if (i < kept.length) this.update([...path, i], kept[i], item);
      else this.append(path, undefined, item);
    });
  }

  private removeGone(path: JsonPath, kept: unknown[], after: unknown[]): void {
    for (let i = kept.length - 1; i >= 0; i--) {
      if (!after.some((item) => isDeepStrictEqual(item, kept[i]))) {
        this.remove([...path, i]);
        kept.splice(i, 1);
      }
    }
    for (let i = kept.length - 1; i >= after.length; i--) {
      this.remove([...path, i]);
      kept.pop();
    }
  }
}

/**
 * Return the text for `next`, reusing `originalText` for every unchanged
 * value and comment. Falls back to plain `JSON.stringify` when there is no
 * original text, the original is not valid JSON, or the edit does not
 * round-trip.
 */
export function jsonTextFor(originalText: string | undefined, value: unknown): string {
  // A key set to `undefined` is not in the file, so it is not a difference.
  const next = value === undefined ? value : JSON.parse(JSON.stringify(value));
  if (originalText === undefined || originalText.trim() === "") return serialize(next);
  const before = parseWithComments(originalText);
  if (!isPlainObject(before) || !isPlainObject(next)) return serialize(next);
  const eol = originalText.includes("\r\n") ? "\r\n" : "\n";
  const editor = new TextEditor(originalText, eol);
  try {
    editor.update([], before, next);
  } catch {
    return serialize(next);
  }
  return isDeepStrictEqual(parseWithComments(editor.text), next) ? editor.text : serialize(next);
}

/** The file's current text, or undefined when it is missing or unreadable. */
export function existingText(filePath: string): string | undefined {
  try {
    return existsSync(filePath) ? readFileSync(filePath, "utf-8") : undefined;
  } catch {
    return undefined;
  }
}

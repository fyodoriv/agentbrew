/**
 * Strict reads for the JSON config files that sync rewrites.
 *
 * A lenient read returns `{}` on a syntax error. The write that follows then
 * saves only agentbrew's keys, and the person's other keys are lost. Every
 * read that feeds a write uses `readJsonFileStrict` instead: it throws a
 * `ConfigError` that names the file and the first syntax error. The message
 * never quotes the file's text, because a settings file can hold tokens.
 */
import { existsSync, readFileSync } from "node:fs";
import { type ParseError, parse, printParseErrorCode } from "jsonc-parser";
import { parseJsonc } from "../utils.js";
import { AgentBrewError, ConfigError } from "./errors.js";

const LEFT_UNCHANGED = "agentbrew left it unchanged. Fix the file, then run `agentbrew sync` again.";

function position(text: string, offset: number): string {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - before.lastIndexOf("\n");
  return `line ${line}, column ${column}`;
}

/** Where the first syntax error is; never the text there, which can hold a token. */
export function jsonErrorPosition(text: string): string | undefined {
  const errors: ParseError[] = [];
  parse(text, errors, { allowTrailingComma: false, disallowComments: true });
  return errors[0] ? position(text, errors[0].offset) : undefined;
}

/**
 * Parse a JSON config file for a write path. A missing or blank file is `{}`.
 * `allowComments` matches the lenient reader of the same file; trailing
 * commas are always an error, because the writers cannot keep them.
 */
export function readJsonFileStrict(filePath: string, options: { allowComments: boolean }): unknown {
  if (!existsSync(filePath)) return {};
  const text = readFileSync(filePath, "utf-8");
  if (text.trim() === "") return {};
  const errors: ParseError[] = [];
  parse(text, errors, { allowTrailingComma: false, disallowComments: !options.allowComments });
  const first = errors[0];
  if (first) {
    const where = `${printParseErrorCode(first.error)} at ${position(text, first.offset)}`;
    throw new ConfigError(filePath, `not valid JSON (${where}), so ${LEFT_UNCHANGED}`);
  }
  try {
    return options.allowComments ? parseJsonc(text) : JSON.parse(text);
  } catch (cause) {
    throw new ConfigError(filePath, `not valid JSON, so ${LEFT_UNCHANGED}`, { cause });
  }
}

/** Throw one error that names every file in `errors`; do nothing when it is empty. */
export function throwConfigErrors(errors: readonly ConfigError[]): void {
  if (errors.length === 0) return;
  if (errors.length === 1) throw errors[0];
  throw new AgentBrewError("CONFIG_ERROR", errors.map((error) => error.message).join("; "));
}

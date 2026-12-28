import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { errorMessage } from "./errors.js";

/**
 * A person's file that does not parse. The command stops here: a file read as
 * empty would be written over. Only the YAML reason is named, because the full
 * js-yaml message quotes lines of the file, and those can hold a key.
 */
export class UnreadableFileError extends Error {
  constructor(path: string, cause: unknown) {
    const { reason, mark } = (cause ?? {}) as { reason?: string; mark?: { line: number } };
    const where = mark ? `, line ${mark.line + 1}` : "";
    super(
      `Cannot read ${path}${where}: ${reason ?? errorMessage(cause)}. Nothing was changed in it. Fix the file, then run the command again.`,
      { cause },
    );
    this.name = "UnreadableFileError";
  }
}

/** The YAML value in a file that exists. Throws {@link UnreadableFileError}. */
export function readYamlFile(path: string): unknown {
  try {
    return yaml.load(readFileSync(path, "utf-8"));
  } catch (e) {
    throw new UnreadableFileError(path, e);
  }
}

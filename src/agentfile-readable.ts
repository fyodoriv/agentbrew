import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";
import { readYamlFile, UnreadableFileError } from "./core/unreadable-file.js";

/** The mapping in an Agentfile that exists, `{}` when the file holds nothing. */
export function readAgentfileMapping(filePath: string): Record<string, unknown> {
  const raw = readYamlFile(filePath) ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new UnreadableFileError(filePath, { reason: "it is not a list of `key: value` settings" });
  }
  return raw as Record<string, unknown>;
}

/**
 * Call before the first change of a command that writes the Agentfile later, so
 * that a damaged file stops it with nothing else changed. No Agentfile is fine.
 */
export function assertAgentfileReadable(directory: string): void {
  const path = AGENTFILE_NAMES.map((name) => join(directory, name)).find((candidate) => existsSync(candidate));
  if (path) readAgentfileMapping(path);
}

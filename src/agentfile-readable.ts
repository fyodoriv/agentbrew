import { existsSync } from "node:fs";
import { join } from "node:path";
import { AGENTFILE_NAMES } from "./core/agentfile-names.js";
import { readYamlFile, UnreadableFileError } from "./core/unreadable-file.js";
import { parseSkillsOff } from "./skills-off.js";

/** The sections that commands add to. Another shape there would be replaced. */
const LIST_SECTIONS = ["mcp", "skills", "sources"];

/** The mapping in an Agentfile that exists, `{}` when the file holds nothing. */
export function readAgentfileMapping(filePath: string): Record<string, unknown> {
  const raw = readYamlFile(filePath) ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new UnreadableFileError(filePath, { reason: "it is not a list of `key: value` settings" });
  }
  const mapping = raw as Record<string, unknown>;
  const section = LIST_SECTIONS.find((key) => mapping[key] != null && !Array.isArray(mapping[key]));
  if (section) throw new UnreadableFileError(filePath, { reason: `its \`${section}\` section is not a list` });
  return mapping;
}

/**
 * Call before the first change of a command that writes the Agentfile later, so
 * that a damaged file stops it with nothing else changed. No Agentfile is fine.
 */
export function assertAgentfileReadable(directory: string): void {
  const path = AGENTFILE_NAMES.map((name) => join(directory, name)).find((candidate) => existsSync(candidate));
  if (!path) return;
  const mapping = readAgentfileMapping(path);
  // A malformed skillsOff also stops loadAgentfile when the command records its change.
  try {
    parseSkillsOff(mapping);
  } catch (error) {
    throw new UnreadableFileError(path, error);
  }
}

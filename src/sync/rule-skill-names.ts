import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { logSkipped } from "../core/logger.js";
import { SHARED_RULES_PATH } from "../paths.js";
import { expandHome } from "../utils.js";

/**
 * Names in backticks in the rules that agents load: the instructions template
 * and the person's shared rules. A name is a skill only if a skill has it.
 */
export function ruleSkillNames(repoRoot: string): Set<string> {
  const files = [join(repoRoot, "templates", "AGENTS.md"), expandHome(SHARED_RULES_PATH)];
  const names = files
    .filter((file) => existsSync(file))
    .flatMap((file) => [...readRules(file).matchAll(/`([a-z0-9][a-z0-9-]*)`/g)].map((match) => match[1]));
  return new Set(names);
}

/** An unreadable rules file must not stop sync or lint. */
function readRules(file: string): string {
  try {
    return readFileSync(file, "utf-8");
  } catch (error) {
    logSkipped("rule-skill-names/readRules", error);
    return "";
  }
}

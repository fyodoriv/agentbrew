/** Warns when the rules of an Agentfile changed since its last apply (#992). Reads only. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import chalk from "chalk";
import { parseAgentfile } from "../agentfile.js";
import { resolveAgentfileRules } from "../agentfile-apply.js";
import { AGENTFILE_NAMES } from "../core/agentfile-names.js";
import type { AgentBrewState } from "../types.js";
import { hashAgentfileRuleBody } from "./stale-agentfile-artifacts.js";

const tilde = (path: string) => path.replace(homedir(), "~");

export function readOwnedRules(state: AgentBrewState | undefined, id: string): string | undefined {
  const root = state?.agentfileRuleOwners?.[id];
  const source = state?.agentfileRuleSources?.[id];
  if (!root || !source) return;
  try {
    const { rules } = parseAgentfile(readFileSync(source.file, "utf-8"));
    const { text, missing } = resolveAgentfileRules(rules, root);
    return missing ? undefined : text;
  } catch {
    // Parser errors can quote private file contents.
    return;
  }
}

export function warnChangedAgentfileRules(state: AgentBrewState | undefined, skipId?: string): void {
  for (const [id, source] of Object.entries(state?.agentfileRuleSources ?? {})) {
    if (id === skipId) continue;
    const text = readOwnedRules(state, id);
    if (text === undefined || hashAgentfileRuleBody(text) === source.hash) continue;
    const fix = AGENTFILE_NAMES.includes(basename(source.file))
      ? `\`agentbrew sync\` in ${tilde(dirname(source.file))}`
      : `\`agentbrew sync --agentfile ${tilde(source.file)}\``;
    console.warn(chalk.yellow(`  ⚠ The rules of ${tilde(source.file)} changed. Run ${fix}.`));
  }
}

import chalk from "chalk";
import { isKnownAgentfileSkill } from "../agentfile-apply.js";
import { logSkipped } from "../core/logger.js";
import { loadState } from "../state.js";
import { findRequestedSkillsNotDeployed } from "./skills-sync.js";

/** One warning for each skill an Agentfile lists that no agent has after sync (#2776). */
export function warnMissingSkills(requestedSkills: readonly string[]): void {
  if (requestedSkills.length === 0) return;
  try {
    const missing = findRequestedSkillsNotDeployed(loadState(), requestedSkills);
    if (missing === null) {
      // No agent to check: keep the warning for names agentbrew does not know.
      for (const name of new Set(requestedSkills)) {
        if (!isKnownAgentfileSkill(name)) console.warn(chalk.yellow(`  ⚠ Unknown skill in Agentfile: ${name}`));
      }
      return;
    }
    for (const { name, reason } of missing) {
      console.warn(chalk.yellow(`  ⚠ Skill '${name}' is in an Agentfile but is not installed: ${reason}.`));
    }
  } catch (e) {
    logSkipped("sync/missing-skills/warnMissingSkills", e);
    /* non-fatal — the check must never fail a sync */
  }
}

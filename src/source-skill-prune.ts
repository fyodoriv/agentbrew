import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getStateSources } from "./agentfile.js";
import { INSTALLED_SKILLS_DIR } from "./paths.js";
import { withSkillWriter } from "./skills/refresh-admission.js";
import type { AgentBrewState } from "./types.js";
import { expandHome } from "./utils.js";

interface PruneDeps {
  /** Remove the skill's folder from the installed-skills staging dir. */
  removeStaging: (name: string) => void;
}

function isTeamOwned(source: { origin?: string }): boolean {
  return typeof source.origin === "string" && source.origin.startsWith("team:");
}

/**
 * Prune source-installed skills that the authoritative Agentfile dropped.
 *
 * `state.agentfileSkills` records the skill list of the last applied
 * authoritative Agentfile. Only a skill that was on that list and is not on
 * the new list is pruned, so a skill installed by hand is never touched. The
 * first run records the list and prunes nothing. Without this, a dropped skill
 * stayed in `skillsInstalled` and `sync --pull` copied it back.
 * A selected sync defers this call until skills are selected. The retained
 * marker also owns cleanup after its source is removed; a team-only owner keeps
 * its staging even when it is absent from the new Agentfile skill list.
 */
export function pruneDroppedAgentfileSkills(
  agentfile: { skills?: string[] },
  state: AgentBrewState,
  deps: PruneDeps,
): string[] {
  if (!agentfile.skills) return [];
  const current = [...new Set(agentfile.skills)].sort();
  const previous = state.agentfileSkills;
  state.agentfileSkills = current;
  if (!previous) return [];

  const currentSet = new Set(current);
  const pruned: string[] = [];
  for (const name of previous.filter((skill) => !currentSet.has(skill))) {
    let found = false;
    for (const source of getStateSources(state)) {
      if (isTeamOwned(source)) continue;
      const index = source.skillsInstalled.indexOf(name);
      if (index === -1) continue;
      source.skillsInstalled.splice(index, 1);
      found = true;
    }
    if (found || !getStateSources(state).some((source) => source.skillsInstalled.includes(name))) {
      deps.removeStaging(name);
      pruned.push(name);
    }
  }
  return pruned;
}

/**
 * True when a hand-added source (`origin: "user"`, set by `agentbrew install`)
 * still backs a skill installed by hand: one that the last applied
 * authoritative Agentfile did not list. The authoritative source prune keeps
 * such a source, so a hand install survives the next sync.
 * Call it before `pruneDroppedAgentfileSkills` updates `state.agentfileSkills`.
 */
export function backsHandInstalledSkill(
  source: { origin?: string; skillsInstalled?: string[] },
  state: AgentBrewState,
): boolean {
  if (source.origin !== "user") return false;
  const agentfileOwned = new Set(state.agentfileSkills ?? []);
  return (source.skillsInstalled ?? []).some((skill) => !agentfileOwned.has(skill));
}

/** Remove one skill folder from the installed-skills staging dir. No-op in dry-run. */
export function removeInstalledSkillStaging(name: string, dryRun: boolean): void {
  const stagingRoot = resolve(expandHome(INSTALLED_SKILLS_DIR));
  const skillDir = resolve(stagingRoot, name);
  if (dirname(skillDir) !== stagingRoot) throw new Error("Refusing a skill path outside its staging directory.");
  if (dryRun || !existsSync(skillDir)) return;
  withSkillWriter(() => rmSync(skillDir, { recursive: true }));
}

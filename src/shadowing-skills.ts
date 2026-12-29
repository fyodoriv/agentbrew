import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isBuiltInSkill } from "./catalog/builtin-skill.js";
import { loadCatalog } from "./catalog/types.js";
import { unmanagedAgentSkills } from "./core/agent-runtime.js";
import { offSkillKeys } from "./skills-off.js";
import { getOrcaCodexHomes } from "./sync/orca-codex-homes.js";
import { getSkillSources } from "./sync/skills-sync.js";
import { type AgentBrewState, VENDOR_NEUTRAL_SKILLS_DIR } from "./types.js";
import { expandHome } from "./utils.js";

/** A folder the person owns, where the skill agentbrew ships should be. */
export interface ShadowingSkill {
  name: string;
  directory: string;
  /** The command that puts the shipped skill back, once the folder is out of the way. */
  command: string;
}

/** The agents whose own skill folder agentbrew deploys into. */
export function skillAgents(state: AgentBrewState): AgentBrewState["agents"] {
  return state.agents.filter((agent) => agent.detected && !agent.readsFrom?.length);
}

/** True when the folder is a skill of a registered source, which sync leaves as it is. */
function isSource(path: string, sources: ReadonlySet<string>): boolean {
  if (sources.has(resolve(path))) return true;
  try {
    return sources.has(realpathSync(path));
  } catch {
    return false;
  }
}

/** Skill folders that hide a skill agentbrew ships. Reads only. */
export function collectShadowingSkills(state: AgentBrewState, onError?: (error: Error) => void): ShadowingSkill[] {
  const agents = skillAgents(state);
  const directories = new Set(agents.map((agent) => agent.skillsDir));
  if (agents.some((agent) => agent.name === "codex")) {
    try {
      for (const { path } of getOrcaCodexHomes()) {
        const skills = join(path, "skills");
        // Like sync, skip a linked skills directory that Orca does not own.
        if (lstatSync(skills, { throwIfNoEntry: false })?.isDirectory()) {
          directories.add(join("~", relative(expandHome("~"), skills)));
        }
      }
    } catch {
      // Unreadable Orca accounts must not hide warnings for other agents.
    }
  }
  // Sync deploys here too, even when no detected agent lists this folder.
  if (process.env.AGENTBREW_VENDOR_NEUTRAL !== "0") directories.add(VENDOR_NEUTRAL_SKILLS_DIR);
  const catalog = new Set(
    (loadCatalog().skills ?? []).filter((skill) => skill.source === "fyodoriv/agentbrew").map((skill) => skill.name),
  );
  const off = offSkillKeys(state);
  const candidates = [...directories].flatMap((directory) =>
    unmanagedAgentSkills(expandHome(directory))
      .filter((name) => !off.has(name.toLowerCase()) && (catalog.has(name) || isBuiltInSkill(name)))
      .map((name) => ({ name, directory })),
  );
  // Scanning every source is only needed when there is a copy to judge.
  if (candidates.length === 0) return [];
  const sources = new Set(
    getSkillSources()
      .flatMap((source) => source.scanner(source.path, onError))
      .map((path) => resolve(path)),
  );
  return (
    candidates
      .filter(({ name, directory }) => !isSource(join(expandHome(directory), name), sources))
      // Sync always links a `skill-plugins/dev` skill, and `install` of such a name
      // can pick a rule set instead. A catalog skill may not be installed yet.
      .map((skill) => ({
        ...skill,
        command: isBuiltInSkill(skill.name) ? "agentbrew sync" : `agentbrew install ${skill.name}`,
      }))
  );
}

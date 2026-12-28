import { trackDeployment } from "../measure/delivery-sync.js";
import { syncHooks as deployHooks } from "./hooks-sync.js";
import { syncRules as deployRules } from "./rules-sync.js";
import { syncSkillsOrThrow as deploySkills } from "./skills-sync.js";

// Both ordinary sync and update select these engines. Preserve each caller's arguments.
export function syncRules(...args: Parameters<typeof deployRules>) {
  return trackDeployment("rules", args[0] ?? {}, () => deployRules(...args));
}

export function syncHooks(...args: Parameters<typeof deployHooks>) {
  return trackDeployment("hooks", args[0] ?? {}, () => deployHooks(...args));
}

export function syncSkillsOrThrow(...args: Parameters<typeof deploySkills>) {
  return trackDeployment("skills", args[0] ?? {}, () => deploySkills(...args));
}

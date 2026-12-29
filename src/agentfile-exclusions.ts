import type { AgentConfig } from "./types.js";

/** Keep the original detection result across overlapping exclusions. */
export function setExclusionOwners(agent: AgentConfig, owners: string[]): void {
  if (owners.length) {
    agent.detectedBeforeExclusion ??= agent.detected;
    agent.excludedByAgentfiles = owners;
    agent.detected = false;
  } else {
    agent.detected = agent.detectedBeforeExclusion ?? true;
    delete agent.detectedBeforeExclusion;
    delete agent.excludedByAgentfiles;
  }
}

/** Replay local owner additions and removals over the latest locked state. */
export function mergeExclusionOwners(agent: AgentConfig, base: AgentConfig, local: AgentConfig, latest: AgentConfig) {
  const before = new Set(base.excludedByAgentfiles);
  const ours = new Set(local.excludedByAgentfiles);
  const owners = new Set(latest.excludedByAgentfiles);
  if (!before.size && !ours.size && !owners.size) return;
  for (const owner of before) if (!ours.has(owner)) owners.delete(owner);
  for (const owner of ours) if (!before.has(owner)) owners.add(owner);
  agent.detectedBeforeExclusion = base.detectedBeforeExclusion ?? base.detected;
  setExclusionOwners(agent, [...owners]);
}

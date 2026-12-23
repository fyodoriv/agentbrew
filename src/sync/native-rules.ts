/** Agents whose managed section of shared rules starts with the `# agentbrew` heading. */
export const HEADED_RULE_AGENTS: ReadonlySet<string> = new Set([
  "claude-code",
  "codex",
  "gemini-cli",
  "amp",
  "cline",
  "copilot",
  "firebender",
  "goose",
  "kilo",
  "roo-code",
]);

/** Managed-section content for each headed agent. Every other agent gets the shared rules as they are. */
export function nativeRules(agents: readonly string[], sharedRules: string): Map<string, string> {
  const headed = agents.filter((agent) => HEADED_RULE_AGENTS.has(agent));
  return new Map(headed.map((agent) => [agent, `# agentbrew\n\n${sharedRules}`]));
}

/**
 * Skills the Agentfile's `skillsOff:` map turns off (#2701). Each entry is a
 * skill folder name and the reason it is off. Sync deploys no link for an off
 * skill and removes the links it made; deleting the line turns it on again.
 * The list lives in `state.yaml` for the whole machine.
 */

/** Read `skillsOff:` from a parsed Agentfile. A bare key is an empty list. */
export function parseSkillsOff(raw: Record<string, unknown>): Record<string, string> | undefined {
  if (!("skillsOff" in raw)) return undefined;
  const value = raw.skillsOff;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([name, reason]) => [
      name,
      typeof reason === "string" && reason.trim() ? reason.trim() : "no reason given",
    ]),
  );
}

/** Write the list back to an Agentfile, leaving out an empty one. */
export function serializeSkillsOff(off: Record<string, string> | undefined, output: Record<string, unknown>): void {
  if (off && Object.keys(off).length > 0) output.skillsOff = off;
}

/** Off skill names in lower case, because skill names match without case. */
export function offSkillKeys(state: { skillsOff?: Record<string, string> } | undefined): Set<string> {
  return new Set(Object.keys(state?.skillsOff ?? {}).map((name) => name.toLowerCase()));
}

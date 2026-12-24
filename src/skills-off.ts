/**
 * Skills the Agentfile's `skillsOff:` key turns off (#2701): a map from skill
 * folder name to the reason it is off, or a plain list of names. Sync deploys no
 * link for an off skill and removes the links it made; deleting the line turns
 * it on again. The list lives in `state.yaml` for the whole machine.
 */

/** A `skillsOff:` value that is neither form. It fails the whole Agentfile, so
 *  the previous list stays instead of every skill turning on. */
export class SkillsOffShapeError extends Error {
  constructor() {
    super("skillsOff: must be a map of skill name to reason, or a list of skill names");
  }
}

function skillsOffEntries(value: unknown): [string, unknown][] {
  if (value === null) return [];
  if (Array.isArray(value) && value.every((name) => typeof name === "string")) {
    return value.map((name) => [name, undefined]);
  }
  if (typeof value === "object" && !Array.isArray(value)) return Object.entries(value);
  throw new SkillsOffShapeError();
}

/** Read `skillsOff:` from a parsed Agentfile. A bare key is an empty list. */
export function parseSkillsOff(raw: Record<string, unknown>): Record<string, string> | undefined {
  if (!("skillsOff" in raw)) return undefined;
  return Object.fromEntries(
    skillsOffEntries(raw.skillsOff).map(([name, reason]) => [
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

/** Split the off names by whether a skill source has a skill of that name. */
export function matchOffNames(
  state: { skillsOff?: Record<string, string> } | undefined,
  skillNames: Iterable<string>,
): { matched: string[]; unmatched: string[] } {
  const known = new Set([...skillNames].map((name) => name.toLowerCase()));
  const names = Object.keys(state?.skillsOff ?? {});
  return {
    matched: names.filter((name) => known.has(name.toLowerCase())),
    unmatched: names.filter((name) => !known.has(name.toLowerCase())),
  };
}

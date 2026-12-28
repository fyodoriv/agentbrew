/** MCPM passes env overrides verbatim. Keep references in state and never resolve them here.
 * Return the original object when registry installation can keep all overrides. */
export function mcpmEnv(env: Record<string, string>): Record<string, string> {
  const entries = Object.entries(env);
  const overrides = entries.filter(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value !== `\${${key}}`);
  return overrides.length === entries.length ? env : Object.fromEntries(overrides);
}

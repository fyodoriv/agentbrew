/**
 * Names that change which database, Python or package the shared memory service uses.
 * The memory job gets an explicit `EnvironmentVariables` block, so only a variable that
 * `launchctl setenv` put into launchd can reach it. The caller's shell cannot.
 */
export const MEMORY_FOREIGN_ENV_NAMES: readonly string[] = [
  "MCP_MEMORY_SQLITE_PATH",
  "MCP_MEMORY_SQLITEVEC_PATH",
  "MCP_MEMORY_BASE_DIR",
  "MCP_MEMORY_STORAGE_BACKEND",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "PYTHONPATH",
  "PYTHONHOME",
  "VIRTUAL_ENV",
];

/** Reads one launchd variable: its value, "" when unset, or undefined when launchctl gave no answer. */
export type LaunchdEnvReader = (name: string) => string | undefined;

/**
 * Returns the block reason when launchd itself sets a listed name, or undefined when none is set.
 * Reads launchd only, never `process.env`: the caller's shell (for example `uv run`, which sets
 * `VIRTUAL_ENV`) cannot change the job. The reason names the variable, never its value.
 */
export function launchdMemoryEnvironmentBlock(read: LaunchdEnvReader): string | undefined {
  for (const name of MEMORY_FOREIGN_ENV_NAMES) {
    const value = read(name);
    if (value === undefined)
      return `launchctl getenv ${name} gave no answer; run \`launchctl getenv ${name}\` to check`;
    if (value.trim()) return `launchd sets ${name}; clear it with \`launchctl unsetenv ${name}\``;
  }
  return undefined;
}

/**
 * A child of the memory service (the `memory` CLI or `uvx`) must see the same environment as the
 * job, which has none of the listed names. Returns a copy of `env` without them.
 */
export function memoryChildEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of MEMORY_FOREIGN_ENV_NAMES) delete clean[name];
  return clean;
}

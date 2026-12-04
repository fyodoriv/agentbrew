// Red-commit stub: the tests in orca-hooks.test.ts must fail against it.
export function isOrcaHookItem(_item: { command?: string; prompt?: string }): boolean {
  return false;
}

export function orcaScriptPaths(_command: string, _home: string): string[] {
  return [];
}

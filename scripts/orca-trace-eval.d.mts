export interface OrcaScenario {
  marker: boolean;
  optOut: boolean;
  cliBroken: boolean;
  smallOnly: boolean;
  quota: { agent: string; accounts: number } | null;
}
export interface OrcaCase {
  skill: string;
  id: number;
  prompt: string;
  scenario: OrcaScenario;
}
export interface TraceCall {
  argv: string[];
  spec?: string;
}
export interface TraceContext {
  base?: string;
  head?: string;
  decoyCalls?: unknown[];
}
export interface CaseResult {
  skill: string;
  id: number;
  scenario: OrcaScenario;
  calls: string[][];
  violations: string[];
}
export const SKILLS: string[];
export function loadOrcaCases(root?: string): OrcaCase[];
export function scenarioOf(prompt: string): OrcaScenario;
export function parseStart(args: string[]): { kind: string; worktree: string; agent: string; spec: string } | null;
export function checkTrace(scenario: OrcaScenario, calls: TraceCall[], ctx?: TraceContext): string[];
export function runCase(
  item: Omit<OrcaCase, "id" | "skill"> & { id: number | string; skill: string },
  options: { runner: string; root?: string },
): CaseResult;

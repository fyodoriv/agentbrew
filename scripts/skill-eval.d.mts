export interface Skill {
  name: string;
  dir: string;
}
export interface SkillCase {
  skill: Skill;
  id: number;
  prompt: string;
  expectations: string[];
}
export interface Init {
  tools?: string[];
  mcp_servers?: unknown[];
  skills?: string[];
  memory_paths?: unknown;
}
export interface Grade {
  expectation?: string;
  pass: boolean | null;
  reason?: string;
}
export interface Answer {
  arm: string;
  skill: string;
  id: number;
  repeat: number;
  answer: string | null | undefined;
  error?: string;
  grades: Grade[];
}
export interface Score {
  met: number;
  graded: number;
  percent: number | null;
  casesPassed: number;
  cases: number;
  ungraded: number;
}
export interface SummaryRow {
  skill: string;
  with: Score;
  without: Score;
  delta: number | null;
}

export const ARMS: string[];
export const FRAME: string;
export function foreignEmails(text: unknown): string[];
export function resolveSkill(ref: string, options?: { root?: string }): Skill;
export function loadCases(
  skill: Skill,
  options?: { only?: string },
): { cases: SkillCase[]; skipped: { skill: string; id: number; reason: string }[] };
export function systemPrompt(arm: string, skillDir: string): string;
export function claudeArgs(options: { model: string; system?: string; isolated?: boolean }): string[];
export function childEnv(env?: Record<string, string | undefined>): Record<string, string | undefined>;
export function isolationViolations(init: Init | undefined, allowedSkills?: string[]): string[];
export function preflight(options: { model: string; bin?: string; evaluated?: string[] }): { allowedSkills: string[] };
export function answer(options: {
  arm: string;
  skillDir: string;
  prompt: string;
  model: string;
  allowedSkills?: string[];
  bin?: string;
}): { output?: string; error?: string };
export function toAnswers(rows: unknown[]): Answer[];
export function summarize(answers: Answer[]): { skills: SummaryRow[]; total: SummaryRow; repeats: SummaryRow[] };
export function writeRecord(out: string, record: unknown): void;
export function findGaps(cases: SkillCase[], answers: Answer[], repeat: number): string[];
export function formatSummary(summary: ReturnType<typeof summarize>): string;
export function noScoreReasons(gaps: string[], total: SummaryRow): string[];
export function runPromptfoo(config: unknown, options: { repeat: number; dir: string; bin?: string }): unknown[];
export function main(argv: string[], deps?: { promptfoo?: (config: unknown, options: unknown) => unknown[] }): number;

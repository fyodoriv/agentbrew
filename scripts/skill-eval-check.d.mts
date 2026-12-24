import type { Answer, summarize } from "./skill-eval.mjs";

export interface Agreement {
  answers: number;
  answerPercent: number;
  verdicts: number;
  verdictPercent: number;
}
export const SHEET_ANSWERS: number;
export function sheetPath(record: string): string;
export function recordAnswers(record: unknown): Answer[];
export function pickAnswers(record: unknown): Answer[];
export function renderSheet(record: unknown, picks: Answer[]): string;
export function parseSheet(text: string): { run?: string; labels: Map<string, boolean | null> };
export function agreement(picks: Answer[], labels: Map<string, boolean | null>): Agreement;
export function judge(
  found: Agreement,
  summary: ReturnType<typeof summarize>,
): { spread: number | null; noScore: string[]; checked: boolean; missed: string[]; mark: string };
export function main(argv: string[]): number;

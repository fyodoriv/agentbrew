#!/usr/bin/env node
/**
 * Compare the grader of a saved skill eval run with a person (#2707).
 *
 *   sheet <record.json>  write <record>.labels.md: 30 answers with no grader
 *                        verdict and no arm name, for the owner to label
 *   score <record.json>  read the labels, save the agreement in the record,
 *                        and print each score with it
 *
 * Only the owner writes labels. An agent never does.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatSummary, seededRandom, summarize, writeRecord } from "./skill-eval.mjs";

export const SHEET_ANSWERS = 30;
/** Percent of answers where the grader and the person agree: the Success and Pivot lines. */
const AGREE_SUCCESS = 85;
const AGREE_PIVOT = 75;
/** Points between the highest and lowest gain of the runs: the Success and Pivot lines. */
const SPREAD_SUCCESS = 5;
const SPREAD_PIVOT = 10;
const RUNS = 3;

export const sheetPath = (record) => `${record.replace(/\.json$/, "")}.labels.md`;

const answerKey = (arm, skill, id, repeat) => `${arm}/${skill}/${id}/${repeat}`;

/** A saved record keeps verdicts in `events`. Put them back beside their answer, in expectation order. */
export function recordAnswers(record) {
  const grades = new Map();
  for (const { attributes: at } of record.events) {
    const key = answerKey(
      at["skill_eval.arm"],
      at["skill_eval.skill"],
      at["skill_eval.case_id"],
      at["skill_eval.repeat"],
    );
    const value = at["gen_ai.evaluation.score.value"];
    const found = grades.get(key) ?? [];
    found.push({ expectation: at["skill_eval.expectation"], pass: value === undefined ? null : value === 1 });
    grades.set(key, found);
  }
  return record.answers.map((a) => ({ ...a, grades: grades.get(answerKey(a.arm, a.skill, a.id, a.repeat)) ?? [] }));
}

function shuffled(items, random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * The same record always gives the same answers in the same order. Each skill
 * and arm gets an equal share, and only answers with every verdict count.
 */
export function pickAnswers(record) {
  if (!record.summary) throw new Error("this run has no score, so there is nothing to check");
  const judged = recordAnswers(record).filter(
    (a) => !a.error && a.grades.length && a.grades.every((g) => g.pass !== null),
  );
  if (judged.length < SHEET_ANSWERS) {
    throw new Error(`the check needs ${SHEET_ANSWERS} graded answers, the record has ${judged.length}`);
  }
  const random = seededRandom(1);
  const groups = new Map();
  for (const a of judged) {
    const key = `${a.skill}/${a.arm}`;
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  const queues = [...groups.values()].map((group) => shuffled(group, random));
  const picks = [];
  for (let i = 0; picks.length < SHEET_ANSWERS; i++) {
    for (const queue of queues) if (queue[i] && picks.length < SHEET_ANSWERS) picks.push(queue[i]);
  }
  return shuffled(picks, random);
}

/** A fence longer than any in the text, so an answer can never end its own block. */
function fenced(text) {
  const runs = String(text).match(/~+/g) ?? [];
  const fence = "~".repeat(Math.max(4, ...runs.map((run) => run.length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

const answerId = (i) => `A${String(i + 1).padStart(2, "0")}`;

export function renderSheet(record, picks) {
  if (picks.some((a) => !a.prompt)) throw new Error("the record holds no request text: run the eval again");
  const blocks = picks.map((a, i) => {
    const id = answerId(i);
    const checks = a.grades.map((g, n) => {
      const check = String(g.expectation).replace(/\s+/g, " ");
      return `${n + 1}. ${check}\n\nlabel ${id}.${n + 1}: `;
    });
    return [`## ${id}`, "Request:", fenced(a.prompt), "Answer:", fenced(a.answer), ...checks].join("\n\n");
  });
  return [
    "# Label these answers",
    `run: ${record.ranAt}`,
    "Only the owner writes labels. An agent never does.",
    "After each `label` line type `y` when the answer meets the check, or `n` when it does not.",
    ...blocks,
    "",
  ].join("\n\n");
}

/** The labels outside the fenced blocks, so text inside an answer is never read as a label. */
export function parseSheet(text) {
  const labels = new Map();
  let fence = null;
  let run;
  for (const line of String(text).split(/\r?\n/)) {
    if (fence) {
      if (line === fence) fence = null;
      continue;
    }
    if (/^~{4,}$/.test(line)) fence = line;
    run ??= /^run: (.+)$/.exec(line)?.[1];
    const found = /^label (A\d+\.\d+):(.*)$/.exec(line);
    if (!found) continue;
    if (labels.has(found[1])) throw new Error(`${found[1]} has two label lines`);
    const value = found[2].trim().toLowerCase();
    labels.set(found[1], ["y", "n"].includes(value) ? value === "y" : null);
  }
  return { run, labels };
}

const share = (part, whole) => Math.round((part / whole) * 1000) / 10;

/** A try passes only when every check passes, for the person as for the grader. */
export function agreement(picks, labels) {
  const rows = picks.map((a, i) => ({
    grades: a.grades,
    person: a.grades.map((_, n) => ({ id: `${answerId(i)}.${n + 1}`, pass: labels.get(`${answerId(i)}.${n + 1}`) })),
  }));
  const blank = rows.flatMap((row) => row.person.filter((p) => typeof p.pass !== "boolean").map((p) => p.id));
  if (blank.length) {
    throw new Error(`${blank.length} label(s) are not y or n: ${blank.slice(0, 10).join(", ")}`);
  }
  const answers = rows.filter((r) => r.grades.every((g) => g.pass) === r.person.every((p) => p.pass)).length;
  const verdicts = rows.flatMap((r) => r.grades.map((g, n) => g.pass === r.person[n].pass));
  return {
    answers: picks.length,
    answerPercent: share(answers, picks.length),
    verdicts: verdicts.length,
    verdictPercent: share(verdicts.filter(Boolean).length, verdicts.length),
  };
}

/** What the agreement and the runs allow: no score, an unchecked score, or a checked one. */
export function judge(found, summary) {
  const gains = summary.repeats.map((r) => r.gain_points).filter((gain) => gain !== null);
  const spread = gains.length >= RUNS ? Math.round((Math.max(...gains) - Math.min(...gains)) * 10) / 10 : null;
  const low = `agreement ${found.answerPercent}% is under ${AGREE_PIVOT}%: rewrite the rubric once, then publish no score`;
  const noScore = [
    ...(found.answerPercent < AGREE_PIVOT ? [low] : []),
    ...(spread > SPREAD_PIVOT ? [`the runs differ by ${spread} points, the limit is ${SPREAD_PIVOT}`] : []),
  ];
  const checked = !noScore.length && found.answerPercent >= AGREE_SUCCESS;
  const missed = [
    ...(found.answerPercent < AGREE_SUCCESS ? [`agreement is under ${AGREE_SUCCESS}%`] : []),
    ...(spread === null ? [`fewer than ${RUNS} runs`] : []),
    ...(spread > SPREAD_SUCCESS ? [`the runs differ by more than ${SPREAD_SUCCESS} points`] : []),
  ];
  const agrees = `(grader agrees ${found.answerPercent}%)`;
  return { spread, noScore, checked, missed, mark: checked ? agrees : `unchecked ${agrees}` };
}

const readRecord = (file) => JSON.parse(readFileSync(file, "utf-8"));

function score(recordFile) {
  const record = readRecord(recordFile);
  const picks = pickAnswers(record);
  const sheet = parseSheet(readFileSync(sheetPath(recordFile), "utf-8"));
  if (sheet.run !== record.ranAt) throw new Error("the label sheet belongs to another run");
  const found = agreement(picks, sheet.labels);
  const summary = summarize(recordAnswers(record));
  const { mark, ...check } = judge(found, summary);
  writeRecord(recordFile, {
    ...record,
    summary: { ...record.summary, grader_checked: check.checked, agreement: found },
    check,
    events: record.events.map((event) => ({
      ...event,
      attributes: { ...event.attributes, "skill_eval.grader_checked": check.checked },
    })),
  });
  console.log(
    `grader agreement with the person: ${found.answerPercent}% of ${found.answers} answers, ` +
      `${found.verdictPercent}% of ${found.verdicts} checks`,
  );
  console.log(`gain spread between runs: ${check.spread === null ? "n/a" : `${check.spread} points`}`);
  for (const s of record.skipped) console.log(`skipped ${s.skill}#${s.id}: ${s.reason}`);
  if (check.noScore.length) {
    console.log(`no score: ${check.noScore.join("; ")}`);
    return 1;
  }
  console.log(formatSummary(summary, mark));
  console.log(check.missed.length ? `success line not met: ${check.missed.join("; ")}` : "success line met");
  return 0;
}

export function main([command, recordFile]) {
  if (!["sheet", "score"].includes(command) || !recordFile) {
    throw new Error("usage: skill-eval-check.mjs sheet|score <record.json>");
  }
  if (command === "score") return score(recordFile);
  const record = readRecord(recordFile);
  const picks = pickAnswers(record);
  const out = sheetPath(recordFile);
  // "wx": a second run never overwrites labels a person typed.
  writeFileSync(out, renderSheet(record, picks), { flag: "wx" });
  console.log(`${picks.length} answers to label: ${out}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(`skill-eval-check: ${error.message}`);
    process.exit(2);
  }
}

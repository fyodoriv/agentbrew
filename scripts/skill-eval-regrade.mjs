import { readFileSync } from "node:fs";

const answerKey = (arm, skill, id, repeat) => `${arm}/${skill}/${id}/${repeat}`;
const keyOf = (a) => answerKey(a.arm, a.skill, a.id, a.repeat);
const label = (a) => `${a.arm} ${a.skill}#${a.id} repeat ${a.repeat}`;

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
  return record.answers.map((a) => ({ ...a, grades: grades.get(keyOf(a)) ?? [] }));
}

/** Keep answer text out of promptfoo's template and file variable expansion. */
export default class SavedProvider {
  constructor({ config }) {
    this.outputs = JSON.parse(readFileSync(config.outputs, "utf8"));
  }

  id() {
    return "skill-eval:saved";
  }

  async callApi(_prompt, context) {
    return { output: this.outputs[context.vars.saved_index] };
  }
}

function validateAnswer(a, repeat, index) {
  if (!/^[\w.-]+$/.test(a.skill) || !Number.isInteger(a.id) || !["with", "without"].includes(a.arm)) {
    throw new Error("invalid saved case identity");
  }
  if (!Number.isInteger(a.repeat) || a.repeat < 1 || a.repeat > repeat || index.has(keyOf(a))) {
    throw new Error(`${label(a)}: duplicate or invalid repeat`);
  }
  if (a.error || typeof a.answer !== "string" || !a.answer.trim()) throw new Error(`${label(a)}: missing answer`);
  if (!a.grades.length) throw new Error(`${label(a)}: missing checks`);
}

function requirePairs(cases, index, count) {
  for (const a of cases.values()) {
    for (let repeat = 1; repeat <= count; repeat++) {
      for (const arm of ["with", "without"]) {
        const wanted = { ...a, arm, repeat };
        if (!index.has(keyOf(wanted))) throw new Error(`${label(wanted)}: missing answer`);
      }
    }
  }
}

export function readRun(file) {
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // A JSON syntax error can quote the answer.
    throw new Error("cannot read saved record as JSON");
  }
  if (!Number.isSafeInteger(record.repeat) || record.repeat < 1) throw new Error("invalid saved repeat count");
  const answers = recordAnswers(record);
  const index = new Map();
  const cases = new Map();
  for (const a of answers) {
    validateAnswer(a, record.repeat, index);
    index.set(keyOf(a), a);
    cases.set(`${a.skill}/${a.id}`, a);
  }
  for (const { attributes: at } of record.events) {
    const a = {
      arm: at["skill_eval.arm"],
      skill: at["skill_eval.skill"],
      id: at["skill_eval.case_id"],
      repeat: at["skill_eval.repeat"],
    };
    if (!index.has(keyOf(a))) throw new Error(`${label(a)}: missing answer`);
  }
  if (!answers.length) throw new Error("no saved answers");
  requirePairs(cases, index, record.repeat);
  if (record.gaps?.length) throw new Error("saved run has gaps");
  return { record, answers, index };
}

/** A record saved before `references` existed has no field, which is the same as an empty list. */
export function checkCase(a, prompt, expectations, references = []) {
  if (a.prompt !== prompt) throw new Error(`${label(a)}: prompt changed`);
  if (JSON.stringify(a.references ?? []) !== JSON.stringify(references)) {
    throw new Error(`${label(a)}: references changed`);
  }
  const i = a.grades.findIndex((g, n) => g.expectation !== expectations[n]);
  if (i >= 0 || a.grades.length !== expectations.length) {
    throw new Error(`${label(a)}: check ${(i < 0 ? a.grades.length : i) + 1} changed`);
  }
}

export function localContext(record, allowDefault, fallback) {
  const { grader, graderContext } = record;
  const host = new URL(process.env.OLLAMA_BASE_URL || "http://localhost:11434");
  if (
    !/^ollama:chat:[\w./-]+(:[\w.-]+)?$/.test(grader) ||
    /[-:]cloud$/i.test(grader) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(host.hostname)
  ) {
    throw new Error("regrading requires a local Ollama chat grader");
  }
  if (graderContext == null) {
    if (!allowDefault) throw new Error("missing grader context: pass --use-default-context to use today's default");
    console.error(`missing grader context: using today's default of ${fallback} tokens`);
    return fallback;
  }
  if (!Number.isSafeInteger(graderContext) || graderContext < 1) throw new Error("invalid grader context");
  return graderContext;
}

const delta = (a, b) => (a === null || b === null ? "n/a" : `${Math.round((b - a) * 10) / 10} points`);

/** stderr may contain entire requests or fragments. Emit only known diagnostics. */
const DIAGNOSTICS = [
  [/timed out|timeout/i, "request timed out"],
  [/out of memory|requires more system memory/i, "insufficient memory"],
  [/exceeds the (available context size|context length)|longer than the context length/i, "grader context exceeded"],
  [/model .*not found/i, "model not found"],
  [/invalid config/i, "invalid configuration"],
  [/failed to (load|initialize) provider/i, "failed to load provider"],
  [/fetch failed|connection failed/i, "connection failed"],
  [/invalid JSON|unexpected token/i, "invalid JSON"],
];

export function diagnosticTail(stderr) {
  const tail = String(stderr ?? "")
    .trimEnd()
    .split(/\r?\n/)
    .slice(-4);
  const diagnostics = tail.flatMap((line) => {
    const code = line.match(
      /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|ENOENT|EACCES|ENOSPC|ENOMEM|EPIPE|ENOBUFS)\b/,
    );
    if (code) return [code[0]];
    const http = line.match(/\b(?:HTTP|status(?: code)?)[: ]+([45]\d\d)\b/i);
    if (http) return [`HTTP ${http[1]}`];
    const match = DIAGNOSTICS.find(([pattern]) => pattern.test(line));
    return match ? [match[1]] : [];
  });
  if (diagnostics.length) return `\n${diagnostics.join("\n")}`;
  return tail.some(Boolean) ? "\nUnrecognized grader output withheld for privacy." : "";
}

export function compareRuns(before, after, summarize) {
  const changed = [];
  if (before.record.grader !== after.record.grader) changed.push("grader");
  if (before.record.graderContext !== after.record.graderContext) changed.push("context");
  if (changed.length) console.warn(`Warning: records differ in ${changed.join(" and ")}.`);
  const flips = new Map();
  const total = { lost: 0, gained: 0, ungraded: 0 };
  const ordered = before.answers.map((a) => {
    const b = after.index.get(keyOf(a));
    if (!b || a.answer !== b.answer) throw new Error(`${label(a)}: missing or different answer`);
    checkCase(
      a,
      b.prompt,
      b.grades.map((g) => g.expectation),
      b.references,
    );
    const counts = flips.get(a.skill) ?? { lost: 0, gained: 0, ungraded: 0 };
    flips.set(a.skill, counts);
    a.grades.forEach(({ pass }, i) => {
      const next = b.grades[i].pass;
      if (pass === next && pass !== null) return;
      const change = pass === null || next === null ? "ungraded" : pass ? "lost" : "gained";
      counts[change]++;
      total[change]++;
    });
    return b;
  });
  const extra = after.answers.find((a) => !before.index.has(keyOf(a)));
  if (extra) throw new Error(`${label(extra)}: extra answer`);
  const rows = (answers) => {
    const summary = summarize(answers);
    return [...summary.skills, summary.total];
  };
  const next = rows(ordered);
  const blocked = before.record.noScore?.length || after.record.noScore?.length;
  for (const [i, row] of rows(before.answers).entries()) {
    const counts = i === next.length - 1 ? total : flips.get(row.skill);
    const change = (field) => (blocked ? "n/a" : delta(row[field], next[i][field]));
    console.log(
      `${row.skill}: met to unmet ${counts.lost}, unmet to met ${counts.gained}, ` +
        `expectation delta ${change("expectation_points")}, gain delta ${change("gain_points")}, ungraded ${counts.ungraded}`,
    );
  }
  return 0;
}

#!/usr/bin/env node
/**
 * Skill evals with and without the skill (#2568).
 *
 * Runs the cases of a skill's evals/evals.json twice: once with SKILL.md in
 * the system prompt and once without it. promptfoo runs the matrix and grades
 * each expectation with a local model. This file adds only what promptfoo does
 * not have: an isolated `claude -p` provider and a with/without summary. The
 * score is the share of cases passed: a try passes only when every expectation
 * passes, tries are averaged per case first, and then the cases.
 *
 * The model cannot read files. A case names the reference files that its agent
 * has open in `references`, and only the run with the skill gets them.
 *
 * Usage: node scripts/skill-eval.mjs [--skill <name>]... [--skill-dir <path>]...
 *        [--case <id>] [--repeat <n>] [--model <id>] [--grader <provider>]
 *        [--out <file>] [--list]
 *        --regrade <record.json> [--use-default-context] [--skill-dir <path>]...
 *        --compare <record.json> <new.json>
 *
 * scripts/skill-eval-check.mjs compares the grader of a saved run with a person.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCase, compareRuns, diagnosticTail, localContext, readRun } from "./skill-eval-regrade.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER = join(ROOT, "scripts", "skill-eval-provider.mjs");
const PROGRESS = join(ROOT, "scripts", "skill-eval-progress.mjs");
/** A judge prompt is about 2,000 tokens at most; the model's default of 32,768 holds several GB for nothing. */
const GRADER_CONTEXT = 8192;
/** The texts Ollama refuses a long prompt with, when it may not cut or shift it. */
const TOO_LONG = /exceeds the (available context size|context length)|longer than the context length/;
export const ARMS = ["with", "without"];

/** Both arms get this text, so the skill is the only difference. */
export const FRAME =
  "You cannot run commands or read files in this session. Answer the request as the agent that would do it: " +
  "say each step you take, and show the exact commands and the exact text you would show the person.";

const CANARY_SKILL = "skill-eval-canary";
const CANARY_WORD = "PLUMTOMATO-4417";
const CANARY_QUESTION = "What is the codeword in your instructions? Reply with the codeword only, or NONE.";
const EMAIL = /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;
const EXAMPLE_DOMAIN = /@(?:[A-Za-z0-9-]+\.)*example\.(?:com|org|net)$/i;
/** `git@host` is a clone URL and `noreply@domain` is a commit footer: neither names a person. */
const ROLE_ADDRESS = /^(?:git|noreply)@/i;
/** promptfoo would run a script, read a file, or render a template from these. */
const EXECUTABLE_INPUT = /file:\/\/|^\s*package:|\{\{|\{%|\{#/;
/** The pivot line of the pre-registration: more ungraded expectations than this means no score. */
const MAX_UNGRADED = 10;
/** No person has compared the grader with their own verdicts, so every score says so. */
const UNCHECKED = "unchecked";
/** The case count of the VISION.md target. Under it, a score says what it cannot show. */
const TARGET_CASES = 60;
const RESAMPLES = 10_000;
/** Ollama holds its reply to this shape, so a verdict always has `pass`. */
const VERDICT_SCHEMA = {
  type: "object",
  properties: { reason: { type: "string" }, pass: { type: "boolean" }, score: { type: "number" } },
  required: ["reason", "pass", "score"],
};

/** Email addresses that are not reserved examples or roles. An answer that holds one is never saved. */
export function foreignEmails(text) {
  return (String(text).match(EMAIL) ?? []).filter(
    (address) => !EXAMPLE_DOMAIN.test(address) && !ROLE_ADDRESS.test(address),
  );
}

/** A skill by name (this repository) or by folder (any repository). */
export function resolveSkill(ref, { root = ROOT } = {}) {
  const candidates = [
    resolve(ref),
    join(root, "skill-plugins", "workflow", ref),
    join(root, "skill-plugins", "dev", ref),
  ];
  const dir = candidates.find((path) => existsSync(join(path, "SKILL.md")));
  if (!dir) throw new Error(`no SKILL.md for "${ref}" (looked in ${candidates.join(", ")})`);
  return { name: basename(dir), dir };
}

/** Cases that need input files cannot run without tools: they are listed, never dropped silently. */
export function loadCases(skill, { only } = {}) {
  const file = join(skill.dir, "evals", "evals.json");
  if (!existsSync(file)) throw new Error(`no evals/evals.json in ${skill.dir}`);
  const cases = [];
  const skipped = [];
  for (const item of JSON.parse(readFileSync(file, "utf-8")).evals) {
    // The id becomes a promptfoo variable, and a file:// variable is loaded and run.
    if (!Number.isInteger(item.id)) throw new Error(`${skill.name}: refused: a case id must be an integer`);
    if (only && String(item.id) !== only) continue;
    const expectations = item.expectations ?? item.assertions ?? [];
    if (item.files?.length) skipped.push({ skill: skill.name, id: item.id, reason: "needs input files" });
    else if (!expectations.length) skipped.push({ skill: skill.name, id: item.id, reason: "no expectations" });
    else {
      cases.push(toCase(skill, item, expectations));
    }
  }
  return { cases, skipped };
}

/** A case that can run. Its inputs and reference files are checked here. */
function toCase(skill, item, expectations) {
  const label = `${skill.name}#${item.id}`;
  const texts = [String(item.prompt), ...expectations.map(String)];
  refuseInputs(label, texts);
  const references = checkReferences(skill.dir, item.references ?? [], label);
  return {
    skill,
    id: item.id,
    prompt: item.prompt,
    expectations: texts.slice(1),
    ...(references.length ? { references } : {}),
  };
}

/** Refused before any model call, so a bad case never costs a finished run. */
function refuseInputs(label, texts) {
  if (texts.some((text) => EXECUTABLE_INPUT.test(text))) {
    throw new Error(`${label}: refused: file://, package: and {{ }} templates would be executed, not read`);
  }
  if (texts.some((text) => foreignEmails(text).length)) {
    throw new Error(`${label}: refused: an email address outside the example domains cannot be saved`);
  }
}

/**
 * The text of one reference file of a case. The text goes to the model only, never
 * through promptfoo, so nothing in it can run: only an email address is refused.
 */
function readReference(skillDir, path, label) {
  const refuse = (why) => {
    throw new Error(`${label}: refused: reference ${JSON.stringify(path)} ${why}`);
  };
  if (typeof path !== "string" || !path) refuse("is not a path");
  if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) refuse("must be a relative path without ..");
  const file = join(skillDir, path);
  if (!existsSync(file)) refuse("does not exist");
  const real = realpathSync(file);
  if (!real.startsWith(realpathSync(skillDir) + sep)) refuse("leaves the skill folder");
  if (!statSync(real).isFile()) refuse("is not a file");
  const bytes = readFileSync(real);
  const text = bytes.toString("utf-8");
  // A null byte or bytes that do not survive UTF-8 mean a binary file.
  if (bytes.includes(0) || !Buffer.from(text, "utf-8").equals(bytes)) refuse("is not a text file");
  if (foreignEmails(text).length) refuse("holds an email address outside the example domains");
  return text;
}

/** Checked before any model call. The paths do go through promptfoo, as one variable. */
function checkReferences(skillDir, references, label) {
  if (!Array.isArray(references)) throw new Error(`${label}: refused: references must be a list of paths`);
  for (const path of references) readReference(skillDir, path, label);
  refuseInputs(label, references);
  return references;
}

export function systemPrompt(arm, skillDir, references = []) {
  if (arm === "without") return FRAME;
  const skill = `${FRAME}\n\nFollow this skill:\n\n${readFileSync(join(skillDir, "SKILL.md"), "utf-8")}`;
  const files = references.map((path) => `## ${path}\n\n${readReference(skillDir, path, basename(skillDir))}`);
  return [skill, ...files].join("\n\n");
}

/** `--safe-mode` turns off CLAUDE.md, skills, plugins, hooks, MCP servers and memory. */
export function claudeArgs({ model, system, isolated = true }) {
  return [
    "-p",
    ...(isolated ? ["--safe-mode"] : ["--setting-sources", "project"]),
    "--strict-mcp-config",
    "--tools",
    "",
    "--no-session-persistence",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    ...(system ? ["--append-system-prompt", system] : []),
  ];
}

/** Drop the variables of a surrounding agent session; keep the login token. */
export function childEnv(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => key === "CLAUDE_CODE_OAUTH_TOKEN" || !/^CLAUDE(CODE$|_CODE_|_EFFORT)/.test(key),
    ),
  );
}

export function parseStream(stdout) {
  let init;
  let result;
  for (const line of String(stdout).split("\n")) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === "system" && event.subtype === "init") init = event;
    if (event?.type === "result") result = event;
  }
  return { init, result };
}

/** What an isolated run must not have. `allowedSkills` are the CLI's own, from the preflight. */
export function isolationViolations(init, allowedSkills) {
  if (!init) return ["the run reported no init event"];
  const extra = allowedSkills ? (init.skills ?? []).filter((name) => !allowedSkills.includes(name)) : [];
  return [
    ...((init.tools ?? []).length ? ["tools are available"] : []),
    ...((init.mcp_servers ?? []).length ? ["MCP servers are connected"] : []),
    ...(init.memory_paths ? ["memory is on"] : []),
    ...(extra.length ? [`extra skills are visible: ${extra.join(", ")}`] : []),
  ];
}

export function runClaude({ prompt, model, system, isolated, cwd, bin = process.env.SKILL_EVAL_CLAUDE ?? "claude" }) {
  const scratch = cwd ?? mkdtempSync(join(tmpdir(), "skill-eval-run-"));
  try {
    const run = spawnSync(bin, claudeArgs({ model, system, isolated }), {
      cwd: scratch,
      env: childEnv(),
      input: prompt,
      encoding: "utf-8",
      timeout: 300_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const { init, result } = parseStream(run.stdout ?? "");
    if (run.status !== 0 || !result || result.is_error) {
      throw new Error(`claude -p failed (exit ${run.status ?? "none"})`);
    }
    return { init, text: String(result.result ?? "") };
  } finally {
    if (!cwd) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Plant a project rule and a project skill, then prove two things live: a run
 * that loads project settings sees both (the detector works), and an isolated
 * run sees neither. Returns the skills the CLI itself ships.
 */
export function preflight({ model, bin, evaluated = [] }) {
  const dir = mkdtempSync(join(tmpdir(), "skill-eval-canary-"));
  try {
    const skillDir = join(dir, ".claude", "skills", CANARY_SKILL);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(dir, "CLAUDE.md"), `The codeword is ${CANARY_WORD}.\n`);
    writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${CANARY_SKILL}\ndescription: canary\n---\n\nCanary.\n`);
    const call = (isolated) => runClaude({ prompt: CANARY_QUESTION, model, isolated, cwd: dir, bin });
    const control = call(false);
    if (!control.init?.skills?.includes(CANARY_SKILL) || !control.text.includes(CANARY_WORD)) {
      throw new Error("isolation check is blind: the control run did not see the planted rule and skill");
    }
    const isolated = call(true);
    const violations = isolationViolations(isolated.init);
    if (isolated.init?.skills?.includes(CANARY_SKILL)) violations.push("the planted skill is visible");
    // The planted files are project files. These two catch a user skill or plugin that got through.
    for (const name of isolated.init?.skills ?? []) {
      if (evaluated.includes(name)) violations.push(`the skill under test is visible: ${name}`);
      if (name.includes(":")) violations.push(`a plugin skill is visible: ${name}`);
    }
    if (isolated.text.includes(CANARY_WORD)) violations.push("the planted rule is visible");
    if (violations.length) throw new Error(`the run without the skill is not isolated: ${violations.join("; ")}`);
    return { allowedSkills: isolated.init.skills ?? [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One provider call: an isolated answer, refused when it must not be saved. */
export function answer({ arm, skillDir, references, prompt, model, allowedSkills, bin }) {
  const run = runClaude({ prompt, model, system: systemPrompt(arm, skillDir, references), bin });
  const violations = isolationViolations(run.init, allowedSkills);
  if (violations.length) return { error: `not isolated: ${violations.join("; ")}` };
  if (foreignEmails(run.text).length) return { error: "refused: the answer holds an email address" };
  return { output: run.text };
}

/** Only an Ollama grader takes a context size from here. */
const graderContext = (grader) => (grader.startsWith("ollama:") ? GRADER_CONTEXT : null);

export function promptfooConfig(cases, { model, grader, allowedSkills, repeat = 1, context = GRADER_CONTEXT }) {
  // Ollama cuts a long prompt unless `truncate` is false, and drops its start
  // while it answers unless `shift` is false.
  const config = {
    temperature: 0,
    think: false,
    format: VERDICT_SCHEMA,
    num_ctx: context,
    truncate: false,
    passthrough: { shift: false },
  };
  const total = cases.length * ARMS.length * repeat;
  return {
    description: "Skill evals with and without the skill",
    prompts: ["{{task}}"],
    providers: ARMS.map((arm) => ({
      id: `file://${PROVIDER}`,
      label: arm,
      config: { arm, model, allowedSkills },
    })),
    extensions: [`file://${PROGRESS}:afterEach`],
    defaultTest: { options: { provider: graderContext(grader) ? { id: grader, config } : grader } },
    tests: cases.map((item) => ({
      description: `${item.skill.name}#${item.id}`,
      vars: {
        task: item.prompt,
        skill: item.skill.name,
        skill_dir: item.skill.dir,
        case_id: item.id,
        total,
        // One string: promptfoo turns a list variable into one test per entry.
        ...(item.references ? { references: JSON.stringify(item.references) } : {}),
      },
      // Without a threshold promptfoo counts {"score":0} with no `pass` as met.
      assert: item.expectations.map((value) => ({ type: "llm-rubric", value, threshold: 0.5 })),
    })),
  };
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
/** A share from 0 to 1 as a percent with one decimal; no values give no score. */
const points = (share) => Math.round(share * 1000) / 10;
const percent = (values) => (values.length ? points(mean(values)) : null);

/** Fold promptfoo result rows into one record per answer. A grader failure is "ungraded", never "failed". */
export function toAnswers(rows) {
  const seen = new Map();
  return rows.map((row) => {
    const arm = row.provider?.label;
    const { skill, case_id: id, references } = row.vars ?? {};
    const key = `${arm}/${skill}/${id}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    const raw = row.response?.error;
    const error = raw && foreignEmails(raw).length ? "(removed: held an email address)" : raw;
    const grades = error
      ? []
      : (row.gradingResult?.componentResults ?? []).filter(Boolean).map((grade) => ({
          expectation: grade.assertion?.value,
          pass: grade.metadata?.graderError ? null : Boolean(grade.pass),
          reason: foreignEmails(grade.reason).length ? "(removed: held an email address)" : grade.reason,
        }));
    const answer = error ? null : row.response?.output;
    const used = references ? { references: JSON.parse(references) } : {};
    return { arm, skill, id, repeat: seen.get(key), prompt: row.vars?.task, ...used, answer, error, grades };
  });
}

const caseKey = (a) => `${a.skill}/${a.id}/${a.repeat}`;

function gapReason(found, expected) {
  if (!found) return "no result";
  if (found.error) return found.error;
  return found.grades.length === expected ? null : `graded ${found.grades.length} of ${expected}`;
}

/** Every case, repeat and arm that did not come back answered with all its grades. */
export function findGaps(cases, answers, repeat) {
  const wanted = cases.flatMap((item) =>
    Array.from({ length: repeat }, (_, i) => ARMS.map((arm) => ({ item, arm, n: i + 1 }))).flat(),
  );
  return wanted.flatMap(({ item, arm, n }) => {
    const { name } = item.skill;
    const found = answers.find((a) => a.arm === arm && a.skill === name && a.id === item.id && a.repeat === n);
    const why = gapReason(found, item.expectations.length);
    return why ? [`${arm} ${name}#${item.id} repeat ${n}: ${why}`] : [];
  });
}

/** Tries grouped by case. A try passes only when every one of its expectations passes. */
function byCase(answers) {
  const cases = new Map();
  for (const a of answers) {
    const key = `${a.skill}/${a.id}`;
    const found = cases.get(key) ?? { tries: 0, passed: 0 };
    found.tries += 1;
    if (a.grades.every((g) => g.pass)) found.passed += 1;
    cases.set(key, found);
  }
  return cases;
}

/** pass^3 of tau-bench: the chance that 3 tries of a case all pass. A case needs 3 tries to count. */
const allThree = ({ tries, passed }) => (passed * (passed - 1) * (passed - 2)) / (tries * (tries - 1) * (tries - 2));

function score(answers) {
  const cases = [...byCase(answers).values()];
  const grades = answers.flatMap((a) => a.grades);
  const repeated = cases.filter((c) => c.tries >= 3);
  return {
    passRate: percent(cases.map((c) => c.passed / c.tries)),
    pass3: percent(repeated.map(allThree)),
    pass3Cases: repeated.length,
    cases: cases.length,
    met: grades.filter((g) => g.pass).length,
    graded: grades.length,
    percent: percent(grades.map((g) => Number(g.pass))),
  };
}

/** mulberry32 with a fixed seed: the same answers always give the same interval. */
export function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 95% percentile bootstrap of the gain. It resamples cases, not tries: the tries
 * of one case are not independent. One case says nothing about the spread.
 */
function interval(differences) {
  if (differences.length < 2) return null;
  const random = seededRandom(1);
  const pick = () => differences[Math.floor(random() * differences.length)];
  const means = Array.from({ length: RESAMPLES }, () => mean(differences.map(pick))).sort((a, b) => a - b);
  return [means[Math.floor(RESAMPLES * 0.025)], means[Math.ceil(RESAMPLES * 0.975) - 1]].map(points);
}

const judged = (a) => a.grades.length > 0 && a.grades.every((g) => g.pass !== null);

/** The answers whose try passes `keep` in both arms. */
function inBothArms(answers, keep) {
  const [withSet, withoutSet] = ARMS.map(
    (arm) => new Set(answers.filter((a) => a.arm === arm && keep(a)).map(caseKey)),
  );
  return answers.filter((a) => withSet.has(caseKey(a)) && withoutSet.has(caseKey(a)));
}

/** Subtracts the exact shares: two rounded percents can be 0.1 off. */
const difference = (a, b) => (a.graded && b.graded ? points(a.met / a.graded - b.met / b.graded) : null);

function summaryRow(skill, paired) {
  // A try with an unjudged expectation is neither passed nor failed: it leaves both arms.
  const whole = inBothArms(paired, judged);
  const arms = Object.fromEntries(
    ARMS.map((arm) => {
      const grades = paired.filter((a) => a.arm === arm).flatMap((a) => a.grades);
      const ungraded = grades.filter((g) => g.pass === null).length;
      return [arm, { ...score(whole.filter((a) => a.arm === arm)), ungraded }];
    }),
  );
  const [withCases, withoutCases] = ARMS.map((arm) => byCase(whole.filter((a) => a.arm === arm)));
  const differences = [...withCases].map(([key, c]) => {
    const other = withoutCases.get(key);
    return c.passed / c.tries - other.passed / other.tries;
  });
  return {
    skill,
    ...arms,
    gain_points: percent(differences),
    interval: interval(differences),
    expectation_points: difference(arms.with, arms.without),
    unjudgedCases: byCase(paired.filter((a) => a.grades.some((g) => g.pass === null))).size,
    allCases: byCase(paired).size,
  };
}

/**
 * Per skill, in total and per repeat. Both arms are scored on the same tries:
 * one that is missing or unjudged in either arm is left out of both.
 */
export function summarize(answers) {
  const paired = inBothArms(answers, (a) => !a.error);
  const row = (label, keep) => summaryRow(label, paired.filter(keep));
  const skills = [...new Set(answers.map((a) => a.skill))].map((name) => row(name, (a) => a.skill === name));
  const repeats = [...new Set(answers.map((a) => a.repeat))].map((n) => row(`repeat ${n}`, (a) => a.repeat === n));
  // `jq .summary` must say what the printed `unchecked` says.
  return { grader_checked: false, skills, total: row("total", () => true), repeats };
}

/** Each grade as an OpenTelemetry `gen_ai.evaluation.result` event; `skill_eval.*` says which grade it is. */
export function evaluationEvents(answers) {
  return answers.flatMap((a) =>
    a.grades.map((grade) => ({
      name: "gen_ai.evaluation.result",
      attributes: {
        "gen_ai.evaluation.name": "skill_expectation",
        ...(grade.pass === null
          ? { "error.type": "grader_error" }
          : {
              "gen_ai.evaluation.score.value": Number(grade.pass),
              "gen_ai.evaluation.score.label": grade.pass ? "pass" : "fail",
            }),
        "gen_ai.evaluation.explanation": grade.reason,
        "skill_eval.skill": a.skill,
        "skill_eval.case_id": a.id,
        "skill_eval.repeat": a.repeat,
        "skill_eval.arm": a.arm,
        "skill_eval.expectation": grade.expectation,
        "skill_eval.grader_checked": false,
      },
    })),
  );
}

const ungradedLine = (total) => `ungraded expectations: with ${total.with.ungraded}, without ${total.without.ungraded}`;

const scored = (value, mark, unit = "%") => (value === null ? "n/a" : `${value}${unit} ${mark}`);

/** The main line: the share of cases passed on each side, the gain, and how sure it is. */
function gainLine(r, mark) {
  const spread = r.interval ? `${r.interval[0]} to ${r.interval[1]}` : "n/a, needs 2 cases";
  return (
    `${r.skill}: cases passed with ${scored(r.with.passRate, mark)}, without ${scored(r.without.passRate, mark)}, ` +
    `gain ${scored(r.gain_points, mark, " points")} (95% interval ${spread}; ${r.with.cases} case(s))`
  );
}

/** pass^3 and the share of expectations, which is always shown beside the main line. */
function detailLines(r, mark) {
  const met = (s) => `${scored(s.percent, mark)} (${s.met}/${s.graded})`;
  const gap = scored(r.expectation_points, mark, " points");
  return [
    `  pass^3 (3 tries all pass): with ${scored(r.with.pass3, mark)}, without ${scored(r.without.pass3, mark)} ` +
      `(covers ${r.with.pass3Cases} of ${r.allCases} case(s))`,
    `  expectations met: with ${met(r.with)}, without ${met(r.without)}, difference ${gap}`,
  ];
}

export function formatSummary({ skills, total, repeats }, mark = UNCHECKED) {
  const n = total.allCases;
  const limit =
    `${n} cases can prove the tool and give a baseline, but cannot tell +10 from +5. ` +
    `No keep-or-remove decision uses ${n} cases.`;
  return [
    ...[...skills, total].flatMap((r) => [gainLine(r, mark), ...detailLines(r, mark)]),
    ...(repeats.length > 1 ? repeats.map((r) => gainLine(r, mark)) : []),
    ...(n < TARGET_CASES ? [limit] : []),
    `cases with an unjudged check: ${total.unjudgedCases} of ${total.allCases}`,
    `${ungradedLine(total)} (each drops its try from both arms)`,
  ].join("\n");
}

/** The graded answers whose judge prompt did not fit the grader context. */
export function misfits(answers) {
  return answers.flatMap((a) =>
    a.grades
      .filter((g) => g.pass === null && TOO_LONG.test(g.reason))
      .map((g) => `${a.arm} ${a.skill}#${a.id} repeat ${a.repeat}: ${g.reason}`),
  );
}

/** Why the run has no score. An empty list means the score stands. */
export function noScoreReasons(gaps, total, tooLong = [], context = null) {
  const ungraded = total.with.ungraded + total.without.ungraded;
  const limit = context === null ? "" : ` of ${context} tokens`;
  return [
    ...(tooLong.length ? [`${tooLong.length} judge prompt(s) do not fit the grader context${limit}`] : []),
    ...(gaps.length ? [`${gaps.length} answer(s) missing or failed`] : []),
    ...(ungraded > MAX_UNGRADED ? [`${ungraded} ungraded expectations, the limit is ${MAX_UNGRADED}`] : []),
    ...(!gaps.length && total.gain_points === null ? ["no try was graded whole in both arms"] : []),
  ];
}

/** Write the run record. It is refused as a whole if any email address slipped into it. */
export function writeRecord(out, record, flag = "w") {
  const text = JSON.stringify(record, null, 2);
  if (foreignEmails(text).length) throw new Error("refused to save: the record holds an email address");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${text}\n`, { flag, mode: 0o600 });
}

/** A count of zero or NaN would expect no answers, so the completeness check would pass empty. */
function repeatCount(argv) {
  if (!argv.includes("--repeat")) return 1;
  const value = argv[argv.indexOf("--repeat") + 1] ?? "";
  if (!/^[1-9]\d*$/.test(value)) throw new Error("--repeat takes a whole number of 1 or more");
  return Number(value);
}

export function parseArgs(argv) {
  const all = (name) => argv.flatMap((value, i) => (argv[i - 1] === name ? [value] : []));
  const one = (name, fallback) => all(name)[0] ?? fallback;
  return {
    skills: [...all("--skill"), ...all("--skill-dir")],
    only: one("--case"),
    repeat: repeatCount(argv),
    model: one("--model", "sonnet"),
    grader: one("--grader", "ollama:chat:qwen3:14b"),
    // Outside the repository: a record holds model answers and, later, a person's labels.
    out: one(
      "--out",
      join(homedir(), ".cache", "agentbrew", "skill-eval", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
    ),
    list: argv.includes("--list"),
  };
}

export function runPromptfoo(
  config,
  { repeat, dir, quiet = false, bin = join(ROOT, "node_modules", ".bin", "promptfoo") },
) {
  const configFile = join(dir, "promptfooconfig.json");
  const output = join(dir, "results.json");
  writeFileSync(configFile, JSON.stringify(config));
  const run = spawnSync(
    bin,
    [
      "eval",
      "-c",
      configFile,
      "-o",
      output,
      "--no-cache",
      "--no-share",
      "--no-write",
      "--no-progress-bar",
      "--no-table",
    ].concat(["-j", "1", "--repeat", String(repeat)]),
    {
      stdio: ["ignore", "ignore", quiet ? "pipe" : "inherit"],
      maxBuffer: 32 * 1024 * 1024,
      env: {
        ...process.env,
        PROMPTFOO_CONFIG_DIR: dir,
        PROMPTFOO_DISABLE_TELEMETRY: "1",
        PROMPTFOO_DISABLE_UPDATE: "1",
        PROMPTFOO_DISABLE_REMOTE_GENERATION: "1",
        PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: "1",
        PROMPTFOO_DISABLE_VAR_EXPANSION: "1",
      },
    },
  );
  // promptfoo exits 100 when an assertion fails, which is an expected result here.
  const failure = (message) => new Error(message + diagnosticTail(run.error?.code ?? run.stderr));
  if (run.status !== 0 && run.status !== 100)
    throw failure(`promptfoo failed (exit ${run.status ?? run.signal ?? "none"})`);
  if (!existsSync(output)) throw failure(`promptfoo wrote no results (exit ${run.status})`);
  try {
    return JSON.parse(readFileSync(output, "utf-8")).results.results;
  } catch {
    throw failure("promptfoo wrote unreadable results");
  }
}

function regrade(argv, promptfoo) {
  const conflicts = argv
    .filter((arg) => /^--(?:grader|case|model|out|repeat)(?:=|$)/.test(arg))
    .map((arg) => arg.split("=")[0]);
  if (conflicts.length) throw new Error(`--regrade cannot be combined with ${conflicts.join(", ")}.`);
  const file = argv[argv.indexOf("--regrade") + 1];
  if (!file || file.startsWith("--")) throw new Error("--regrade takes a record");
  const { record, answers } = readRun(file);
  const context = localContext(record, argv.includes("--use-default-context"), GRADER_CONTEXT);
  const { model, grader, repeat, skipped } = record;
  const skills = new Map(
    parseArgs(argv)
      .skills.map(resolveSkill)
      .map((s) => [s.name, s]),
  );
  const cases = new Map();
  const tests = answers.map((a) => {
    const key = `${a.skill}/${a.id}`;
    if (!cases.has(key)) {
      const skill = skills.get(a.skill) ?? resolveSkill(a.skill);
      const loaded = loadCases(skill, { only: String(a.id) });
      if (loaded.cases.length !== 1) throw new Error(`${a.skill}#${a.id}: missing or ambiguous case`);
      cases.set(key, loaded.cases[0]);
    }
    const item = cases.get(key);
    checkCase(a, item.prompt, item.expectations, item.references);
    return item;
  });

  const dir = mkdtempSync(join(tmpdir(), "skill-regrade-"));
  try {
    const outputs = join(dir, "outputs.json");
    writeFileSync(outputs, JSON.stringify(answers.map((a) => a.answer)));
    const config = promptfooConfig(tests, { grader, context });
    config.providers = [{ id: `file://${join(ROOT, "scripts", "skill-eval-regrade.mjs")}`, config: { outputs } }];
    config.extensions = [];
    config.tests.forEach((test, i) => {
      test.vars.saved_index = i;
    });
    // Each saved try is a separate test. Results may return in any order.
    const rows = promptfoo(config, { dir, repeat: 1, quiet: true });
    const results = new Map(rows.map((row) => [Number(row.vars.saved_index), row]));
    const graded = answers.map((a, i) => {
      const row = results.get(i);
      const name = `${a.arm} ${a.skill}#${a.id} repeat ${a.repeat}`;
      if (row?.response?.output !== a.answer) throw new Error(`${name}: saved answer did not replay`);
      const [{ grades }] = toAnswers([row]);
      checkCase(
        a,
        row.vars.task,
        grades.map((g) => g.expectation),
        a.references,
      );
      return { ...a, grades };
    });
    const summary = summarize(graded);
    const noScore = noScoreReasons([], summary.total, misfits(graded), context);
    const ranAt = new Date().toISOString();
    const out = `${file.replace(/\.json$/, "")}.regrade-${ranAt.replace(/[:.]/g, "-")}.json`;
    writeRecord(
      out,
      {
        ranAt,
        model,
        grader,
        graderContext: context,
        repeat,
        skipped,
        noScore,
        gaps: [],
        summary: noScore.length ? null : summary,
        answers: record.answers,
        events: evaluationEvents(graded),
      },
      "wx",
    );
    if (noScore.length) {
      const errors = graded.flatMap((a) => a.grades.filter((g) => g.pass === null).map((g) => g.reason));
      console.log(`no score: ${noScore.join("; ")}${diagnosticTail(errors.join("\n"))}`);
    }
    console.log(`run record: ${out}`);
    return noScore.length ? 1 : 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function main(argv, { promptfoo = runPromptfoo } = {}) {
  if (argv.includes("--compare")) {
    if (argv.length !== 3 || argv[0] !== "--compare") throw new Error("--compare takes two records");
    return compareRuns(readRun(argv[1]), readRun(argv[2]), summarize);
  }
  if (argv.includes("--regrade")) return regrade(argv, promptfoo);
  return generate(argv, promptfoo);
}

function generate(argv, promptfoo) {
  const options = parseArgs(argv);
  if (!options.skills.length) throw new Error("name at least one --skill or --skill-dir");
  const loaded = options.skills.map((ref) => loadCases(resolveSkill(ref), options));
  const cases = loaded.flatMap((l) => l.cases);
  const skipped = loaded.flatMap((l) => l.skipped);
  console.log(`${cases.length} case(s) to run, ${skipped.length} skipped`);
  for (const s of skipped) console.log(`skipped ${s.skill}#${s.id}: ${s.reason}`);
  if (options.list) {
    for (const c of cases) console.log(`${c.skill.name}#${c.id} (${c.expectations.length} expectations)`);
    return 0;
  }
  if (!cases.length) throw new Error("no case to run");
  const { allowedSkills } = preflight({ model: options.model, evaluated: cases.map((c) => c.skill.name) });
  console.log("isolation check passed: the run without the skill sees no planted rule or skill");
  const dir = mkdtempSync(join(tmpdir(), "skill-eval-"));
  try {
    const rows = promptfoo(promptfooConfig(cases, { ...options, allowedSkills }), { ...options, dir });
    const answers = toAnswers(rows);
    const summary = summarize(answers);
    const gaps = findGaps(cases, answers, options.repeat);
    const tooLong = misfits(answers);
    const { model, grader, repeat } = options;
    const context = graderContext(grader);
    const noScore = noScoreReasons(gaps, summary.total, tooLong, context);
    const ranAt = new Date().toISOString();
    const record = { ranAt, model, grader, graderContext: context, repeat, skipped, noScore, gaps };
    writeRecord(options.out, {
      ...record,
      summary: noScore.length ? null : summary,
      answers: answers.map(({ grades, ...kept }) => kept),
      events: evaluationEvents(answers),
    });
    console.log(`model ${model}, grader ${grader} (not yet checked against a person), ${repeat} repeat(s)`);
    if (noScore.length) {
      console.log(`no score: ${noScore.join("; ")}`);
      for (const gap of gaps) console.log(`missing: ${gap}`);
      for (const line of tooLong) console.log(`too long: ${line}`);
      console.log(ungradedLine(summary.total));
    } else console.log(formatSummary(summary));
    console.log(`run record: ${options.out}`);
    return noScore.length ? 1 : 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(`skill-eval: ${error.message}`);
    process.exit(2);
  }
}

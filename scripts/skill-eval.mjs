#!/usr/bin/env node
/**
 * Skill evals with and without the skill (#2568).
 *
 * Runs the cases of a skill's evals/evals.json twice: once with SKILL.md in
 * the system prompt and once without it. promptfoo runs the matrix and grades
 * each expectation with a local model. This file adds only what promptfoo does
 * not have: an isolated `claude -p` provider and a with/without summary.
 *
 * Usage: node scripts/skill-eval.mjs [--skill <name>]... [--skill-dir <path>]...
 *        [--case <id>] [--repeat <n>] [--model <id>] [--grader <provider>]
 *        [--out <file>] [--list]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER = join(ROOT, "scripts", "skill-eval-provider.mjs");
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
      const texts = [String(item.prompt), ...expectations.map(String)];
      refuseInputs(`${skill.name}#${item.id}`, texts);
      cases.push({ skill, id: item.id, prompt: item.prompt, expectations: texts.slice(1) });
    }
  }
  return { cases, skipped };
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

export function systemPrompt(arm, skillDir) {
  if (arm === "without") return FRAME;
  return `${FRAME}\n\nFollow this skill:\n\n${readFileSync(join(skillDir, "SKILL.md"), "utf-8")}`;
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
export function answer({ arm, skillDir, prompt, model, allowedSkills, bin }) {
  const run = runClaude({ prompt, model, system: systemPrompt(arm, skillDir), bin });
  const violations = isolationViolations(run.init, allowedSkills);
  if (violations.length) return { error: `not isolated: ${violations.join("; ")}` };
  if (foreignEmails(run.text).length) return { error: "refused: the answer holds an email address" };
  return { output: run.text };
}

export function promptfooConfig(cases, { model, grader, allowedSkills }) {
  const local = grader.startsWith("ollama:");
  return {
    description: "Skill evals with and without the skill",
    prompts: ["{{task}}"],
    providers: ARMS.map((arm) => ({
      id: `file://${PROVIDER}`,
      label: arm,
      config: { arm, model, allowedSkills },
    })),
    defaultTest: {
      options: {
        provider: local ? { id: grader, config: { temperature: 0, think: false, format: VERDICT_SCHEMA } } : grader,
      },
    },
    tests: cases.map((item) => ({
      description: `${item.skill.name}#${item.id}`,
      vars: { task: item.prompt, skill: item.skill.name, skill_dir: item.skill.dir, case_id: item.id },
      // Without a threshold promptfoo counts {"score":0} with no `pass` as met.
      assert: item.expectations.map((value) => ({ type: "llm-rubric", value, threshold: 0.5 })),
    })),
  };
}

const percent = (met, graded) => (graded ? Math.round((1000 * met) / graded) / 10 : null);

/** Fold promptfoo result rows into one record per answer. A grader failure is "ungraded", never "failed". */
export function toAnswers(rows) {
  const seen = new Map();
  return rows.map((row) => {
    const arm = row.provider?.label;
    const { skill, case_id: id } = row.vars ?? {};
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
    return { arm, skill, id, repeat: seen.get(key), answer: error ? null : row.response?.output, error, grades };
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

function score(answers, dropped) {
  const kept = answers.map((a) => a.grades.filter((_, i) => !dropped.has(`${caseKey(a)}/${i}`)));
  const grades = kept.flat();
  const met = grades.filter((g) => g.pass).length;
  // A case with a dropped expectation was not fully checked: it is neither passed nor failed.
  const whole = answers.filter((a, i) => a.grades.length && kept[i].length === a.grades.length);
  return {
    met,
    graded: grades.length,
    percent: percent(met, grades.length),
    casesPassed: whole.filter((a) => a.grades.every((g) => g.pass)).length,
    cases: whole.length,
    ungraded: answers.flatMap((a) => a.grades).filter((g) => g.pass === null).length,
  };
}

/**
 * Per skill and in total. Both arms are scored on the same expectations: one
 * that the grader could not judge in either arm is dropped from both.
 */
export function summarize(answers) {
  const answered = (arm) => new Set(answers.filter((a) => a.arm === arm && !a.error).map(caseKey));
  const [withSet, withoutSet] = ARMS.map(answered);
  const paired = answers.filter((a) => withSet.has(caseKey(a)) && withoutSet.has(caseKey(a)));
  const dropped = new Set(
    paired.flatMap((a) => a.grades.flatMap((g, i) => (g.pass === null ? [`${caseKey(a)}/${i}`] : []))),
  );
  const row = (label, keep) => {
    const arms = Object.fromEntries(
      ARMS.map((arm) => [
        arm,
        score(
          paired.filter((a) => a.arm === arm && keep(a)),
          dropped,
        ),
      ]),
    );
    const delta =
      arms.with.percent === null || arms.without.percent === null
        ? null
        : Math.round((arms.with.percent - arms.without.percent) * 10) / 10;
    return { skill: label, ...arms, delta };
  };
  const skills = [...new Set(answers.map((a) => a.skill))].map((name) => row(name, (a) => a.skill === name));
  const repeats = [...new Set(answers.map((a) => a.repeat))].map((n) => row(`repeat ${n}`, (a) => a.repeat === n));
  return { skills, total: row("total", () => true), repeats };
}

const ungradedLine = (total) => `ungraded expectations: with ${total.with.ungraded}, without ${total.without.ungraded}`;

export function formatSummary({ skills, total, repeats }) {
  const line = (r) => {
    const cell = (s) => `${s.percent ?? "n/a"}% (${s.met}/${s.graded}, ${s.casesPassed}/${s.cases} cases)`;
    return `${r.skill}: with ${cell(r.with)}, without ${cell(r.without)}, difference ${r.delta ?? "n/a"} points`;
  };
  const rows = [...skills, total, ...(repeats.length > 1 ? repeats : [])].map(line);
  return [...rows, `${ungradedLine(total)} (each is dropped from both arms)`].join("\n");
}

/** Why the run has no score. An empty list means the score stands. */
export function noScoreReasons(gaps, total) {
  const ungraded = total.with.ungraded + total.without.ungraded;
  return [
    ...(gaps.length ? [`${gaps.length} answer(s) missing or failed`] : []),
    ...(ungraded > MAX_UNGRADED ? [`${ungraded} ungraded expectations, the limit is ${MAX_UNGRADED}`] : []),
    ...(!gaps.length && total.delta === null ? ["no expectation was graded in both arms"] : []),
  ];
}

/** Write the run record. It is refused as a whole if any email address slipped into it. */
export function writeRecord(out, record) {
  const text = JSON.stringify(record, null, 2);
  if (foreignEmails(text).length) throw new Error("refused to save: the record holds an email address");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${text}\n`);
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
    out: one(
      "--out",
      join(ROOT, "node_modules", ".cache", "skill-eval", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
    ),
    list: argv.includes("--list"),
  };
}

export function runPromptfoo(config, { repeat, dir, bin = join(ROOT, "node_modules", ".bin", "promptfoo") }) {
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
      stdio: ["ignore", "ignore", "inherit"],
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
  if (run.status !== 0 && run.status !== 100) throw new Error(`promptfoo failed (exit ${run.status ?? "none"})`);
  if (!existsSync(output)) throw new Error(`promptfoo wrote no results (exit ${run.status})`);
  return JSON.parse(readFileSync(output, "utf-8")).results.results;
}

export function main(argv, { promptfoo = runPromptfoo } = {}) {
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
    const noScore = noScoreReasons(gaps, summary.total);
    const { model, grader, repeat } = options;
    const record = { ranAt: new Date().toISOString(), model, grader, repeat, skipped, noScore, gaps };
    writeRecord(options.out, { ...record, summary: noScore.length ? null : summary, answers });
    console.log(`model ${model}, grader ${grader} (not yet checked against a person), ${repeat} repeat(s)`);
    if (noScore.length) {
      console.log(`no score: ${noScore.join("; ")}`);
      for (const gap of gaps) console.log(`missing: ${gap}`);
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

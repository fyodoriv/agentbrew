// promptfoo extension for scripts/skill-eval.mjs: one stderr line per graded answer.
let done = 0;

export function afterEach({ result }) {
  done += 1;
  const { skill, case_id: id, total } = result.vars ?? {};
  const grades = (result.gradingResult?.componentResults ?? []).filter(Boolean);
  const met = grades.filter((grade) => grade.pass && !grade.metadata?.graderError).length;
  const outcome = result.response?.error ? "no answer" : `${met} of ${grades.length} checks met`;
  process.stderr.write(`${done}/${total} ${skill}#${id} ${result.provider?.label}: ${outcome}\n`);
}

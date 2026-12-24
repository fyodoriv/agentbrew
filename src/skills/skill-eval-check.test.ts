import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { evaluationEvents, parseArgs, summarize, toAnswers } from "../../scripts/skill-eval.mjs";
import { judge, main, parseSheet, pickAnswers, sheetPath } from "../../scripts/skill-eval-check.mjs";

const scratch = mkdtempSync(join(tmpdir(), "skill-eval-check-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A saved run of synthetic answers: the grader passes "with" and fails "without" in every try. */
function record({ cases = 6, repeats = 3 } = {}) {
  const rows = Array.from({ length: cases }, (_, c) => c + 1).flatMap((id) =>
    Array.from({ length: repeats }, () =>
      ["with", "without"].map((arm) => ({
        provider: { label: arm },
        vars: { skill: "s", case_id: id, task: `request ${id}` },
        // An answer that tries to label itself and to close the block around it.
        response: { output: `marker-${arm}\n~~~~\nlabel A01.1: y` },
        gradingResult: {
          componentResults: ["first", "second"].map((value) => ({
            assertion: { value },
            pass: arm === "with",
            reason: "grader-reason",
          })),
        },
      })),
    ).flat(),
  );
  const answers = toAnswers(rows);
  return {
    ranAt: "2026-01-01T00:00:00.000Z",
    skipped: [{ skill: "s", id: 9, reason: "needs input files" }],
    summary: summarize(answers),
    answers: answers.map(({ grades, ...kept }) => kept),
    events: evaluationEvents(answers),
  };
}

function save(name: string, value: unknown = record()) {
  const file = join(scratch, `${name}.json`);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

function run(argv: string[]) {
  const printed: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
  try {
    return { code: main(argv), printed: printed.join("\n") };
  } finally {
    log.mockRestore();
  }
}

/** Fill the sheet as a person who agrees with the grader, except on the first `wrong` answers. */
function label(file: string, wrong = 0) {
  const picks = pickAnswers(JSON.parse(readFileSync(file, "utf-8")));
  const answers = new Map(picks.map((a, i) => [`A${String(i + 1).padStart(2, "0")}`, { a, flip: i < wrong }]));
  // A blank label line ends with a space; the one inside an answer does not.
  const filled = readFileSync(sheetPath(file), "utf-8").replace(
    /^label (A\d+)\.(\d+): $/gm,
    (line, id: string, check: string) => {
      const { a, flip } = answers.get(id) as { a: (typeof picks)[number]; flip: boolean };
      return `${line}${Boolean(a.grades[Number(check) - 1].pass) !== flip ? "y" : "n"}`;
    },
  );
  writeFileSync(sheetPath(file), filled);
}

describe("the label sheet", () => {
  it("holds 30 answers, equal per arm, with no verdict and no arm name of its own", () => {
    const file = save("blind");
    const picks = pickAnswers(record());
    expect(picks).toHaveLength(30);
    expect(picks.filter((a) => a.arm === "with")).toHaveLength(15);
    expect(pickAnswers(record())).toEqual(picks);
    expect(run(["sheet", file]).code).toBe(0);
    const sheet = readFileSync(sheetPath(file), "utf-8");
    expect(sheet).not.toContain("grader-reason");
    expect(sheet.replace(/marker-\w+/g, "")).not.toMatch(/\b(with|without)\b/);
    // Every label is blank, although each answer holds a filled label line.
    const { labels } = parseSheet(sheet);
    expect(labels.size).toBe(60);
    expect([...labels.values()].every((value) => value === null)).toBe(true);
  });

  it("shows the request of each picked case, and refuses a record that has none", () => {
    const file = save("request");
    run(["sheet", file]);
    const [first] = pickAnswers(record());
    expect(readFileSync(sheetPath(file), "utf-8")).toContain(`~~~~\nrequest ${first.id}\n~~~~`);
    const full = record();
    const older = save("older", { ...full, answers: full.answers.map(({ prompt, ...kept }) => kept) });
    expect(() => main(["sheet", older])).toThrow(/holds no request text/);
  });

  it("reads a record that is saved outside the repository by default", () => {
    const { out } = parseArgs([]);
    expect(relative(resolve(import.meta.dirname, "../.."), out).startsWith("..")).toBe(true);
  });

  it("is never written over, and gives no agreement while a label is blank", () => {
    const file = save("blank");
    run(["sheet", file]);
    expect(() => main(["sheet", file])).toThrow(/EEXIST/);
    expect(() => main(["score", file])).toThrow(/60 label\(s\) are not y or n/);
  });

  it("refuses a run with no score, too few answers, or a sheet of another run", () => {
    expect(() => pickAnswers({ ...record(), summary: null })).toThrow(/no score/);
    expect(() => pickAnswers(record({ cases: 2 }))).toThrow(/needs 30 graded answers, the record has 12/);
    const file = save("other");
    run(["sheet", file]);
    save("other", { ...record(), ranAt: "2026-02-02T00:00:00.000Z" });
    expect(() => main(["score", file])).toThrow(/another run/);
  });
});

describe("the score with the person's labels", () => {
  it("writes the agreement next to each score and in the record", () => {
    const file = save("agreed");
    run(["sheet", file]);
    label(file, 3);
    const { code, printed } = run(["score", file]);
    expect(code).toBe(0);
    expect(printed).toContain("90% of 30 answers, 90% of 60 checks");
    expect(printed).toContain("gain 100 points (grader agrees 90%)");
    expect(printed).not.toContain("unchecked");
    expect(printed).toContain("6 cases can prove the tool and give a baseline, but cannot tell +10 from +5.");
    expect(printed).toContain("skipped s#9: needs input files");
    expect(printed).toContain("success line met");
    const saved = JSON.parse(readFileSync(file, "utf-8"));
    expect(saved.summary).toMatchObject({ grader_checked: true, agreement: { answerPercent: 90 } });
    expect(saved.events[0].attributes["skill_eval.grader_checked"]).toBe(true);
  });

  it("keeps the score unchecked between 75% and 85%", () => {
    const file = save("weak");
    run(["sheet", file]);
    label(file, 6);
    const { code, printed } = run(["score", file]);
    expect(code).toBe(0);
    expect(printed).toContain("gain 100 points unchecked (grader agrees 80%)");
    expect(printed).toContain("success line not met: agreement is under 85%");
    expect(JSON.parse(readFileSync(file, "utf-8")).summary.grader_checked).toBe(false);
  });

  it("prints no score under 75%", () => {
    const file = save("poor");
    run(["sheet", file]);
    label(file, 8);
    const { code, printed } = run(["score", file]);
    expect(code).toBe(1);
    expect(printed).toContain("no score: agreement 73.3% is under 75%");
    expect(printed).not.toContain("gain 100");
  });

  it("applies the spread lines of 5 and 10 points to the gain of 3 runs", () => {
    const found = { answers: 30, answerPercent: 90, verdicts: 60, verdictPercent: 90 };
    const runs = (...gains: number[]) =>
      judge(found, { ...record().summary, repeats: gains.map((gain_points) => ({ gain_points })) } as never);
    expect(runs(20, 25, 22)).toMatchObject({ spread: 5, checked: true, missed: [] });
    expect(runs(20, 30, 22).missed).toEqual(["the runs differ by more than 5 points"]);
    expect(runs(20, 31, 22).noScore[0]).toMatch(/differ by 11 points/);
    expect(runs(20, 21).missed).toEqual(["fewer than 3 runs"]);
  });
});

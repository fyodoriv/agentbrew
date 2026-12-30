import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  answer,
  childEnv,
  claudeArgs,
  evaluationEvents,
  FRAME,
  findGaps,
  foreignEmails,
  formatSummary,
  loadCases,
  main,
  misfits,
  noScoreReasons,
  preflight,
  resolveSkill,
  runPromptfoo,
  summarize,
  systemPrompt,
  toAnswers,
  writeRecord,
} from "../../scripts/skill-eval.mjs";

const scratch = mkdtempSync(join(tmpdir(), "skill-eval-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * A stand-in for `claude`. It reads the rule and skills of its working folder
 * the way the real CLI does, unless `--safe-mode` is set (`leaky` ignores it).
 * It adds the machine's own rule and skill in every non-isolated, non-project run.
 */
function fakeClaude(name: string, { leaky = false, blind = false, reply = "", skills = [] as string[] } = {}) {
  const bin = join(scratch, name);
  const log = join(scratch, `${name}.log`);
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const safe = argv.includes("--safe-mode") && !${leaky};
const stdin = fs.readFileSync(0, "utf-8");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, cwd: process.cwd(), files: fs.readdirSync(process.cwd()), stdin }) + "\\n");
const sees = !safe && !${blind};
const dir = ".claude/skills";
const planted = sees && fs.existsSync(dir) ? fs.readdirSync(dir) : [];
const rule = sees && fs.existsSync("CLAUDE.md") ? fs.readFileSync("CLAUDE.md", "utf-8") : "";
const reply = ${JSON.stringify(reply)} || rule || "NONE";
console.log(JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [], skills: ["verify", ...planted, ...${JSON.stringify(skills)}] }));
console.log(JSON.stringify({ type: "result", result: reply }));
`,
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    calls: () =>
      readFileSync(log, "utf-8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

function skillFolder(name: string, evals: unknown[]) {
  const dir = join(scratch, "other-repo", name);
  mkdirSync(join(dir, "evals"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: sample\n---\n\nAlways say BANANA.\n");
  writeFileSync(join(dir, "evals", "evals.json"), JSON.stringify({ evals }));
  return dir;
}

describe("the run without the skill", () => {
  const skillDir = skillFolder("sample", [{ id: 1, prompt: "do it", expectations: ["says BANANA"] }]);

  it("gets no skill text, no tools, no settings, and an empty folder", () => {
    const fake = fakeClaude("plain", { reply: "done" });
    expect(answer({ arm: "without", skillDir, prompt: "do it", model: "m", bin: fake.bin }).output).toBe("done");
    const [call] = fake.calls();
    expect(call.argv).toContain("--safe-mode");
    expect(call.argv[call.argv.indexOf("--tools") + 1]).toBe("");
    expect(call.argv[call.argv.indexOf("--append-system-prompt") + 1]).toBe(FRAME);
    expect(call.files).toEqual([]);
    expect(systemPrompt("with", skillDir)).toContain("Always say BANANA.");
    expect(claudeArgs({ model: "m" })).toContain("--strict-mcp-config");
  });

  it("passes the preflight only when the planted rule and skill stay unseen", () => {
    const good = fakeClaude("good");
    expect(preflight({ model: "m", bin: good.bin }).allowedSkills).toEqual(["verify"]);
    const [control, isolated] = good.calls();
    expect(control.argv).not.toContain("--safe-mode");
    expect(isolated.argv).toContain("--safe-mode");
    expect(() => preflight({ model: "m", bin: fakeClaude("leaky", { leaky: true }).bin })).toThrow(/not isolated/);
  });

  it("stops when the detector cannot see the planted rule at all", () => {
    expect(() => preflight({ model: "m", bin: fakeClaude("blind", { blind: true }).bin })).toThrow(/blind/);
  });

  it("is rejected when an answer run lists a skill the preflight did not", () => {
    const fake = fakeClaude("extra", { skills: ["my-personal-skill"] });
    const run = answer({ arm: "without", skillDir, prompt: "x", model: "m", allowedSkills: ["verify"], bin: fake.bin });
    expect(run.error).toMatch(/my-personal-skill/);
  });

  it("stops when the skill under test or a plugin skill is visible", () => {
    const fake = fakeClaude("installed", { skills: ["sample"] });
    expect(() => preflight({ model: "m", bin: fake.bin, evaluated: ["sample"] })).toThrow(/under test is visible/);
    const plugin = fakeClaude("plugin", { skills: ["mine:helper"] });
    expect(() => preflight({ model: "m", bin: plugin.bin })).toThrow(/plugin skill/);
  });

  it("drops the variables of a surrounding agent session", () => {
    const env = childEnv({ CLAUDECODE: "1", CLAUDE_CODE_SIMPLE: "1", CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "/bin" });
    expect(env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "/bin" });
  });
});

describe("email addresses", () => {
  // Built at run time so the repository holds no real-looking address.
  const address = ["someone", "mail.invalid-domain.test"].join("@");

  it("allows only the reserved example domains", () => {
    expect(foreignEmails("a@example.com b@sub.example.org c@example.net")).toEqual([]);
    expect(foreignEmails(`write ${address}`)).toEqual([address]);
  });

  it("lets clone URLs and noreply footers through", () => {
    const roles = [["git", "github.com"].join("@"), ["noreply", "anthropic.com"].join("@")];
    expect(foreignEmails(roles.join(" "))).toEqual([]);
  });

  it("refuses a case that holds one before any model call", () => {
    const dir = skillFolder("mail-case", [{ id: 1, prompt: "a", expectations: [`writes ${address}`] }]);
    expect(() => loadCases(resolveSkill(dir))).toThrow(/email/);
  });

  it("refuses an answer and a record that hold one", () => {
    const skillDir = skillFolder("mail", []);
    const fake = fakeClaude("mail", { reply: `Signed in as ${address}` });
    const run = answer({ arm: "without", skillDir, prompt: "who", model: "m", bin: fake.bin });
    expect(run.output).toBeUndefined();
    expect(run.error).toMatch(/email/);
    const out = join(scratch, "record.json");
    expect(() => writeRecord(out, { answers: [address] })).toThrow(/email/);
    expect(existsSync(out)).toBe(false);
  });
});

/** One promptfoo result row; a `null` pass is a grader failure. */
function resultRow(arm: string, id: number, passes: (boolean | null)[], failure?: string) {
  const componentResults = passes.map((pass) => ({ pass: Boolean(pass), metadata: { graderError: pass === null } }));
  return {
    provider: { label: arm },
    vars: { skill: "s", case_id: id },
    response: failure ? { error: failure } : { output: "text" },
    gradingResult: { componentResults },
  };
}

describe("cases and summary", () => {
  it("reads a skill folder outside this repository and lists what it skips", () => {
    const dir = skillFolder("outside", [
      { id: 1, prompt: "a", expectations: ["x"] },
      { id: 2, prompt: "b", expectations: ["y"], files: ["in.txt"] },
    ]);
    const { cases, skipped } = loadCases(resolveSkill(dir));
    expect(cases.map((c) => c.id)).toEqual([1]);
    expect(skipped).toEqual([{ skill: "outside", id: 2, reason: "needs input files" }]);
  });

  it("finds a built-in skill by name", () => {
    expect(loadCases(resolveSkill("report-upstream")).cases.length).toBeGreaterThan(0);
  });

  it.each(["file:///tmp/x.js", "{{env.HOME}}", "{% if a %}", "package:x:y"])("refuses the input %s", (text) => {
    const dir = skillFolder("unsafe", [{ id: 1, prompt: "a", expectations: [text] }]);
    expect(() => loadCases(resolveSkill(dir))).toThrow(/refused/);
  });

  /** A case lists its tries per arm; a try lists the verdicts of its expectations. */
  type Tries = (boolean | null)[][];
  function rowsOf(cases: { with: Tries; without: Tries }[]) {
    return cases.flatMap((item, i) =>
      (["with", "without"] as const).flatMap((arm) => item[arm].map((passes) => resultRow(arm, i + 1, passes))),
    );
  }
  const yes = [true, true];
  const no = [true, false];
  /** Case 1: 3 of 3 tries against 1 of 3. Case 2: 2 of 3 on both sides. */
  const fixture = [
    { with: [yes, yes, yes], without: [yes, no, no] },
    { with: [[true], [true], [false]], without: [[true], [false], [true]] },
  ];

  it("counts whole cases: the known gain, interval and pass^3 of 2 cases and 3 repeats", () => {
    const { total } = summarize(toAnswers(rowsOf(fixture)));
    expect(total.with).toMatchObject({ passRate: 83.3, pass3: 50, cases: 2, met: 8, graded: 9 });
    expect(total.without).toMatchObject({ passRate: 50, pass3: 0, cases: 2, met: 6, graded: 9 });
    expect(total.gain_points).toBe(33.3);
    expect(total.interval).toEqual([0, 66.7]);
    expect(total.expectation_points).toBe(22.2);
  });

  it("resamples cases, so more tries of the same cases do not narrow the interval", () => {
    const twice = fixture.map((c) => ({ with: [...c.with, ...c.with], without: [...c.without, ...c.without] }));
    expect(summarize(toAnswers(rowsOf(twice))).total.interval).toEqual([0, 66.7]);
  });

  it("gives the exact seeded interval of 5 cases, whatever Math.random does", () => {
    /** Tries passed out of 3: the differences are 1, 2/3, 1/3, 0 and -1/3. */
    const passed = [
      [3, 0],
      [2, 0],
      [1, 0],
      [0, 0],
      [0, 1],
    ];
    const tries = (n: number) => [0, 1, 2].map((i) => [i < n]);
    const rows = rowsOf(passed.map(([a, b]) => ({ with: tries(a), without: tries(b) })));
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      expect(summarize(toAnswers(rows)).total.interval).toEqual([-6.7, 73.3]);
    } finally {
      random.mockRestore();
    }
  });

  it("gives no pass^3 for a case with exactly 2 whole tries, and says what it covers", () => {
    const cases = [
      { with: [[true], [true], [true]], without: [[true], [true], [true]] },
      { with: [[true], [false], [null]], without: [[false], [false], [false]] },
    ];
    const summary = summarize(toAnswers(rowsOf(cases)));
    expect(summary.total.with).toMatchObject({ pass3: 100, pass3Cases: 1 });
    expect(formatSummary(summary)).toContain("(covers 1 of 2 case(s))");
    const alone = summarize(toAnswers(rowsOf(cases.slice(1))));
    expect(alone.total.with).toMatchObject({ passRate: 50, pass3: null, pass3Cases: 0 });
    expect(alone.grader_checked).toBe(false);
  });

  it("takes the difference of expectations from the exact shares", () => {
    const rows = rowsOf([
      { with: [[true, true, true, true, true, false]], without: [[true, true, true, true, false, false]] },
    ]);
    expect(summarize(toAnswers(rows)).total.expectation_points).toBe(16.7);
  });

  it("leaves a try with an unjudged expectation out of both sides", () => {
    const cases = [
      { with: [yes, [true, null]], without: [no, [false, false]] },
      { with: [yes], without: [no] },
    ];
    const summary = summarize(toAnswers(rowsOf(cases)));
    expect(summary.total.with).toMatchObject({ met: 4, graded: 4, ungraded: 1, passRate: 100, pass3: null });
    expect(summary.total.without).toMatchObject({ met: 2, graded: 4, ungraded: 0, passRate: 0 });
    expect(summary.total).toMatchObject({ gain_points: 100, unjudgedCases: 1, allCases: 2 });
    expect(formatSummary(summary)).toContain("ungraded expectations: with 1, without 0");
  });

  it("marks every printed score unchecked", () => {
    const printed = formatSummary(summarize(toAnswers(rowsOf(fixture))));
    expect(printed).toContain("gain 33.3 points unchecked (95% interval 0 to 66.7; 2 case(s))");
    expect(printed).toContain("pass^3 (3 tries all pass): with 50% unchecked, without 0% unchecked");
    expect(printed).toContain("expectations met: with 88.9% unchecked (8/9), without 66.7% unchecked (6/9)");
    // "95% interval" is the only number with a unit that is not a score.
    expect(printed.replaceAll("95% interval", "").match(/\d(%| points)(?! unchecked)/g)).toBeNull();
  });

  it("writes each grade as a gen_ai.evaluation.result event", () => {
    const [met, failed, ungraded] = evaluationEvents(toAnswers([resultRow("with", 1, [true, false, null])]));
    expect(met.name).toBe("gen_ai.evaluation.result");
    expect(met.attributes).toMatchObject({
      "gen_ai.evaluation.name": "skill_expectation",
      "gen_ai.evaluation.score.value": 1,
      "gen_ai.evaluation.score.label": "pass",
      "skill_eval.arm": "with",
    });
    expect(failed.attributes).toMatchObject({ "gen_ai.evaluation.score.value": 0 });
    expect(ungraded.attributes).toMatchObject({ "error.type": "grader_error" });
    expect(Object.keys(ungraded.attributes)).not.toContain("gen_ai.evaluation.score.value");
  });

  it("gives no score above ten ungraded expectations", () => {
    const rows = (failures: number) => [
      resultRow("with", 1, [true, ...Array(failures).fill(null)]),
      resultRow("without", 1, [false, ...Array(failures).fill(true)]),
      resultRow("with", 2, [true]),
      resultRow("without", 2, [false]),
    ];
    expect(noScoreReasons([], summarize(toAnswers(rows(10))).total)).toEqual([]);
    expect(noScoreReasons([], summarize(toAnswers(rows(11))).total)[0]).toMatch(/11 ungraded/);
  });

  it("lists an absent row, a failed answer and a row without grades", () => {
    const skill = { name: "s", dir: "/s" };
    const cases = [1, 2].map((id) => ({ skill, id, prompt: "p", expectations: ["x"] }));
    const noGrades = { ...resultRow("without", 2, []), gradingResult: undefined };
    const answers = toAnswers([resultRow("with", 1, [true]), resultRow("with", 2, [], "claude -p failed"), noGrades]);
    expect(findGaps(cases, answers, 1)).toEqual([
      "without s#1 repeat 1: no result",
      "with s#2 repeat 1: claude -p failed",
      "without s#2 repeat 1: graded 0 of 1",
    ]);
  });
});

/** The real promptfoo starts here, so the case outlasts the default limit on a busy runner. */
const PROMPTFOO_RUN_LIMIT_MS = 180_000;

describe("reference files of a case", () => {
  const references = ["references/a.md"];
  const dir = skillFolder("refs", [
    { id: 1, prompt: "do it", expectations: ["x"], references },
    { id: 2, prompt: "do it", expectations: ["x"] },
  ]);
  mkdirSync(join(dir, "references", "folder"), { recursive: true });
  writeFileSync(join(dir, "references", "a.md"), "Always say APPLE.\n");
  writeFileSync(join(dir, "references", "binary.bin"), Buffer.from([0xff, 0xfe, 0x00]));
  writeFileSync(join(dir, "references", "mail.md"), ["someone", "mail.invalid-domain.test"].join("@"));
  writeFileSync(join(scratch, "outside.md"), "secret\n");
  symlinkSync(join(scratch, "outside.md"), join(dir, "references", "link.md"));
  const skillOnly = `${FRAME}\n\nFollow this skill:\n\n---\nname: sample\n---\n\nAlways say BANANA.\n`;

  /** The system text that the model gets. */
  function sentSystem(arm: string, name: string, paths?: string[]) {
    const fake = fakeClaude(name, { reply: "done" });
    answer({ arm, skillDir: dir, prompt: "do it", model: "m", bin: fake.bin, references: paths });
    const { argv } = fake.calls()[0];
    return argv[argv.indexOf("--append-system-prompt") + 1];
  }

  it("puts each file after SKILL.md, under its path, in the run with the skill only", () => {
    expect(loadCases(resolveSkill(dir)).cases.map((c) => c.references)).toEqual([references, undefined]);
    expect(sentSystem("with", "ref-with", references)).toBe(
      `${skillOnly}\n\n## references/a.md\n\nAlways say APPLE.\n`,
    );
    expect(sentSystem("without", "ref-without", references)).toBe(FRAME);
  });

  it("leaves the system text of a case without the field byte for byte the same", () => {
    expect(sentSystem("with", "ref-none")).toBe(skillOnly);
    expect(systemPrompt("with", dir, [])).toBe(skillOnly);
  });

  it("does not refuse template or file:// prose, which nothing executes in a reference", () => {
    writeFileSync(join(dir, "references", "shell.md"), "Run `echo ${#items}` and open file://report.\n");
    expect(systemPrompt("with", dir, ["references/shell.md"])).toContain("file://report");
  });

  it.each([
    ["a path with ..", "references/../SKILL.md", /without \.\./],
    ["a full path", join(scratch, "outside.md"), /relative path/],
    ["a link that leaves the folder", "references/link.md", /leaves the skill folder/],
    ["a missing file", "references/none.md", /does not exist/],
    ["a folder", "references/folder", /not a file/],
    ["a file that is not text", "references/binary.bin", /not a text file/],
    ["a file with an email address", "references/mail.md", /email/],
    ["no string", 7, /not a path/],
  ])("refuses %s before any model call", (_name, path, why) => {
    const bad = skillFolder("bad-ref", [{ id: 7, prompt: "a", expectations: ["x"], references: [path] }]);
    mkdirSync(join(bad, "references", "folder"), { recursive: true });
    for (const file of ["binary.bin", "mail.md"]) {
      writeFileSync(join(bad, "references", file), readFileSync(join(dir, "references", file)));
    }
    if (!existsSync(join(bad, "references", "link.md"))) {
      symlinkSync(join(scratch, "outside.md"), join(bad, "references", "link.md"));
    }
    const promptfoo = vi.fn(() => []);
    expect(() => main(["--skill-dir", bad], { promptfoo })).toThrow(why);
    expect(() => main(["--skill-dir", bad], { promptfoo })).toThrow(/bad-ref#7: refused/);
    expect(promptfoo).not.toHaveBeenCalled();
  });

  it("refuses a field that is not a list", () => {
    const bad = skillFolder("bad-list", [{ id: 7, prompt: "a", expectations: ["x"], references: "references/a.md" }]);
    expect(() => loadCases(resolveSkill(bad))).toThrow(/bad-list#7: refused: references must be a list/);
  });

  it(
    "names the references of each case in the result file, through the real promptfoo",
    () => {
      const grader = join(scratch, "yes-grader.mjs");
      writeFileSync(
        grader,
        `export default class {
  id() { return "yes-grader"; }
  async callApi() { return { output: JSON.stringify({ reason: "ok", pass: true, score: 1 }) }; }
}
`,
      );
      const fake = fakeClaude("ref-run");
      const out = join(scratch, "ref-run.json");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.stubEnv("SKILL_EVAL_CLAUDE", fake.bin);
      try {
        expect(main(["--skill-dir", dir, "--grader", `file://${grader}`, "--out", out])).toBe(0);
      } finally {
        vi.unstubAllEnvs();
        log.mockRestore();
      }
      const saved = JSON.parse(readFileSync(out, "utf-8"));
      const named = saved.answers.map((a: { id: number; references?: string[] }) => [a.id, a.references]);
      expect(named).toEqual(
        expect.arrayContaining([
          [1, references],
          [2, undefined],
        ]),
      );
      expect(named).toHaveLength(4);
      const sent = fake
        .calls()
        .flatMap((call) => call.argv.filter((arg: string) => arg.includes("## references/a.md")));
      expect(sent).toHaveLength(1);
    },
    PROMPTFOO_RUN_LIMIT_MS,
  );

  it("never compares results of a case that used other references", () => {
    const verdicts = (paths?: string[]) =>
      ["with", "without"].map((arm) => ({
        arm,
        skill: "s",
        id: 1,
        repeat: 1,
        prompt: "a",
        answer: "b",
        ...(paths ? { references: paths } : {}),
        grades: [{ expectation: "x", pass: true }],
      }));
    const save = (name: string, paths?: string[]) => {
      const answers = verdicts(paths);
      const file = join(scratch, name);
      writeRecord(file, {
        repeat: 1,
        answers: answers.map(({ grades, ...kept }) => kept),
        events: evaluationEvents(answers),
      });
      return file;
    };
    const older = save("older.json");
    const newer = save("newer.json", references);
    expect(() => main(["--compare", older, newer])).toThrow(/references changed/);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(main(["--compare", older, save("older-too.json")])).toBe(0);
    } finally {
      log.mockRestore();
    }
  });
});

describe("the command", () => {
  const dir = skillFolder("command", [
    { id: 1, prompt: "a", expectations: ["says BANANA"] },
    { id: 2, prompt: "b", expectations: ["says GARBAGE", "says NOPASS"] },
  ]);
  /** A grader with no model: an unreadable reply, a score without `pass`, or a plain yes. */
  const grader = join(scratch, "grader.mjs");
  writeFileSync(
    grader,
    `export default class {
  id() { return "fake-grader"; }
  async callApi(prompt) {
    if (prompt.includes("GARBAGE")) return { output: "no json here" };
    if (prompt.includes("NOPASS")) return { output: JSON.stringify({ reason: "not met", score: 0 }) };
    return { output: JSON.stringify({ reason: "ok", pass: true, score: 1 }) };
  }
}
`,
  );

  function run(argv: string[], deps?: Parameters<typeof main>[1]) {
    const printed: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
    vi.stubEnv("SKILL_EVAL_CLAUDE", fakeClaude("command-claude").bin);
    try {
      const code = main(argv, deps);
      return { code, printed: printed.join("\n") };
    } finally {
      vi.unstubAllEnvs();
      log.mockRestore();
    }
  }

  /** A stand-in for the Ollama server: it logs each request and refuses a prompt that holds GARBAGE. */
  async function fakeOllama() {
    const log = join(mkdtempSync(join(scratch, "server-")), "ollama.log");
    const file = join(scratch, "ollama.mjs");
    writeFileSync(
      file,
      `import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (part) => (body += part));
  request.on("end", () => {
    appendFileSync(${JSON.stringify(log)}, body + "\\n");
    if (body.includes("GARBAGE")) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: "request (9000 tokens) exceeds the available context size (8192 tokens)" }));
      return;
    }
    const pass = !body.includes("SAVED_FAIL");
    const content = JSON.stringify({ reason: "ok", pass, score: Number(pass) });
    response.end(JSON.stringify({ message: { content }, done: true }));
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`,
    );
    const server = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise((done) => server.stdout.once("data", (data) => done(String(data).trim())));
    const requests = () =>
      readFileSync(log, "utf-8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    return { url: `http://127.0.0.1:${port}`, requests, stop: () => server.kill() };
  }

  const saved = ["with", "without"].map((arm, i) => ({
    arm,
    skill: "command",
    id: 1,
    repeat: 1,
    prompt: "a",
    answer: i ? "SAVED_PASS" : "SAVED_FAIL",
    grades: [{ expectation: "says BANANA", pass: i === 0 }],
  }));
  const record = {
    model: "unused",
    grader: "ollama:chat:fake",
    graderContext: 4096,
    repeat: 1,
    answers: saved.map(({ grades, ...answer }) => answer),
    events: evaluationEvents(saved),
    skipped: [],
    gaps: [],
  };
  const old = join(scratch, "saved.json");
  const replay = ["--regrade", old, "--skill-dir", dir];

  it.each(["--grader", "--case", "--model", "--out", "--repeat"])("refuses %s during replay", (flag) => {
    writeRecord(old, record);
    const promptfoo = vi.fn(() => []);
    expect(() => run([...replay, flag, "2"], { promptfoo })).toThrow(`--regrade cannot be combined with ${flag}`);
    expect(promptfoo).not.toHaveBeenCalled();
  });

  it("warns once about changed grader settings, including missing context", () => {
    const next = join(scratch, "other.json");
    writeRecord(old, record);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const [changes, fields] of [
        [{}, []],
        [{ grader: "ollama:chat:other" }, ["grader"]],
        [{ graderContext: 8192 }, ["context"]],
        [{ grader: "ollama:chat:other", graderContext: undefined }, ["grader", "context"]],
      ] as const) {
        warn.mockClear();
        writeRecord(next, { ...record, ...changes });
        run(["--compare", old, next]);
        expect(warn).toHaveBeenCalledTimes(fields.length ? 1 : 0);
        for (const field of fields) expect(warn.mock.calls[0][0]).toContain(field);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the last grader diagnostics without quoting inputs or arbitrary stderr", () => {
    writeRecord(old, record);
    const bin = join(scratch, "broken-grader");
    writeFileSync(
      bin,
      `#!/bin/sh
echo "Error: ENOENT" >&2
echo "prompt: private question" >&2
echo "answer: SAVED_FAIL" >&2
echo "Error: connect ECONNREFUSED private text" >&2
echo "Error: request timed out" >&2
exit 7
`,
      { mode: 0o700 },
    );
    const promptfoo = (config: unknown, options: unknown) =>
      runPromptfoo(config, { ...(options as Parameters<typeof runPromptfoo>[1]), bin });
    const grade = () => run(replay, { promptfoo });
    expect(grade).toThrow(/^promptfoo failed \(exit 7\)\nECONNREFUSED\nrequest timed out$/);
  });

  it(
    "sends the same grader request for a fresh answer and its replay",
    async () => {
      const ollama = await fakeOllama();
      const prompts: string[] = [];
      const promptfoo = (config: unknown, options: unknown) => {
        const { tests } = config as { tests: { vars: { task: string } }[] };
        prompts.push(tests[0].vars.task);
        return runPromptfoo(config, options as Parameters<typeof runPromptfoo>[1]);
      };
      const invoke = (argv: string[]) => {
        vi.stubEnv("OLLAMA_BASE_URL", ollama.url);
        expect(run(argv, { promptfoo }).code).toBe(0);
      };
      try {
        invoke(["--skill-dir", dir, "--case", "1", "--grader", record.grader, "--out", old]);
        const fresh = ollama.requests();
        expect(fresh).toHaveLength(2);
        expect(fresh[0]).toMatchObject({ model: "fake", options: { num_ctx: 8192, temperature: 0 } });
        expect(JSON.stringify(fresh[0].messages)).toContain("says BANANA");
        expect(JSON.stringify(fresh[0].messages)).toContain("NONE");
        invoke(replay);
        expect(prompts).toEqual(["a", "a"]);
        expect(ollama.requests().slice(fresh.length)).toEqual(fresh);
      } finally {
        ollama.stop();
      }
    },
    PROMPTFOO_RUN_LIMIT_MS,
  );

  it(
    "regrades saved text with the recorded context and compares both directions without generating answers",
    async () => {
      const ollama = await fakeOllama();
      const fake = fakeClaude("unused-claude");
      const labels = join(scratch, "saved.labels.md");
      writeFileSync(labels, "untouched");
      writeRecord(old, record);
      const original = readFileSync(old, "utf8");
      try {
        const env = { ...process.env, OLLAMA_BASE_URL: ollama.url, SKILL_EVAL_CLAUDE: fake.bin };
        const child = spawnSync(process.execPath, [join(__dirname, "../../scripts/skill-eval.mjs"), ...replay], {
          env,
          encoding: "utf8",
          timeout: 150_000,
        });
        expect(child.status, child.stderr).toBe(0);
        expect(() => fake.calls()).toThrow(/ENOENT/);
        const calls = ollama.requests();
        expect(calls).toHaveLength(2);
        for (const call of calls) expect(call).toMatchObject({ model: "fake", options: { num_ctx: 4096 } });
        const next = child.stdout.match(/run record: (.+)/)?.[1] ?? "";
        expect(next).toMatch(/^.*saved\.regrade-.+\.json$/);
        const result = JSON.parse(readFileSync(next, "utf8"));
        expect(result.answers).toEqual(record.answers);
        expect(result.summary.total.gain_points).toBe(-100);
        expect(readFileSync(old, "utf8")).toBe(original);
        expect(readFileSync(labels, "utf8")).toBe("untouched");
        const { printed } = run(["--compare", old, next]);
        for (const name of ["command", "total"]) {
          expect(printed).toContain(`${name}: met to unmet 1, unmet to met 1, expectation delta -200 points`);
        }
        expect(printed + child.stdout + child.stderr).not.toMatch(/SAVED_|BANANA/);
        writeRecord(old, { ...record, answers: record.answers.map((a) => ({ ...a, answer: "changed" })) });
        expect(() => run(["--compare", old, next])).toThrow(/command#1.*answer/);
      } finally {
        ollama.stop();
      }
    },
    PROMPTFOO_RUN_LIMIT_MS,
  );

  it("refuses missing answers, changed checks and absent context before grading", () => {
    const promptfoo = vi.fn(() => []);
    const grade = () => run(replay, { promptfoo });
    writeRecord(old, { ...record, answers: record.answers.slice(1) });
    expect(grade).toThrow(/with command#1 repeat 1/);
    writeRecord(old, {
      ...record,
      events: evaluationEvents(saved.map((a) => ({ ...a, grades: [{ expectation: "old", pass: true }] }))),
    });
    expect(grade).toThrow(/command#1.*check/);
    writeRecord(old, { ...record, graderContext: undefined });
    expect(grade).toThrow(/--use-default-context/);
    expect(promptfoo).not.toHaveBeenCalled();
    const stop = vi.fn(() => {
      throw new Error("before grading");
    });
    expect(() => run([...replay, "--use-default-context"], { promptfoo: stop })).toThrow("before grading");
    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultTest: {
          options: { provider: { id: record.grader, config: expect.objectContaining({ num_ctx: 8192 }) } },
        },
      }),
      expect.anything(),
    );
    writeRecord(old, { ...record, grader: "hosted" });
    expect(grade).toThrow(/local Ollama/);
    expect(promptfoo).not.toHaveBeenCalled();
  });

  it("pairs shuffled repeats across skills and leaves ungraded checks out of the flip counts", () => {
    const next = join(scratch, "shuffled.json");
    const answers = ["alpha", "beta"].flatMap((skill) =>
      [1, 2].flatMap((repeat) => saved.map((a) => ({ ...a, skill, repeat, answer: `${a.answer}-${repeat}` }))),
    );
    const changed = answers.map((a) => {
      if (a.repeat === 1) return a;
      const pass = a.skill === "alpha" ? false : null;
      return { ...a, grades: [{ expectation: "says BANANA", pass }] };
    });
    const data = { ...record, repeat: 2, answers: answers.map(({ grades, ...answer }) => answer) };
    writeRecord(old, { ...data, events: evaluationEvents(answers) });
    writeRecord(next, { ...data, answers: [...data.answers].reverse(), events: evaluationEvents(changed) });
    const { printed } = run(["--compare", old, next]);
    expect(printed).toContain("alpha: met to unmet 1, unmet to met 0, expectation delta -50 points");
    expect(printed).toMatch(/beta: met to unmet 0, unmet to met 0, .*ungraded 2/);
    expect(printed).toContain(
      "total: met to unmet 1, unmet to met 0, expectation delta -33.3 points, gain delta -25 points",
    );
  });

  it("omits the local token limit for another grader", () => {
    const rows = ["with", "without"].map((arm) => {
      const row = resultRow(arm, 1, [null]);
      row.vars.skill = "command";
      Object.assign(row.gradingResult.componentResults[0], { reason: "input exceeds the context length" });
      return row;
    });
    const out = join(scratch, "other-grader.json");
    const { printed } = run(["--skill-dir", dir, "--case", "1", "--grader", grader, "--out", out], {
      promptfoo: () => rows,
    });
    expect(printed).toContain("2 judge prompt(s) do not fit the grader context");
    expect(printed).not.toContain("8192");
  });

  it.each([
    "request (9000 tokens) exceeds the available context size (8192 tokens)",
    "the input length exceeds the context length",
    "the prompt is longer than the context length currently available to the model",
  ])("knows that a judge prompt did not fit from: %s", (reason) => {
    const answers = toAnswers([resultRow("with", 1, [null])]);
    answers[0].grades[0].reason = `Ollama API error: 400 Bad Request: ${reason}`;
    expect(misfits(answers)).toHaveLength(1);
  });

  it(
    "gives an Ollama grader a small context, prints progress, and gives no score for a prompt that does not fit",
    async () => {
      const ollama = await fakeOllama();
      const script = join(__dirname, "../../scripts/skill-eval.mjs");
      const out = join(scratch, "ollama.json");
      const argv = [script, "--skill-dir", dir, "--grader", "ollama:chat:fake", "--out", out];
      try {
        const env = { ...process.env, OLLAMA_BASE_URL: ollama.url, SKILL_EVAL_CLAUDE: fakeClaude("ollama-claude").bin };
        const child = spawnSync(process.execPath, argv, { env, encoding: "utf-8", timeout: 150_000 });
        expect(child.status).toBe(1);
        for (const request of ollama.requests()) {
          expect(request).toMatchObject({ truncate: false, shift: false, options: { num_ctx: 8192 } });
        }
        expect(child.stdout).toContain("no score: 2 judge prompt(s) do not fit the grader context of 8192 tokens");
        expect(child.stdout).toMatch(/too long: with command#2 repeat 1: .*9000 tokens/);
        const progress = child.stderr.split("\n").filter((line) => /^\d+\/4 /.test(line));
        expect(progress[0]).toBe("1/4 command#1 with: 1 of 1 checks met");
        expect(progress[2]).toBe("3/4 command#2 with: 1 of 2 checks met, 1 not graded");
        expect(JSON.parse(readFileSync(out, "utf-8")).graderContext).toBe(8192);
        expect(progress.map((line) => line.split(" ")[0])).toEqual(["1/4", "2/4", "3/4", "4/4"]);
      } finally {
        ollama.stop();
      }
    },
    PROMPTFOO_RUN_LIMIT_MS,
  );

  it(
    "runs promptfoo and keeps a grader failure and a score without pass apart",
    () => {
      const out = join(scratch, "full.json");
      const { code, printed } = run(["--skill-dir", dir, "--grader", `file://${grader}`, "--out", out]);
      expect(code).toBe(0);
      expect(printed).toContain("total: cases passed with 100% unchecked, without 100% unchecked, gain 0 points");
      expect(printed).toContain("cases with an unjudged check: 1 of 2");
      expect(printed).toContain("ungraded expectations: with 1, without 1");
      const record = JSON.parse(readFileSync(out, "utf-8"));
      expect(record.noScore).toEqual([]);
      expect(record.summary.grader_checked).toBe(false);
      expect(record.summary.total).toMatchObject({ gain_points: 0, interval: null, with: { pass3: null } });
      expect(record.events).toHaveLength(6);
    },
    PROMPTFOO_RUN_LIMIT_MS,
  );

  it("exits 1 with no score and names the missing pair when a result is partial", () => {
    const out = join(scratch, "partial.json");
    const promptfoo = () =>
      ["with", "without"].map((arm) => ({ ...resultRow(arm, 1, [true]), vars: { skill: "command", case_id: 1 } }));
    const { code, printed } = run(["--skill-dir", dir, "--out", out], { promptfoo });
    expect(code).toBe(1);
    expect(printed).toContain("no score: 2 answer(s) missing or failed");
    expect(printed).toContain("missing: with command#2 repeat 1: no result");
    expect(printed).not.toMatch(/\b(gain|difference)\b/);
    expect(JSON.parse(readFileSync(out, "utf-8")).summary).toBeNull();
  });

  it("stops before any model call on a case id that is not an integer", () => {
    const unsafe = skillFolder("unsafe-id", [{ id: "file:///x.js", prompt: "a", expectations: ["x"] }]);
    const fake = fakeClaude("unsafe-id-claude");
    vi.stubEnv("SKILL_EVAL_CLAUDE", fake.bin);
    const promptfoo = vi.fn(() => []);
    try {
      expect(() => main(["--skill-dir", unsafe], { promptfoo })).toThrow(/integer/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(promptfoo).not.toHaveBeenCalled();
    expect(() => fake.calls()).toThrow(/ENOENT/);
  });

  it.each(["abc", "0", "-1", "1.5", ""])("refuses --repeat %j", (value) => {
    expect(() => main(["--skill-dir", dir, "--repeat", value])).toThrow(/whole number/);
  });

  it("fails when promptfoo writes no result file or exits wrong", () => {
    expect(() => runPromptfoo({}, { repeat: 1, dir: scratch, bin: "true" })).toThrow(/wrote no results/);
    expect(() => runPromptfoo({}, { repeat: 1, dir: scratch, bin: "false" })).toThrow(/exit 1/);
  });
});

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  answer,
  childEnv,
  claudeArgs,
  FRAME,
  foreignEmails,
  loadCases,
  preflight,
  resolveSkill,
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

  it("compares the two arms on the same cases and keeps grader failures apart", () => {
    const { total } = summarize(
      toAnswers([
        resultRow("with", 1, [true, true, null]),
        resultRow("without", 1, [true, false, false]),
        resultRow("with", 2, [true]),
        resultRow("without", 2, [], "claude -p failed"),
      ]),
    );
    expect(total.with).toMatchObject({ met: 2, graded: 2, percent: 100, ungraded: 1 });
    expect(total.without).toMatchObject({ met: 1, graded: 3, percent: 33.3 });
    expect(total.delta).toBe(66.7);
    expect(total.errors).toBe(1);
  });
});

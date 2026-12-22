import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, type TestContext } from "vitest";
import { loadEvals, validateEvals } from "../skills/validate.js";

const lint = fileURLToPath(new URL("../../scripts/lint-eval-history.mjs", import.meta.url));
const addEval = fileURLToPath(new URL("../../scripts/add-eval.mjs", import.meta.url));
const evalsPath = "skill-plugins/workflow/demo/evals/evals.json";

// The old entry uses an escape that JSON.stringify would not write, so a
// rewrite of the whole file would show up as changed bytes.
const baseText = `{
  "skill_name": "demo",
  "evals": [
    {
      "id": 1,
      "prompt": "first \\u2014 case",
      "expectations": ["a"]
    },
    {
      "id": 2,
      "prompt": "second",
      "expectations": ["b"]
    }
  ]
}
`;

function fixture(t: TestContext, daysAgo = 0) {
  const cwd = mkdtempSync(join(tmpdir(), "eval-history-"));
  t.onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_COMMITTER_DATE: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.com",
    GIT_COMMITTER_EMAIL: "fixture@example.com",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  git("init", "--quiet", "--template=", "--initial-branch=main");
  mkdirSync(join(cwd, "skill-plugins/workflow/demo/evals"), { recursive: true });
  const file = join(cwd, evalsPath);
  writeFileSync(file, baseText);
  writeFileSync(join(cwd, "skill-plugins/workflow/demo/SKILL.md"), "demo");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  git("checkout", "--quiet", "-b", "feature");
  const run = (script: string, ...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8", timeout: 10_000 });
  const evals = () => JSON.parse(readFileSync(file, "utf8")).evals as Array<Record<string, unknown>>;
  const write = (entries: unknown[]) =>
    writeFileSync(file, `${JSON.stringify({ skill_name: "demo", evals: entries }, null, 2)}\n`);
  return { cwd, file, git, run, evals, write };
}

it("fails when an old eval reorders its keys", (t) => {
  const { run, evals, write } = fixture(t);
  const [first, second] = evals();
  const { id, ...rest } = second;
  write([first, { ...rest, id }]);
  const result = run(lint, "--base", "main");
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("eval id 2 (entry 2) changed; old entries must stay byte-identical");
});

it("fails when an old eval changes, moves, or disappears", (t) => {
  const { run, evals, write } = fixture(t);
  const [first, second] = evals();
  write([{ ...first, prompt: "edited" }, second]);
  expect(run(lint, "--base", "main").stderr).toContain("eval id 1 (entry 1) changed");
  write([second, first]);
  expect(run(lint, "--base", "main").stderr).toContain("eval id 1 (entry 1) moved to entry 2");
  write([first]);
  const removed = run(lint, "--base", "main");
  expect(removed.status).toBe(1);
  expect(removed.stderr).toContain("eval id 2 (entry 2) was removed");
});

it("fails when a new eval reuses an id", (t) => {
  const { run, evals, write } = fixture(t);
  write([...evals(), { id: 2, prompt: "parallel pick" }]);
  const result = run(lint, "--base", "main");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("eval id 2 is used by entries 2 and 3; ids must be unique");
});

it("passes an append and keeps every old byte", (t) => {
  const { file, run } = fixture(t);
  const entry = join(file, "../new.json");
  writeFileSync(entry, JSON.stringify({ id: 99, prompt: "third", expectations: ["c"] }));
  const added = run(addEval, "skill-plugins/workflow/demo", entry, "--base", "main");
  expect(added.status, added.stderr).toBe(0);
  expect(added.stdout).toContain("added id 3");
  rmSync(entry);
  const text = readFileSync(file, "utf8");
  expect(text.startsWith(baseText.slice(0, baseText.lastIndexOf("}\n  ]")))).toBe(true);
  expect(JSON.parse(text).evals.at(-1)).toEqual({ id: 3, prompt: "third", expectations: ["c"] });
  const result = run(lint, "--base", "main");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("lint-eval-history: ok (1 changed evals file(s) only append)");
});

it("picks an id above the ones the base ref already took", (t) => {
  const { git, run, evals, write } = fixture(t);
  git("checkout", "--quiet", "main");
  write([...evals(), { id: 3, prompt: "landed on main" }]);
  git("commit", "--quiet", "-am", "main takes id 3");
  git("checkout", "--quiet", "feature");
  const added = spawnSync(process.execPath, [addEval, evalsPath, "-", "--base", "main"], {
    cwd: git("rev-parse", "--show-toplevel").trim(),
    input: JSON.stringify([{ prompt: "x" }, { prompt: "y" }]),
    encoding: "utf8",
  });
  expect(added.status, added.stderr).toBe(0);
  expect(evals().map(({ id }) => id)).toEqual([1, 2, 4, 5]);
  expect(run(lint, "--base", "feature").status).toBe(0);
});

it("passes a deleted evals file and skips without a merge base", (t) => {
  const { file, run } = fixture(t);
  rmSync(file);
  expect(run(lint, "--base", "main").status).toBe(0);
  const skipped = run(lint, "--base", "no-such-ref");
  expect(skipped.status).toBe(0);
  expect(skipped.stdout).toContain("skipped (no merge base with no-such-ref)");
});

it("rejects a second batch on the target branch even with unrelated changes", (t) => {
  const { git, run, write, evals, cwd } = fixture(t, 6);
  git("checkout", "--quiet", "main");
  write([...evals(), { id: 3 }]);
  git("commit", "--quiet", "-am", "weekly batch");
  git("checkout", "--quiet", "feature");
  write([...evals(), { id: 4 }]);
  writeFileSync(join(cwd, "README.md"), "plan");
  mkdirSync(join(cwd, "skill-plugins/workflow/other/evals"), { recursive: true });
  writeFileSync(join(cwd, evalsPath.replace("demo", "other")), baseText);
  const result = run(lint, "--base", "main");
  expect(result.status, result.stdout).toBe(1);
  expect(result.stderr).toContain(`${evalsPath}: eval-only`);
  expect(result.stderr).toContain(git("rev-parse", "--short", "main").trim());
  expect(result.stderr).not.toContain("other/evals");

  writeFileSync(join(cwd, "skill-plugins/workflow/demo/SKILL.md"), "fix");
  expect(run(lint, "--base", "main").status).toBe(0);
});

it("allows another batch once seven days have passed", (t) => {
  const { git, run, write, evals } = fixture(t, 8);
  git("checkout", "--quiet", "main");
  write([...evals(), { id: 3 }]);
  git("commit", "--quiet", "-am", "previous batch");
  write([...evals(), { id: 4 }]);
  expect(run(lint, "--base", "main").status).toBe(0);
});

it("merges parallel run-goal additions in either order without touching history", (t) => {
  const { cwd, git, run } = fixture(t);
  const skill = "skill-plugins/workflow/run-goal";
  const history = `${skill}/evals/evals.json`;
  const original = readFileSync(join(import.meta.dirname, "../..", history), "utf8");
  git("checkout", "--quiet", "main");
  mkdirSync(join(cwd, skill, "evals"), { recursive: true });
  writeFileSync(join(cwd, history), original);
  writeFileSync(join(cwd, skill, "SKILL.md"), "run-goal");
  git("add", skill);
  git("commit", "--quiet", "-m", "skill history");

  for (const branch of ["alpha", "beta"]) {
    git("checkout", "--quiet", "-b", branch, "main");
    const entry = join(cwd, "input.json");
    writeFileSync(entry, JSON.stringify({ prompt: branch, expectations: ["one", "two", "three"] }));
    const result = run(addEval, branch === "alpha" ? skill : history, entry, "--base", "main");
    expect(result.status, result.stderr).toBe(0);
    git("add", skill);
    git("commit", "--quiet", "-m", branch);
  }

  for (const [first, second] of [
    ["alpha", "beta"],
    ["beta", "alpha"],
  ]) {
    git("checkout", "--quiet", "-b", `merge-${first}`, first);
    git("merge", "--quiet", "--no-edit", second);
    expect(readFileSync(join(cwd, history), "utf8")).toBe(original);
    const paths = git("diff", "--name-only", "main").trim().split("\n");
    expect(paths).toHaveLength(2);
    const dir = join(cwd, skill);
    const additions = loadEvals(dir).slice(JSON.parse(original).evals.length);
    expect(additions).toEqual(paths.map((path) => JSON.parse(readFileSync(join(cwd, path), "utf8"))));
    expect(additions).toEqual(
      expect.arrayContaining([expect.objectContaining({ prompt: first }), expect.objectContaining({ prompt: second })]),
    );
    expect(validateEvals(dir)).toEqual([]);
  }
});

it("protects separate cases and includes them in the weekly batch limit", (t) => {
  const { cwd, git, run } = fixture(t);
  const skill = "skill-plugins/workflow/run-goal";
  const cases = join(cwd, skill, "evals/cases");
  mkdirSync(cases, { recursive: true });
  writeFileSync(join(cwd, skill, "evals/evals.json"), baseText);
  writeFileSync(join(cwd, skill, "SKILL.md"), "run-goal");
  git("add", skill);
  git("commit", "--quiet", "-m", "skill");
  const file = join(cases, "example.json");
  writeFileSync(file, JSON.stringify({ id: "example", prompt: "example", expectations: ["a", "b", "c"] }));
  const added = run(lint, "--base", "HEAD");
  expect(added.status, added.stderr).toBe(0);
  git("add", skill);
  git("commit", "--quiet", "-m", "batch");
  writeFileSync(file, JSON.stringify({ id: "different" }));
  expect(validateEvals(join(cwd, skill))[0].message).toContain("matching id");
  expect(run(lint, "--base", "HEAD").stderr).toContain("keep old cases intact");
  rmSync(file);
  expect(run(lint, "--base", "HEAD").stderr).toContain("keep old cases intact");
  git("restore", file);
  writeFileSync(join(cases, "next.json"), JSON.stringify({ id: "next" }));
  expect(run(lint, "--base", "HEAD").stderr).toContain("next weekly batch");
});

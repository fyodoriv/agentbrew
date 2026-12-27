import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import yaml from "js-yaml";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "..", "scripts", "verify-changed.sh");
const TASK_GATE = resolve(import.meta.dirname, "..", "scripts", "check-task-predictions.sh");
const PREDICTION_CHECKER = "skill-plugins/workflow/pre-register/scripts/check-preregistration.mjs";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const emptyQueue = "# Tasks\n\n## P1\n";
const completeTask = `- [ ] Preserve a valid task
  - **ID**: fixture-valid
  - **Details**: A synthetic task for the verification boundary.
  - **Output**: code
  - **Hypothesis**: Invalid approvals fall from four to zero.
  - **Measurement**: \`node scripts/check-rule-8-pattern-conformance.mjs\`.
  - **Success**: Zero invalid approvals and both valid controls pass.
  - **Pivot**: Any invalid approval or valid refusal.
  - **Anchor**: Basili, Caldiera, and Rombach (1994), Goal Question Metric.
`;
const manualTask = completeTask.replace(/^ {2}- \*\*Measurement\*\*:.*$/m, "  - **Measurement**: Check manually.");
const queueCases = [
  { name: "orphan task fields", valid: false, text: `${emptyQueue}\n${completeTask.split("\n").slice(1).join("\n")}` },
  {
    name: "duplicate task IDs",
    valid: false,
    text: `${emptyQueue}\n${completeTask}\n${completeTask.replace("Preserve a valid task", "Another task")}`,
  },
  {
    name: "missing P1 hypothesis",
    valid: false,
    text: `${emptyQueue}\n${completeTask.replace(/^ {2}- \*\*Hypothesis\*\*:.*\n/m, "")}`,
  },
  {
    name: "tracked conflict markers",
    valid: false,
    text: `${emptyQueue}\n${completeTask}\n<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> incoming\n`,
  },
  { name: "complete preregistered task", valid: true, text: `${emptyQueue}\n${completeTask}` },
  {
    name: "manual task measurement",
    valid: false,
    text: `${emptyQueue}\n${manualTask}`,
  },
  { name: "first runnable task", valid: true, added: true, text: `${emptyQueue}\n${completeTask}` },
  { name: "first manual task", valid: false, added: true, text: `${emptyQueue}\n${manualTask}` },
  { name: "empty queue with EOF whitespace", valid: false, text: `${emptyQueue}\n` },
  { name: "format-clean edited empty queue", valid: true, text: `${emptyQueue}\n## P2\n` },
];

function pinnedTaskTools(): string {
  const cache = process.env.npm_config_cache;
  if (!cache) throw new Error("SETUP: npm software cache is unavailable");
  const packages = join(cache, "_npx");
  for (const entry of readdirSync(packages).sort()) {
    const modules = join(packages, entry, "node_modules");
    const manifest = join(modules, "@tasks-md/lint/package.json");
    if (!existsSync(manifest)) continue;
    const lint = JSON.parse(readFileSync(manifest, "utf8"));
    if (lint.name !== "@tasks-md/lint" || lint.version !== "0.10.2") continue;
    const parser = JSON.parse(readFileSync(join(modules, "@tasks-md/parser/package.json"), "utf8"));
    if (
      lint.bin?.["tasks-lint"] !== "dist/cli.js" ||
      parser.name !== "@tasks-md/parser" ||
      parser.version !== "0.10.2"
    ) {
      throw new Error("SETUP: cached pinned task tools have unexpected metadata");
    }
    return modules;
  }
  throw new Error("SETUP: cache @tasks-md/lint@0.10.2 with the normal full gate first");
}

function executionRepo(added = false): string {
  const root = repoWithChange("TASKS.md");
  cpSync(pinnedTaskTools(), join(root, "node_modules"), { recursive: true });
  const checker = join(root, PREDICTION_CHECKER);
  mkdirSync(dirname(checker), { recursive: true });
  cpSync(resolve(import.meta.dirname, "..", PREDICTION_CHECKER), checker);
  mkdirSync(join(root, "scripts"));
  cpSync(TASK_GATE, join(root, "scripts", "check-task-predictions.sh"));
  mkdirSync(join(root, ".fixture-bin"));
  if (added) rmSync(join(root, "TASKS.md"));
  else writeFileSync(join(root, "TASKS.md"), emptyQueue);
  for (const name of ["lint-tasks-stability", "check-rule-8-pattern-conformance", "check-rule-16-defaults"]) {
    writeFileSync(
      join(root, "scripts", `${name}.mjs`),
      'import { writeFileSync } from "node:fs"; writeFileSync("downstream", "ran");\n',
    );
  }
  for (const name of ["lint-repo-artifacts", "install-e2e-if-needed"]) {
    writeFileSync(join(root, "scripts", `${name}.sh`), "#!/bin/sh\nexit 0\n");
  }
  // The speed gate has its own tests (src/scripts/perf-gate.test.ts).
  writeFileSync(join(root, "scripts", "perf-gate.mjs"), "");
  const npx = join(root, ".fixture-bin", "npx");
  writeFileSync(
    npx,
    `#!/bin/bash
set -eu
if [[ "$#" == 4 && "$1" == --yes && "$2" == @tasks-md/lint@0.10.2 && "$3" == --require-prereg && "$4" == TASKS.md ]]; then
  printf '%s\\n' "$@" > parser-argv
  exec "$FIXTURE_NODE" "$FIXTURE_LINT" "$3" "$4"
fi
if [[ "$#" -ge 2 && "$1" == vitest && "$2" == run ]]; then
  exit 0
fi
echo "SETUP: unexpected npx arguments" >&2
exit 64
`,
  );
  chmodSync(npx, 0o755);
  git(root, "add", ".");
  git(root, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-q", "-m", "fixture baseline");
  return root;
}

describe("fast gate task decisions with the real pinned parser", () => {
  it("ignores a moved legacy task and checks an edit against the same base", () => {
    const root = executionRepo();
    const file = join(root, "TASKS.md");
    writeFileSync(file, `${emptyQueue}\n${manualTask}`);
    git(root, "add", "TASKS.md");
    git(root, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-qm", "legacy task");
    const check = () => spawnSync("bash", [TASK_GATE, "HEAD"], { cwd: root, encoding: "utf8" });
    writeFileSync(file, `## P2\n\n${manualTask}`);
    const moved = check();
    expect(moved.status, moved.stderr).toBe(0);
    expect(moved.stdout).toContain("OK: 0 block(s) checked");
    writeFileSync(file, `## P2\n\n${manualTask.replace("Check manually", "Count manually")}`);
    const edited = check();
    expect(edited.status).toBe(1);
    expect(edited.stderr).toContain("fixture-valid: Measurement: manual");
  });

  it("stops on an unreadable base even when the current task passes", () => {
    const root = executionRepo();
    writeFileSync(join(root, "TASKS.md"), `${emptyQueue}\n${completeTask}`);
    const result = spawnSync("bash", [TASK_GATE, "missing-base"], { cwd: root, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("missing-base");
    expect(result.stdout).not.toContain("OK:");
  });

  for (const fixture of queueCases) {
    it(fixture.name, () => {
      const root = executionRepo(fixture.added);
      writeFileSync(join(root, "TASKS.md"), fixture.text);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${join(root, ".fixture-bin")}:${process.env.PATH}`,
        HOME: join(root, ".home"),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        LC_ALL: "C",
        FIXTURE_NODE: process.execPath,
        FIXTURE_LINT: join(root, "node_modules/@tasks-md/lint/dist/cli.js"),
      };
      delete env.BASH_ENV;
      delete env.ENV;
      const result = spawnSync("bash", [SCRIPT, "HEAD"], { cwd: root, env, encoding: "utf8" });
      const argv = join(root, "parser-argv");
      console.info(
        "Task gate observation",
        JSON.stringify({
          name: fixture.name,
          status: result.status,
          sentinel: existsSync(join(root, "downstream")),
          mergeReady: result.stdout.includes("verify:changed: merge-ready"),
          parserInvoked: existsSync(argv),
        }),
      );
      expect(result.error, result.stderr).toBeUndefined();
      if (fixture.valid) {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(existsSync(join(root, "downstream"))).toBe(true);
        expect(result.stdout).toContain("verify:changed: merge-ready");
      } else {
        expect(result.status, result.stdout + result.stderr).not.toBe(0);
        expect(existsSync(join(root, "downstream"))).toBe(false);
        expect(result.stdout).not.toContain("verify:changed: merge-ready");
      }
      if (fixture.name === "tracked conflict markers") {
        expect(result.stdout + result.stderr).toContain("leftover conflict marker");
      } else if (fixture.name === "empty queue with EOF whitespace") {
        expect(result.stdout + result.stderr).toContain("new blank line at EOF");
      } else {
        expect(existsSync(argv)).toBe(true);
      }
      if (fixture.text.includes(manualTask)) {
        expect(result.stdout + result.stderr).toContain("fixture-valid: Measurement: manual");
      }
      if (existsSync(argv)) {
        expect(readFileSync(argv, "utf8")).toBe("--yes\n@tasks-md/lint@0.10.2\n--require-prereg\nTASKS.md\n");
      }
    });
  }
});

const TIMEOUT_CHECK = resolve(import.meta.dirname, "..", "scripts", "check-vitest-timeouts.mjs");
const TYPESCRIPT = resolve(import.meta.dirname, "..", "node_modules", "typescript");
const baseTest = 'import { it } from "vitest";\n\nit("keeps a case", () => {});\n';

/** A scratch repo whose steps are stubs, except the real Vitest timeout check. */
function timeoutRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "verify-changed-"));
  roots.push(root);
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "node_modules"));
  mkdirSync(join(root, ".fixture-bin"));
  symlinkSync(TYPESCRIPT, join(root, "node_modules", "typescript"));
  cpSync(TIMEOUT_CHECK, join(root, "scripts", "check-vitest-timeouts.mjs"));
  for (const name of [
    "lint-tasks-stability",
    "check-rule-8-pattern-conformance",
    "check-rule-16-defaults",
    "perf-gate",
  ]) {
    writeFileSync(join(root, "scripts", `${name}.mjs`), "");
  }
  for (const name of ["lint-repo-artifacts", "lint-changed", "lint-security", "install-e2e-if-needed"]) {
    writeFileSync(join(root, "scripts", `${name}.sh`), "#!/bin/sh\nexit 0\n");
  }
  // tsc and vitest have their own gates; this fixture checks the timeout step.
  writeFileSync(join(root, ".fixture-bin", "npx"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(root, ".fixture-bin", "npx"), 0o755);
  writeFileSync(join(root, ".gitignore"), "node_modules\n.fixture-bin\n.home\n");
  writeFileSync(join(root, "src", "demo.test.ts"), baseTest);
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-q", "-m", "init");
  return root;
}

function runGate(root: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${join(root, ".fixture-bin")}:${process.env.PATH}`,
    HOME: join(root, ".home"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.BASH_ENV;
  delete env.ENV;
  return spawnSync("bash", [SCRIPT, "main"], { cwd: root, env, encoding: "utf8" });
}

describe("verify-changed.sh Vitest timeout check", () => {
  it("fails a diff that adds an inline Vitest timeout", () => {
    const root = timeoutRepo();
    writeFileSync(join(root, "src", "demo.test.ts"), `${baseTest}\nit("waits", () => {}, 5_000);\n`);
    const result = runGate(root);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout).toContain("▶ node scripts/check-vitest-timeouts.mjs main");
    expect(result.stderr).toContain("src/demo.test.ts:5: new inline Vitest timeout. Use a named limit.");
    expect(result.stdout).not.toContain("verify:changed passed");
  });

  it("passes a diff that names its Vitest timeout", () => {
    const root = timeoutRepo();
    writeFileSync(
      join(root, "src", "demo.test.ts"),
      `${baseTest}\nconst WAIT_MS = 5_000;\nit("waits", () => {}, WAIT_MS);\n`,
    );
    const result = runGate(root);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Vitest timeout check passed.");
    expect(result.stdout).toContain("verify:changed passed");
  });
});

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  expect(result.status, result.stderr).toBe(0);
}

/** A scratch repo with one commit on `main`, then `file` changed in the work tree. */
function repoWithChange(file: string): string {
  const root = mkdtempSync(join(tmpdir(), "verify-changed-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), "x\n");
  return root;
}

describe("verify-changed.sh", () => {
  it("runs the typecheck, Biome, and related tests for a source change, not the full gate", () => {
    const root = repoWithChange("src/feature.ts");
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("these files need the full gate:");
    expect(result.stdout).toContain("plus the tests related to:\n  src/feature.ts\n");
    expect(result.stdout).toContain("  npx tsc --noEmit\n");
    expect(result.stdout).toContain("  env LINT_CHANGED_BASE=main bash scripts/lint-changed.sh\n");
    expect(result.stdout).toMatch(/^ {2}npx vitest related --run --passWithNoTests src\/feature\.ts /m);
    expect(result.stdout).not.toContain("check-vitest-timeouts");
    expect(result.stdout).toContain("the hosted check must pass npm run verify before merge");
  });

  it("schedules the Vitest timeout check for a test-file change", () => {
    const root = repoWithChange("src/feature.test.ts");
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("  node scripts/check-vitest-timeouts.mjs main\n");
  });

  it("runs neither the typecheck nor Biome for a shell script change", () => {
    const root = repoWithChange("scripts/tool.sh");
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("  bash scripts/lint-security.sh\n");
    expect(result.stdout).not.toContain("tsc --noEmit");
    expect(result.stdout).not.toContain("lint-changed.sh");
    expect(result.stdout).toMatch(/^ {2}npx vitest run /m);
    expect(result.stdout).toContain("the hosted check must pass npm run verify before merge");
  });

  it("schedules Biome for a shipped skill script", () => {
    const root = repoWithChange("skill-plugins/workflow/fixture/scripts/check.mjs");
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("  env LINT_CHANGED_BASE=main bash scripts/lint-changed.sh\n");
    expect(result.stdout).toContain("the hosted check must pass npm run verify before merge");
  });

  it("runs the docs and privacy guards for a task-queue-only change", () => {
    const root = repoWithChange("TASKS.md");
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("  npx vitest run src/docs src/oss\n");
  });

  it("calls a skill, eval, docs, and task-queue diff merge-ready", () => {
    const root = repoWithChange("skill-plugins/workflow/demo/SKILL.md");
    for (const file of ["skill-plugins/workflow/demo/evals/evals.json", "docs/guide.md", "TASKS.md", "README.md"]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), "x\n");
    }
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("merge-ready");
    expect(result.stdout).not.toContain("the hosted check must pass npm run verify before merge");
  });

  it("asks for the full gate before merge when a hook or skill script changes", () => {
    for (const file of ["hooks/checks/demo.sh", "skill-plugins/workflow/demo/scripts/run.sh"]) {
      const root = repoWithChange(file);
      const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout, file).toContain("the hosted check must pass npm run verify before merge");
      expect(result.stdout, file).toContain(file);
      expect(result.stdout, file).not.toContain("merge-ready");
    }
  });

  it("sends a package, TypeScript, or test-setup change to the full gate", () => {
    for (const file of ["package.json", "package-lock.json", "tsconfig.json", "vitest.config.ts", "biome.json"]) {
      const root = repoWithChange(file);
      const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout, file).toContain("these files need the full gate:");
      expect(result.stdout, file).not.toContain("merge-ready");
    }
  });

  it("runs only the tests that read a task-queue and eval diff", () => {
    const root = mkdtempSync(join(tmpdir(), "verify-changed-"));
    roots.push(root);
    // Built from parts, so this file does not match its own fixture lines.
    const tasks = ["TASKS", "md"].join(".");
    const files: Record<string, string> = {
      [tasks]: "# Tasks\n",
      "skill-plugins/workflow/demo/evals/evals.json": "{}\n",
      "src/reader.test.ts": `readFileSync(join(repoRoot, "${tasks}"));\n`,
      "src/fixture.test.ts": `writeFileSync(join(work, "${tasks}"), "");\n`,
      "src/comment.test.ts": `// See ${tasks} \`some-task\`.\n`,
      "src/names-skill.test.ts": 'read(join(root, "skill-plugins/workflow/demo/SKILL.md"));\n',
      "src/skills/scanner.test.ts": 'readdirSync(join(root, "skill-plugins"));\n',
      "src/skills/demo-contract.test.ts": 'join(root, "skill-plugins", "workflow", "demo");\n',
      "src/skills/other-contract.test.ts": 'join(root, "skill-plugins", "workflow", "other");\n',
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    git(root, "init", "-q", "-b", "main");
    git(root, "add", ".");
    git(root, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-q", "-m", "init");
    writeFileSync(join(root, tasks), "# Tasks\n\n- [ ] A task\n");
    writeFileSync(join(root, "skill-plugins/workflow/demo/evals/evals.json"), '{"evals": []}\n');

    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const lines = (result.stdout.split("tests to run:\n")[1] ?? "").split("\n");
    const listed = lines.slice(
      0,
      lines.findIndex((line) => !line.startsWith("  ")),
    );
    for (const t of [
      "src/docs",
      "src/oss",
      "src/reader.test.ts",
      "src/names-skill.test.ts",
      "src/skills/scanner.test.ts",
      "src/skills/demo-contract.test.ts",
    ]) {
      expect(listed, t).toContain(`  ${t}`);
    }
    for (const t of ["src/fixture.test.ts", "src/comment.test.ts", "src/skills/other-contract.test.ts"]) {
      expect(listed, t).not.toContain(`  ${t}`);
    }
    expect(result.stdout).toContain("merge-ready");
  });

  it("runs the skill size checks when only a SKILL.md changes", () => {
    // agent-bloat-lint holds the per-skill size cap (docs/skill-baselines.json);
    // skill-structural holds the hard token cap.
    const root = mkdtempSync(join(tmpdir(), "verify-changed-"));
    roots.push(root);
    mkdirSync(join(root, "src", "skills"), { recursive: true });
    writeFileSync(join(root, "src", "skills", "skill-structural.test.ts"), "checkSkillStructure(dir);\n");
    git(root, "init", "-q", "-b", "main");
    git(root, "add", ".");
    git(root, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-q", "-m", "init");
    mkdirSync(join(root, "skill-plugins", "workflow", "demo"), { recursive: true });
    writeFileSync(join(root, "skill-plugins", "workflow", "demo", "SKILL.md"), "# Demo\n");
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("  src/agent-bloat-lint.test.ts\n");
    expect(result.stdout).toContain("  src/skills/skill-structural.test.ts\n");
    expect(result.stdout).toContain("merge-ready");
  });

  it("runs the rule-template readers when only a templates/rules file changes", () => {
    const root = repoWithChange("templates/rules/demo.mdc");
    const result = spawnSync("bash", [SCRIPT, "main", "--dry-run"], { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const list = readFileSync(SCRIPT, "utf8").match(/^template_rule_readers=\((.*)\)$/m)?.[1] ?? "";
    const readers = list.split(" ").filter(Boolean);
    expect(readers).toContain("src/sync/catalog-template-rules.test.ts");
    for (const t of readers) expect(result.stdout).toContain(`  ${t}\n`);
    expect(result.stdout).toContain("merge-ready");
  });

  it("lists only rule-template reader tests that exist", () => {
    const list = readFileSync(SCRIPT, "utf8").match(/^template_rule_readers=\((.*)\)$/m)?.[1] ?? "";
    for (const t of list.split(" ").filter(Boolean)) {
      expect(existsSync(resolve(import.meta.dirname, "..", t)), t).toBe(true);
    }
  });

  it("lists only skill scanner tests that exist", () => {
    const list = readFileSync(SCRIPT, "utf8").match(/^skill_scanners=\((.*)\)$/m)?.[1] ?? "";
    const scanners = list.split(" ").filter(Boolean);
    expect(scanners.length).toBeGreaterThan(0);
    for (const t of scanners) expect(existsSync(resolve(import.meta.dirname, "..", t)), t).toBe(true);
  });

  it("reports no changes when the tree matches the base", () => {
    const root = mkdtempSync(join(tmpdir(), "verify-changed-"));
    roots.push(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "-c", "user.email=a@example.com", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init");
    const result = spawnSync("bash", [SCRIPT, "main"], { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no changes against main");
  });
});

/** Lines that hand a private pattern to grep as an argument, in any form. */
function argvPatternLines(text: string): string[] {
  return text
    .replaceAll("\\\n", " ")
    .split("\n")
    .filter((line) => {
      const withoutPipes = line.replace(/<\(printf [^)]*\)/g, "");
      return /\bgrep\b.*\$\{?OSS_READINESS_[A-Z_]*PATTERN/.test(withoutPipes);
    });
}

describe("leak check commands", () => {
  const name = "$OSS_READINESS_INTERNAL_PATTERN";

  it.each([
    `grep -icE -- "${name}"`,
    `grep -icE -e "${name}"`,
    `grep --regexp="${name}" file`,
    `grep -E ${name} file`,
    `git grep -e "$\{OSS_READINESS_PRIVATE_EMAIL_PATTERN}"`,
  ])("the check catches %s", (command) => {
    expect(argvPatternLines(command)).toEqual([command]);
  });

  it.each([
    "scripts/verify-changed.sh",
    "templates/scripts/check-diff.sh",
    "docs/editing-rules.md",
    ".github/workflows/oss-readiness.yml",
    "src/skills/run-goal-export-goals.test.ts",
  ])("%s never passes a private pattern as an argument", (file) => {
    const text = readFileSync(resolve(import.meta.dirname, "..", file), "utf8");

    expect(argvPatternLines(text)).toEqual([]);
    expect(text).toContain("-f <(printf");
  });
});

describe("the documented leak check", () => {
  const helper = `bash "${resolve(import.meta.dirname, "../templates/scripts/check-diff.sh")}" origin/main`;
  const guide = readFileSync(resolve(import.meta.dirname, "..", "docs/editing-rules.md"), "utf8");
  const command = guide.match(/bash -c 'source [\s\S]*?'(?: leak-check origin\/main)?/)?.[0] ?? "exit 99";

  function runCheck(base: string, pattern: string, check = command, unstaged?: string) {
    const root = repoWithChange("notes.txt");
    git(root, "add", "--", "notes.txt");
    if (unstaged !== undefined) writeFileSync(join(root, "notes.txt"), unstaged);
    const home = mkdtempSync(join(tmpdir(), "documented-leak-home-"));
    roots.push(home);
    const config = join(home, ".config", "oss-readiness");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "oss-readiness.env"), `OSS_READINESS_INTERNAL_PATTERN='${pattern}'\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.BASH_ENV;
    delete env.ENV;
    return spawnSync("bash", ["-c", check.replace("origin/main", base)], { cwd: root, env, encoding: "utf8" });
  }

  it.each(["^\\+x$", "^-x$"])("detects a staged line removed in the worktree (%s)", (pattern) => {
    const result = runCheck("HEAD", pattern, helper, "");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("1\n");
  });

  it("prints no count if the documented git diff fails", () => {
    const legacy = runCheck("nosuchref", "zzfixtureword", "git diff origin/main | grep -icE zzfixtureword");
    expect(legacy.stderr).toContain("nosuchref");
    expect(legacy.stdout).toBe("0\n");

    const result = runCheck("nosuchref", "zzfixtureword");

    expect(result.stderr).toContain("nosuchref");
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
  });

  it.each([
    ["HEAD", "zzfixtureword", 0, "0\n"],
    ["HEAD", "^\\+x$", 1, "1\n"],
    ["HEAD HEAD", "^\\+x$", 0, "0\n"],
    ["nosuchref", "zzfixtureword", 2, ""],
    ["HEAD", "", 2, ""],
    ["HEAD", "[", 2, ""],
  ] as const)("checks the diff against %s with fixture pattern %s", (base, pattern, status, output) => {
    const result = runCheck(base, pattern, helper);
    expect(result.status).toBe(status);
    expect(result.stdout).toBe(output);
  });

  it.each([
    { pattern: "zzfixtureword", status: 0, output: "0\n" },
    { pattern: "^\\+x$", status: 1, output: "1\n" },
  ])("counts a successful diff with pattern $pattern", ({ pattern, status, output }) => {
    const result = runCheck("HEAD", pattern);

    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout).toBe(output);
  });
});

describe("the private-email step of the OSS readiness workflow", () => {
  const workflow = yaml.load(
    readFileSync(resolve(import.meta.dirname, "..", ".github", "workflows", "oss-readiness.yml"), "utf8"),
  ) as { jobs: Record<string, { steps: { name?: string; run?: string }[] }> };
  const script = Object.values(workflow.jobs)
    .flatMap((job) => job.steps)
    .find((step) => step.name === "Block private emails in branch history")?.run;

  it.each([
    { label: "passes a clean history", pattern: "zzfixturemail", status: 0, output: "" },
    { label: "blocks a matching email", pattern: "a@example", status: 1, output: "Private emails" },
    { label: "blocks on a broken pattern", pattern: "zz(unclosed", status: 1, output: "scan failed" },
  ])("$label", ({ pattern, status, output }) => {
    const env: NodeJS.ProcessEnv = { ...process.env, OSS_READINESS_PRIVATE_EMAIL_PATTERN: pattern };
    delete env.OSS_READINESS_ENV_FILE;

    const cwd = repoWithChange("notes.txt");
    const result = spawnSync("bash", ["-e", "-c", script ?? "exit 99"], {
      cwd,
      env,
      encoding: "utf8",
    });

    expect(result.status, result.stdout + result.stderr).toBe(status);
    expect(result.stdout).toContain(output);
    if (pattern === "a@example") {
      const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
      expect(head.status).toBe(0);
      expect(result.stdout).toContain(head.stdout.trim());
      expect(result.stdout + result.stderr).not.toContain("a@example.com");
    }
  });

  it.each([
    { label: "rejects a configured file with no email pattern", content: "# fixture\n", diagnostic: "pattern" },
    {
      label: "blocks a match in an appended email pattern",
      content:
        'export OSS_READINESS_PRIVATE_EMAIL_PATTERN=fixture-only\nOSS_READINESS_PRIVATE_EMAIL_PATTERN="${OSS_READINESS_PRIVATE_EMAIL_PATTERN:-}|a@example"\n',
      diagnostic: "Private emails",
    },
  ])("$label", ({ content, diagnostic }) => {
    const cwd = repoWithChange("notes.txt");
    const file = join(cwd, "fixture-pattern.env");
    writeFileSync(file, content);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GITHUB_WORKSPACE: resolve(import.meta.dirname, ".."),
      OSS_READINESS_ENV_FILE: file,
    };
    delete env.OSS_READINESS_PRIVATE_EMAIL_PATTERN;
    delete env.BASH_ENV;
    delete env.ENV;
    const result = spawnSync("bash", ["-e", "-c", script ?? "exit 99"], { cwd, env, encoding: "utf8" });

    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stdout + result.stderr).toContain(diagnostic);
    if (diagnostic === "pattern") expect(result.stderr + result.stdout).toContain(file);
  });
});

describe("the leak check of the fast gate", () => {
  /** A repo with one finished change, run through the real script. `pattern` null means no pattern file. */
  function runGate(pattern: string | null, { failDiff = false } = {}) {
    const root = executionRepo();
    writeFileSync(join(root, "TASKS.md"), `${emptyQueue}\n${completeTask}`);
    // Outside the repo: the gate counts every untracked file there as a change.
    const home = mkdtempSync(join(tmpdir(), "verify-changed-home-"));
    roots.push(home);
    if (pattern !== null) {
      mkdirSync(join(home, ".config", "oss-readiness"), { recursive: true });
      writeFileSync(
        join(home, ".config", "oss-readiness", "oss-readiness.env"),
        `OSS_READINESS_INTERNAL_PATTERN='${pattern}'\n`,
      );
    }
    const path = [join(root, ".fixture-bin"), process.env.PATH];
    if (failDiff) {
      // Only `git diff <base>`, the command of the leak check, fails.
      const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
      writeFileSync(
        join(home, "git"),
        `#!/bin/sh\nif [ "$#" = 2 ] && [ "$1" = diff ]; then exit 128; fi\nexec '${realGit}' "$@"\n`,
      );
      chmodSync(join(home, "git"), 0o755);
      path.unshift(home);
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: path.join(":"),
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      LC_ALL: "C",
      FIXTURE_NODE: process.execPath,
      FIXTURE_LINT: join(root, "node_modules/@tasks-md/lint/dist/cli.js"),
    };
    delete env.BASH_ENV;
    delete env.ENV;
    delete env.OSS_READINESS_INTERNAL_PATTERN;

    return spawnSync("bash", [SCRIPT, "HEAD"], { cwd: root, env, encoding: "utf8" });
  }

  it.each([
    { label: "passes with a pattern that matches nothing", pattern: "zzfixtureword", status: 0 },
    { label: "blocks on a broken pattern", pattern: "zz(unclosed", status: 1 },
  ])("$label", ({ pattern, status }) => {
    const result = runGate(pattern);

    expect(result.status, result.stdout + result.stderr).toBe(status);
    expect(result.stdout).toContain("leak check:");
    expect(result.stdout.includes("verify:changed: merge-ready")).toBe(status === 0);
  });

  it("stops when the diff it must scan fails", () => {
    const result = runGate("zzfixtureword", { failDiff: true });

    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("leak check: could not run, git diff failed");
    expect(result.stdout).not.toContain("match(es)");
    expect(result.stdout).not.toContain("merge-ready");
  });

  it("says that it skipped the check when there is no pattern file, and still passes", () => {
    const result = runGate(null);

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("leak check: skipped, no local pattern file");
  });
});

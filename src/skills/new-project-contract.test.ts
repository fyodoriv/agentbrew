import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import yaml from "js-yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it, type RunnerTask } from "vitest";

const skillRoot = join(process.cwd(), "skill-plugins", "workflow", "new-project");
const scaffold = join(skillRoot, "scripts", "scaffold.sh");
const checkSetup = join(skillRoot, "scripts", "check-setup.sh");
// uv keeps its cache and Pythons under HOME, which is a new scratch dir for each test file
// (vitest.isolated-home.ts), so each run downloaded Python and Copier again. Keep them in
// node_modules/.cache, next to the vitest cache, where the next run finds them.
const uvDir = join(process.cwd(), "node_modules", ".cache", "uv");
// Every scaffold renders through Copier, from PATH or through uvx.
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(uvDir, "cache"),
  UV_PYTHON_INSTALL_DIR: process.env.UV_PYTHON_INSTALL_DIR ?? join(uvDir, "python"),
};
// The gate's own NO_CACHE=1 run must not leak into the cache test below.
delete env.NO_CACHE;
const gitEnv = {
  ...env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
// Copier runs from PATH or through uvx (which may need the network once).
const copierCmd = ["copier", "uvx copier@9.19.1"].find(
  (cmd) => spawnSync("bash", ["-c", `${cmd} --version`], { env: gitEnv, encoding: "utf-8" }).status === 0,
);
const profiles = [
  { profile: "tool", stack: "ts" },
  { profile: "assistant", stack: "python" },
  { profile: "side-project", stack: "rust" },
] as const;
const required = [
  "vision",
  "metrics",
  "observability",
  "user-stories",
  "setup",
  "e2e",
  "self-improving",
  "tasks",
  "checkup",
  "caching",
];
// The shared setup holds every real scaffold of the file, so it gets the time a loaded machine needs.
const SETUP_TIMEOUT = 300_000;
// One child process (and its children) is killed after this, before a hook times out.
const CHILD_TIMEOUT = 240_000;

// Scaffolds that beforeAll builds once and then makes read-only. A test that changes files
// works on a copy from fresh().
const sharedScaffolds: { name: string; profile: string; stack: string }[] = [
  ...profiles.map(({ profile, stack }) => ({ name: profile, profile, stack })),
  { name: "tool-none", profile: "tool", stack: "none" },
  { name: "side-project-none", profile: "side-project", stack: "none" },
];
// check-setup.sh runs on the shared scaffolds, once each: [scaffold name, profile, flags].
const sharedScoreRuns: [string, string, string[]][] = [
  ...profiles.flatMap(({ profile }): [string, string, string[]][] => [
    [profile, profile, []],
    [profile, profile, ["--strict"]],
  ]),
  ["side-project-none", "side-project", []],
];

type Run = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };
type TemplateUpdate = { repo: string; out: string; answers: string; update: Run };
// Each part keeps its own error, so one failed scaffold fails only the tests that use it.
type Outcome<T> = { value: T } | { error: unknown };
type CopierResults = { upgrade: Outcome<TemplateUpdate> };

let scratch = "";
const sharedErrors = new Map<string, unknown>();
const sharedScores = new Map<string, Outcome<Run>>();
// beforeAll's work. afterAll waits for it before it deletes the scratch dir.
let sharedWork: Promise<void> | undefined;
// Selected Copier fixture work belongs to this file run and settles in beforeAll.
// It captures errors instead of rejecting; ordinary checks get no competing fixture processes.
let copierWork: Promise<CopierResults> | undefined;
const COPIER_SUITE = "with Copier (skips when neither copier nor uvx copier@9.19.1 runs)";

function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

function unwrap<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

/** Kills a process and all its descendants (bash may have started uvx and python). */
function killTree(pid: number) {
  const kids = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf-8" }).stdout ?? "";
  for (const kid of kids.split("\n").filter(Boolean)) killTree(Number(kid));
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It already ended.
  }
}

/** Like spawnSync, but the event loop keeps running, so the other scaffolds go on meanwhile. */
function spawnAsync(cmd: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    child.on("error", reject);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
    // A hung child is killed with all it started, and its pipes are closed, so "close" always comes.
    const timer = setTimeout(() => {
      // Only while it runs: after it exits, its pid may already belong to another process.
      if (child.pid && child.exitCode === null && child.signalCode === null) killTree(child.pid);
      child.stdout.destroy();
      child.stderr.destroy();
    }, CHILD_TIMEOUT);
    timer.unref();
  });
}

/** Like execFileSync: the output, or an error when the command fails. */
async function execAsync(cmd: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }) {
  const run = await spawnAsync(cmd, args, options);
  if (run.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited ${run.status ?? run.signal}\n${run.stdout}${run.stderr}`);
  }
  return run.stdout;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf-8" });
}

/** A shared scaffold. Throws its scaffold's error when that run failed. */
function sharedDir(name: string) {
  if (sharedErrors.has(name)) throw sharedErrors.get(name);
  return join(scratch, "shared", name);
}

/** A writable copy of a shared scaffold, for a test that changes files. */
function fresh(name: string, copy: string) {
  const dir = join(scratch, copy);
  cpSync(sharedDir(name), dir, { recursive: true, verbatimSymlinks: true });
  execFileSync("chmod", ["-R", "u+w", dir]);
  return dir;
}

function parseScore(run: Run) {
  const match = /score: (\d+)\/(\d+)/.exec(run.stdout);
  expect(match, run.stdout + run.stderr).not.toBeNull();
  return { status: run.status, pass: Number(match?.[1]), total: Number(match?.[2]), out: run.stdout };
}

function score(dir: string, profile: string, ...flags: string[]) {
  return parseScore(
    spawnSync("/bin/bash", [checkSetup, dir, "--profile", profile, ...flags], { encoding: "utf-8", env }),
  );
}

/** The beforeAll score of a shared scaffold. */
function sharedScore(name: string, ...flags: string[]) {
  const key = [name, ...flags].join(" ");
  const run = sharedScores.get(key);
  if (!run) throw sharedErrors.get(name) ?? new Error(`no shared score for ${key}`);
  return parseScore(unwrap(run));
}

function scaffoldArgs(dir: string, profile: string, stack: string) {
  return [scaffold, dir, "--profile", profile, "--name", `demo-${profile}`, "--stack", stack];
}

function scaffoldInto(dir: string, profile: string, stack: string) {
  return execFileSync("/bin/bash", scaffoldArgs(dir, profile, stack), { encoding: "utf-8", env });
}

/** An older repo, scaffolded from a versioned template, with its own edit; then `copier update` to the template's fix. */
async function templateUpdate(): Promise<TemplateUpdate> {
  // A versioned template: the skill files in their own git repo.
  const tpl = join(scratch, "template-repo");
  for (const part of ["copier.yml", "templates", "scripts"]) {
    cpSync(join(skillRoot, part), join(tpl, part), { recursive: true, verbatimSymlinks: true });
  }
  git(tpl, "init", "-q", "-b", "main");
  git(tpl, "add", "-A");
  git(tpl, "commit", "-qm", "template v1");

  const repo = join(scratch, "updated");
  const out = await execAsync(
    "/bin/bash",
    [join(tpl, "scripts", "scaffold.sh"), repo, "--profile", "tool", "--name", "u", "--stack", "ts"],
    { env: gitEnv },
  );
  const answersFile = join(repo, ".copier-answers.yml");
  const answers = existsSync(answersFile) ? readFileSync(answersFile, "utf-8") : "";
  appendFileSync(join(repo, "README.md"), "Local note kept by the repo.\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "scaffold plus a local edit");

  appendFileSync(join(tpl, "templates", "docs", "learnings.md"), "- Template fix line from v2.\n");
  git(tpl, "commit", "-qam", "template v2");

  const update = await spawnAsync("bash", ["-c", `${copierCmd} update --defaults --quiet --vcs-ref HEAD`], {
    cwd: repo,
    env: gitEnv,
  });
  return { repo, out, answers, update };
}

/** The template update is the longest chain, so it starts at once. */
async function copierResults(): Promise<CopierResults> {
  return { upgrade: await settle(templateUpdate()) };
}

/** Builds and scores the shared scaffolds. Never rejects: errors stay with the scaffold or score they belong to. */
async function buildShared() {
  mkdirSync(join(scratch, "shared"), { recursive: true });
  await Promise.all(
    sharedScaffolds.map(async ({ name, profile, stack }) => {
      const dir = join(scratch, "shared", name);
      const built = await settle(execAsync("/bin/bash", scaffoldArgs(dir, profile, stack), { env }));
      if ("error" in built) sharedErrors.set(name, built.error);
    }),
  );
  await Promise.all(
    sharedScoreRuns
      .filter(([name]) => !sharedErrors.has(name))
      .map(async ([name, profile, flags]) => {
        const args = [checkSetup, sharedDir(name), "--profile", profile, ...flags];
        sharedScores.set([name, ...flags].join(" "), await settle(spawnAsync("/bin/bash", args, { env })));
      }),
  );
}

/** True when this run has a test in the suite `name`: a -t filter can skip them all. */
function runsSuite(task: RunnerTask, name: string, inside = false): boolean {
  const within = inside || task.name === name;
  if (task.type === "test") return within && task.mode === "run";
  return task.tasks.some((child) => runsSuite(child, name, within));
}

// biome-ignore lint/correctness/noEmptyPattern: vitest passes the file suite only after a destructured context.
beforeAll(async ({}, file) => {
  scratch = mkdtempSync(join(tmpdir(), "new-project-"));
  sharedWork = buildShared();
  if (copierCmd && runsSuite(file, COPIER_SUITE)) copierWork = copierResults();
  await sharedWork;
  await copierWork;
  // Read-only: a test that writes to a shared scaffold fails, instead of breaking the tests after it.
  execFileSync("chmod", ["-R", "a-w", join(scratch, "shared")]);
}, SETUP_TIMEOUT);

// Selected Copier fixtures settle in setup. Keep an I/O poll between synchronous tests;
// two setImmediate turns always include one I/O poll.
afterEach(() => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve))));

afterAll(async () => {
  await Promise.allSettled([sharedWork, copierWork]);
  if (!scratch) return;
  try {
    execFileSync("chmod", ["-R", "u+w", scratch]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, SETUP_TIMEOUT);

describe("new-project skill", () => {
  it("settles selected Copier fixtures before synchronous checks", async () => {
    if (!copierWork) return;
    const pending = Symbol("pending fixture preparation");
    const result = await Promise.race([copierWork, Promise.resolve(pending)]);
    expect(result).not.toBe(pending);
  });

  it.each(profiles)("scaffolds a $profile repo that scores 100%", ({ profile }) => {
    const dir = sharedDir(profile);
    const result = sharedScore(profile);
    expect(result.out).not.toContain("FAIL");
    expect(result.status).toBe(0);
    expect(readlinkSync(join(dir, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf-8")).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  it("fails an app whose checkup does not list open PRs and branches first", () => {
    const dir = fresh("side-project-none", "no-open-work");
    const label = "FAIL [checkup] scripts/checkup.sh lists open PRs and branches first";
    expect(sharedScore("side-project-none").out).not.toContain(label);
    writeFileSync(join(dir, "scripts", "checkup.sh"), "#!/usr/bin/env bash\nscripts/doctor.sh\n");
    const result = score(dir, "side-project");
    expect(result.out).toContain(label);
    expect(result.status).toBe(1);
  });

  it.each(profiles)("strict mode fails a fresh $profile scaffold until FILL: markers are replaced", ({ profile }) => {
    expect(sharedScore(profile, "--strict").status).toBe(1);
    const dir = fresh(profile, `filled-${profile}`);
    execFileSync("bash", ["-c", "grep -rIlw 'FILL' --exclude-dir=.git . | xargs perl -pi -e 's/\\bFILL\\b/Filled/g'"], {
      cwd: dir,
    });
    expect(score(dir, profile, "--strict").status).toBe(0);
  });

  it.each(profiles)("enforces every required area for $profile", ({ profile }) => {
    const areas = /areas: (.*)/.exec(sharedScore(profile).out)?.[1].trim().split(" ") ?? [];
    for (const area of required) expect(areas, area).toContain(area);
  });

  it("runs the one-line setup, e2e, docs check, and speed report in a fresh scaffold", () => {
    const dir = fresh("side-project-none", "run");
    const run = (script: string) =>
      execFileSync("bash", [join(dir, "scripts", script)], { cwd: dir, encoding: "utf-8", env });
    expect(run("setup.sh")).toContain("doctor: all checks passed");
    expect(run("e2e.sh")).toContain("ok US-01 setup");
    expect(run("check-docs.sh")).toContain("docs match the code");
    writeFileSync(
      join(dir, ".metrics", "events.jsonl"),
      '{"ts":"t","event":"check.step","name":"unit","seconds":3,"ok":true}\n',
    );
    expect(run("metrics.sh")).toMatch(/unit\s+1\s+3\.0/);
  });

  it("checks the pinned Node version and the native launcher before later pre-commit checks", () => {
    const dir = fresh("tool-none", "pre-commit-toolchain");
    const bin = join(dir, "fixture-bin");
    const marker = join(dir, "hook-calls");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    for (const [file, label] of [
      [join(bin, "gitleaks"), "secret"],
      [join(dir, "scripts", "check-docs.sh"), "docs"],
    ]) {
      writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' ${label} >> "$HOOK_CALLS"\n`, { mode: 0o755 });
    }
    const hookEnv = {
      HOME: dir,
      PATH: `${bin}:/usr/bin:/bin`,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      HOOK_CALLS: marker,
    };
    execFileSync("git", ["init", "--quiet", "--template="], { cwd: dir, env: hookEnv });
    const config = yaml.load(readFileSync(join(dir, "lefthook.yml"), "utf8"));
    expect(config).toMatchObject({
      "pre-commit": { piped: true, commands: { toolchain: { priority: 1, run: "scripts/check-toolchain.sh" } } },
    });
    const run = () => spawnSync("/bin/bash", ["hooks/pre-commit"], { cwd: dir, env: hookEnv, encoding: "utf8" });
    writeFileSync(join(dir, "package.json"), '{"devDependencies":{"@biomejs/biome":"0.0.0"}}');
    writeFileSync(join(dir, ".node-version"), "0.0.0\n");
    const wrong = run();
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toMatch(/^toolchain: .+\.node-version[^\n]*\n$/);
    expect(existsSync(marker)).toBe(false);
    writeFileSync(join(dir, ".node-version"), `${process.versions.node}\n`);
    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/^toolchain: biome cannot start[^\n]*\n$/);
    expect(existsSync(marker)).toBe(false);
    const nativeBin = join(dir, "node_modules", ".bin");
    mkdirSync(nativeBin, { recursive: true });
    writeFileSync(join(nativeBin, "biome"), '#!/bin/sh\nprintf "native\\n" >> "$HOOK_CALLS"\n', { mode: 0o755 });
    expect(run().status).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("native\nsecret\ndocs\n");
    unlinkSync(marker);
    writeFileSync(join(bin, "lefthook"), '#!/bin/sh\nprintf "opaque native failure\\n" >&2\nexit 17\n', {
      mode: 0o755,
    });
    const brokenDispatcher = run();
    expect(brokenDispatcher.status).toBe(1);
    expect(brokenDispatcher.stderr).toMatch(/^toolchain: lefthook cannot start[^\n]*\n$/);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps check-docs and e2e right with prose, helpers, and required env keys", () => {
    const dir = fresh("tool-none", "edge");
    const stories = join(dir, "docs", "user-stories.md");
    writeFileSync(stories, `${readFileSync(stories, "utf-8")}\nSee tests/e2e/us-01-setup.sh.\n`);
    mkdirSync(join(dir, "tests", "e2e", "fixtures"), { recursive: true });
    writeFileSync(join(dir, "tests", "e2e", "lib.sh"), "exit 1\n");
    writeFileSync(join(dir, ".env.example"), "API_KEY=  # required\n");
    const run = (script: string) =>
      execFileSync("/bin/bash", [join(dir, "scripts", script)], { cwd: dir, encoding: "utf-8", env });
    expect(run("check-docs.sh")).toContain("docs match the code");
    expect(run("e2e.sh")).toContain("e2e: 1 file(s) passed");
  });

  it("copies the repo for the e2e setup story when tar leaves padding unread (macOS bsdtar)", () => {
    const dir = fresh("tool-none", "tar-padding");
    const bin = mkdtempSync(join(tmpdir(), "tar-shim-"));
    const realTar = execFileSync("sh", ["-c", "command -v tar"], { encoding: "utf-8" }).trim();
    // The writer adds padding past the end-of-archive marker, which the reader never reads,
    // as macOS bsdtar does. Without a drain, the writer fails and pipefail fails the copy.
    writeFileSync(
      join(bin, "tar"),
      `#!/bin/sh\ncase " $* " in\n  *" -cf - "*) "${realTar}" "$@" && head -c 1048576 /dev/zero ;;\n  *) exec "${realTar}" "$@" ;;\nesac\n`,
      { mode: 0o755 },
    );
    const shimEnv: NodeJS.ProcessEnv = { ...env, PATH: `${bin}:${env.PATH}` };
    delete shimEnv.BASH_ENV;
    delete shimEnv.ENV;
    const result = spawnSync("/bin/bash", [join(dir, "tests", "e2e", "us-01-setup.sh")], {
      cwd: dir,
      encoding: "utf-8",
      env: shimEnv,
    });
    rmSync(bin, { recursive: true, force: true });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("ok US-01 setup");
  });

  it("passes the setup story when the doctor line is followed by more than a pipe buffer", () => {
    // `echo "$out" | grep -q` under pipefail breaks the pipe once grep matches, so a healthy
    // setup could report FAIL. A 1 MiB tail makes that race lose every time.
    const runStory = (name: string, setup: string) => {
      const dir = fresh("tool-none", name);
      writeFileSync(join(dir, "scripts", "setup.sh"), setup, { mode: 0o755 });
      return spawnSync("/bin/bash", [join(dir, "tests", "e2e", "us-01-setup.sh")], {
        cwd: dir,
        encoding: "utf-8",
        env,
        // The failing story echoes the whole 1 MiB capture, which fills the default buffer.
        maxBuffer: 16 * 1024 * 1024,
      });
    };
    const tail = "head -c 1048576 /dev/zero | tr '\\0' 'x'; echo";
    const healthy = runStory(
      "setup-large-output",
      `#!/bin/bash\nmkdir -p .metrics\necho "doctor: all checks passed"\n${tail}\n`,
    );
    expect(healthy.status, healthy.stdout + healthy.stderr).toBe(0);
    expect(healthy.stdout).toContain("ok US-01 setup");
    const unhealthy = runStory("setup-large-output-fail", `#!/bin/bash\nmkdir -p .metrics\n${tail}\n`);
    expect(unhealthy.status).toBe(1);
    expect(unhealthy.stdout).toContain("FAIL: setup did not end healthy");
  });

  it("fails check-docs when a story test does not name its story id", () => {
    const dir = fresh("tool-none", "story-id");
    const test = join(dir, "tests", "e2e", "us-01-setup.sh");
    writeFileSync(test, readFileSync(test, "utf-8").replaceAll("US-01", "story one"));
    const result = spawnSync("/bin/bash", [join(dir, "scripts", "check-docs.sh")], {
      cwd: dir,
      encoding: "utf-8",
      env,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("does not name its story US-01");
  });

  it("fails the fast gate when AGENTS.md reaches 10000 bytes", () => {
    const dir = fresh("tool-none", "agents-size");
    const agents = join(dir, "AGENTS.md");
    writeFileSync(agents, `${readFileSync(agents, "utf-8")}\n${"x".repeat(11_000)}\n`);
    const result = spawnSync("/bin/bash", [join(dir, "scripts", "check.sh"), "fast"], {
      cwd: dir,
      encoding: "utf-8",
      env: { ...env, CHECK_OFFLINE: "1" },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/check-docs: AGENTS\.md is \d+ bytes; keep it under 10000/);
  });

  it("checks actual scaffold docs filenames when opted in", () => {
    const dir = fresh("tool-none", "filename-case");
    const check = (enabled: string, extra: Record<string, string> = {}) =>
      spawnSync("/bin/bash", [join(dir, "scripts", "check.sh"), "fast"], {
        cwd: dir,
        encoding: "utf-8",
        env: { ...env, CHECK_OFFLINE: "1", CHECK_FILENAME_CASE: enabled, ...extra },
      });

    const clean = check("1");
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain("filename-case: docs filenames passed.");
    const repeated = check("1");
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(repeated.stdout).toContain("filename-case: docs filenames passed.");
    expect(repeated.stdout).not.toContain("filename-case cached");

    const index = join(dir, "docs", "README.md");
    writeFileSync(join(dir, "docs", "Getting-Started.md"), "# Getting started\n");
    writeFileSync(index, "\n[Getting started](Getting-Started.md)\n", { flag: "a" });
    const disabled = check("0");
    expect(disabled.status, disabled.stderr).toBe(0);
    expect(disabled.stdout).not.toContain("filename-case");

    const enabled = check("1");
    expect(enabled.status).toBe(1);
    expect(enabled.stderr).toContain("docs/Getting-Started.md needs a lowercase kebab-case Markdown filename");
    const ordinary = join(dir, "docs", "getting-started.md");
    renameSync(join(dir, "docs", "Getting-Started.md"), ordinary);
    writeFileSync(index, readFileSync(index, "utf-8").replace("Getting-Started.md", "getting-started.md"));
    git(dir, "add", "-A");
    const corrected = check("1");
    expect(corrected.status, corrected.stderr).toBe(0);

    const renamedPath = join(dir, "docs", "getting-started.MD");
    const tempPath = join(dir, "docs", "getting-started.rename");
    renameSync(ordinary, tempPath);
    renameSync(tempPath, renamedPath);
    const renamed = check("1");
    expect(renamed.status).toBe(1);
    expect(renamed.stderr).toContain("docs/getting-started.MD needs a lowercase kebab-case Markdown filename");

    const bashEnv = join(scratch, "case-insensitive-bash");
    writeFileSync(bashEnv, "shopt -s nocasematch\n");
    const insensitive = check("1", { BASH_ENV: bashEnv });
    expect(insensitive.status).toBe(1);
    expect(insensitive.stderr).toContain("docs/getting-started.MD needs a lowercase kebab-case Markdown filename");
  });

  it("checks source imports and placement in a real TypeScript scaffold when opted in", () => {
    const dir = fresh("tool", "unit-test-layout");
    const deps = join(dir, "node_modules");
    mkdirSync(deps, { recursive: true });
    symlinkSync(join(process.cwd(), "node_modules", "typescript"), join(deps, "typescript"), "junction");
    const fixtureBin = join(dir, "fixture-bin");
    mkdirSync(fixtureBin);
    // The generated gate still runs its real layout checks. Package scripts
    // are tested separately and need not start npm for each file layout.
    writeFileSync(
      join(fixtureBin, "npm"),
      '#!/bin/sh\ncase "$*" in "run --if-present lint"|"run --if-present typecheck"|test) exit 0 ;; *) exit 64 ;; esac\n',
      { mode: 0o755 },
    );
    const check = (orphan: string, placement: string, filename = "") =>
      spawnSync("/bin/bash", [join(dir, "scripts", "check.sh"), "fast"], {
        cwd: dir,
        encoding: "utf-8",
        env: {
          ...env,
          PATH: `${fixtureBin}${delimiter}${env.PATH}`,
          NO_CACHE: "1",
          CHECK_OFFLINE: "1",
          CHECK_ORPHAN_TESTS: orphan,
          CHECK_TEST_PLACEMENT: placement,
          CHECK_FILENAME_CASE: filename,
        },
      });
    const empty = check("1", "1", "1");
    expect(empty.status, empty.stdout + empty.stderr).toBe(0);
    expect(empty.stdout).toContain("filename-case: docs filenames passed.");
    expect(empty.stdout).toContain("orphan-test: unit test imports passed.");
    expect(empty.stdout).toContain("test-placement: unit tests are next to their source.");

    const testsTree = join(dir, "tests");
    const linkedTree = join(scratch, "linked-test-tree");
    renameSync(testsTree, linkedTree);
    mkdirSync(join(linkedTree, "unit"), { recursive: true });
    const linkedTest = join(linkedTree, "unit", "ignored.test.ts");
    writeFileSync(linkedTest, 'import "./intentionally-missing.js";\n');
    symlinkSync(linkedTree, testsTree, "junction");
    git(dir, "add", "--", "tests");
    const linked = check("1", "1");
    expect(linked.status, linked.stdout + linked.stderr).toBe(0);
    unlinkSync(testsTree);
    unlinkSync(linkedTest);
    renameSync(linkedTree, testsTree);
    git(dir, "add", "--", "tests");

    const nonUnit = [join(dir, "src", "integration"), join(dir, "test", "e2e"), join(dir, "tests", "unit", "fixtures")];
    for (const folder of nonUnit) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "expected-noise.test.ts"), 'import "./intentionally-missing.js";\n');
    }
    const src = join(dir, "src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "format.ts"), "export const format = () => 'ok';\n");
    const unit = join(src, "format.test.ts");
    writeFileSync(unit, 'import { format } from "./format.js";\nvoid format;\n');
    const clean = check("1", "1", "1");
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);

    writeFileSync(unit, 'import { format } from "./missing.js";\nvoid format;\n');
    const orphan = check("1", "0");
    expect(orphan.status).toBe(1);
    expect(orphan.stderr).toContain("orphan-test: src/format.test.ts imports missing file ./missing.js.");
    writeFileSync(unit, 'import "node:assert";\n');
    const noSource = check("1", "0");
    expect(noSource.status).toBe(1);
    expect(noSource.stderr).toContain("needs a relative import from src/.");

    const centralized = join(dir, "tests", "unit");
    mkdirSync(centralized, { recursive: true });
    renameSync(unit, join(centralized, "format.test.ts"));
    writeFileSync(join(centralized, "format.test.ts"), 'import { format } from "../../src/format.js";\nvoid format;\n');
    const misplaced = check("1", "1");
    expect(misplaced.status).toBe(1);
    expect(misplaced.stdout).toContain("orphan-test: unit test imports passed.");
    expect(misplaced.stderr).toContain("test-placement: tests/unit/format.test.ts needs to sit next to");

    const defaults = check("", "");
    expect(defaults.status, defaults.stderr).toBe(0);
    expect(defaults.stdout).not.toMatch(/orphan-test|test-placement/);
  });

  it("requires a tracking comment for explicit source stubs when opted in", () => {
    const dir = fresh("tool", "fake-markers");
    const deps = join(dir, "node_modules");
    mkdirSync(deps, { recursive: true });
    symlinkSync(join(process.cwd(), "node_modules", "typescript"), join(deps, "typescript"), "junction");
    const check = (enabled: string) =>
      spawnSync("/bin/bash", [join(dir, "scripts", "check.sh"), "fast"], {
        cwd: dir,
        encoding: "utf-8",
        env: { ...env, CHECK_OFFLINE: "1", CHECK_FAKE_MARKERS: enabled },
      });
    const empty = check("1");
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toContain("fake-marker: source markers passed.");

    const src = join(dir, "src");
    mkdirSync(join(src, "__tests__"), { recursive: true });
    writeFileSync(join(src, "__tests__", "support.ts"), "export const mockCatalog = () => [];\n");
    writeFileSync(join(src, "catalog.fixture.ts"), "export const mockCatalog = () => [];\n");
    writeFileSync(join(src, "catalog.test.ts"), "export const mockCatalog = () => [];\n");
    const nameStub = "export const fakeCatalog = () => [];\n";
    const throwStub = 'export function catalog() { throw new Error("Not implemented yet"); }\n';
    const file = join(src, "catalog.ts");
    writeFileSync(file, nameStub + throwStub);
    const missing = check("1");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("fake-marker: src/catalog.ts:1 needs an adjacent");
    expect(missing.stderr).toContain("fake-marker: src/catalog.ts:2 needs an adjacent");
    expect(missing.stderr).not.toMatch(/catalog\.test|catalog\.fixture|support\.ts/);

    const disabled = check("0");
    expect(disabled.status, disabled.stderr).toBe(0);
    expect(disabled.stdout).not.toContain("fake-marker");

    writeFileSync(file, `// FAKE: missing the tracking task\n${nameStub}`);
    const incomplete = check("1");
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain("fake-marker: src/catalog.ts:2 needs an adjacent");

    writeFileSync(
      file,
      [
        "// FAKE: stands in for the inventory - tracked at connect-catalog\n",
        nameStub,
        "// FAKE: tracks the missing adapter - tracked at connect-catalog\n",
        throwStub,
        "export const catalogRevision = () => 1;\n",
      ].join(""),
    );
    const fixed = check("1");
    expect(fixed.status, fixed.stderr).toBe(0);
    expect(fixed.stdout).toContain("fake-marker: source markers passed.");

    writeFileSync(
      file,
      [
        "export const fakeNamed = function realName() { return []; };",
        "export const fakeWrapped = (() => []);",
        "export const adapter = { fakeProperty: function realName() { return []; } };",
        "export class Catalog { fakeField = () => []; }",
        "export const",
        "// FAKE: replaces the first test adapter - tracked at connect-catalog",
        "fakeFirst = () => [],",
        "fakeSecond = () => [];",
      ].join("\n"),
    );
    const wrapped = check("1");
    expect(wrapped.status).toBe(1);
    const locations = wrapped.stderr.match(/src\/catalog\.ts:\d+/gu);
    expect(locations).toEqual([
      "src/catalog.ts:1",
      "src/catalog.ts:2",
      "src/catalog.ts:3",
      "src/catalog.ts:4",
      "src/catalog.ts:8",
    ]);
  });

  it("lets an existing repo map an area to its own files or waive it with a reason", () => {
    const dir = fresh("tool-none", "mapped");
    renameSync(join(dir, "docs", "VISION.md"), join(dir, "VISION.md"));
    expect(score(dir, "tool").status).toBe(1);
    mkdirSync(join(dir, ".agents"), { recursive: true });
    writeFileSync(
      join(dir, ".agents", "requirements.yaml"),
      "map.vision: VISION.md\nwaive.e2e: spec-only repo; the CLI package owns the e2e\n",
    );
    const mapped = score(dir, "tool");
    expect(mapped.status).toBe(0);
    expect(mapped.out).toContain("PASS [vision] mapped to VISION.md");
    expect(mapped.out).toContain("WAIVED [e2e]");
    expect(mapped.out).toContain("waived: 1");
    writeFileSync(join(dir, ".agents", "requirements.yaml"), "map.vision: MISSING.md\n");
    expect(score(dir, "tool").out).toContain("FAIL [vision] mapped to MISSING.md");
  });

  it("runs the fast gate without caching unknown links and nested checkouts", () => {
    const dir = fresh("tool-none", "cache-special-files");
    const check = () =>
      spawnSync("/bin/bash", [join(dir, "scripts", "check.sh"), "fast"], {
        cwd: dir,
        encoding: "utf-8",
        env: { ...env, CHECK_OFFLINE: "1" },
      });
    expect(check().status).toBe(0);
    expect(check().stdout).toContain("docs cached (inputs unchanged)");

    const external = join(scratch, "cache-external-tree");
    mkdirSync(external);
    const link = join(dir, "linked");
    symlinkSync(external, link, "junction");
    const expectFullCheck = () => {
      const result = check();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("cache unavailable. Running every check.");
      expect(result.stdout).toContain("check-docs: docs match the code");
      expect(result.stdout).not.toContain("docs cached");
    };
    expectFullCheck();
    unlinkSync(link);
    symlinkSync(join(scratch, "not-present"), link, "junction");
    expectFullCheck();
    unlinkSync(link);

    const alias = join(dir, "CLAUDE.md");
    unlinkSync(alias);
    symlinkSync("AGENTS.md\n", alias);
    expectFullCheck();
    unlinkSync(alias);
    symlinkSync("AGENTS.md", alias);
    git(dir, "add", "--", "AGENTS.md");
    git(dir, "update-index", "--assume-unchanged", "AGENTS.md");
    expect(check().status).toBe(0);
    expect(check().stdout).toContain("docs cached (inputs unchanged)");
    appendFileSync(join(dir, "AGENTS.md"), "\nA changed guide.\n");
    expect(git(dir, "diff", "--name-only", "--", "AGENTS.md")).toBe("");
    expect(check().stdout).toContain("check-docs: docs match the code");

    const ordinary = join(dir, "-");
    writeFileSync(ordinary, "first\n");
    expect(check().stdout).toContain("check-docs: docs match the code");
    expect(check().stdout).toContain("docs cached (inputs unchanged)");
    writeFileSync(ordinary, "changed\n");
    expect(check().stdout).toContain("check-docs: docs match the code");

    const nested = join(dir, "nested-checkout");
    mkdirSync(nested);
    git(nested, "init", "-q");
    writeFileSync(join(nested, "input.txt"), "untracked nested input\n");
    expectFullCheck();
  });

  it("runs Rust lint and tests even after JavaScript passes with identical inputs", () => {
    const dir = fresh("tool-none", "mixed");
    writeFileSync(join(dir, "package.json"), "{}\n");
    writeFileSync(join(dir, "Cargo.toml"), "");
    writeFileSync(join(dir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(dir, "cargo"), '#!/bin/sh\necho "cargo $1"\n[ "$1" != test ]\n', { mode: 0o755 });
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
    const run = spawnSync("/bin/bash", ["scripts/check.sh", "fast"], {
      cwd: dir,
      encoding: "utf-8",
      env: { ...gitEnv, CHECK_OFFLINE: "1", PATH: `${dir}:${env.PATH}`, BASH_ENV: undefined, ENV: undefined },
    });
    expect(run.stdout, run.stderr).toContain("cargo clippy");
    expect(run.stdout).toContain("cargo test");
    expect(run.status).toBe(1);
  });

  it("caches gate steps by input hash and re-runs them after any change", () => {
    const dir = fresh("tool-none", "cached");
    const gitEnv = { ...env, CHECK_OFFLINE: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com" };
    execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
    const check = (extra: Record<string, string> = {}) =>
      execFileSync("/bin/bash", [join(dir, "scripts", "check.sh"), "fast"], {
        cwd: dir,
        encoding: "utf-8",
        env: { ...gitEnv, ...extra },
      });
    expect(check()).not.toContain("cached");
    expect(check()).toContain("docs cached (inputs unchanged)");
    writeFileSync(join(dir, "docs", "decisions", "0002-note.md"), "a change\n");
    expect(check()).not.toContain("cached");
    expect(check({ NO_CACHE: "1" })).not.toContain("cached");
    expect(readFileSync(join(dir, ".metrics", "events.jsonl"), "utf-8")).toContain('"cached":true');
  });

  it("says when the monthly audit is due and records a run", () => {
    const repo = join(scratch, "audited");
    mkdirSync(repo, { recursive: true });
    const stateEnv = { ...env, XDG_STATE_HOME: join(scratch, "state") };
    const due = (...flags: string[]) =>
      spawnSync("/bin/bash", [join(skillRoot, "scripts", "audit-due.sh"), repo, ...flags], {
        encoding: "utf-8",
        env: stateEnv,
      });
    expect(due().stdout).toContain("due (never run)");
    expect(due("--record").status).toBe(0);
    const after = due();
    expect(after.status).toBe(1);
    expect(after.stdout).toContain("not due");
    expect(due("--days", "0").status).toBe(0);
  });

  it("records an audit run in a linked worktree under the repo's name, not the worktree's", () => {
    const repo = join(scratch, "main-repo");
    const tree = join(scratch, "checkup-20261018");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf-8", env });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
    expect(git("worktree", "add", "-q", tree).status).toBe(0);
    const stateEnv = { ...env, XDG_STATE_HOME: join(scratch, "state-worktree") };
    const run = (dir: string, ...flags: string[]) =>
      spawnSync("/bin/bash", [join(skillRoot, "scripts", "audit-due.sh"), dir, ...flags], {
        encoding: "utf-8",
        env: stateEnv,
      });
    expect(run(tree, "--record").stdout).toContain("main-repo.last");
    expect(run(repo).stdout).toContain("not due");
  });

  it("tracks every template file in git, so a global gitignore cannot drop one", () => {
    const onDisk = execFileSync("find", [join(skillRoot, "templates"), "(", "-type", "f", "-o", "-type", "l", ")"], {
      encoding: "utf-8",
    })
      .trim()
      .split("\n").length;
    const tracked = execFileSync("git", ["ls-files", join(skillRoot, "templates")], { encoding: "utf-8" })
      .trim()
      .split("\n").length;
    expect(tracked).toBe(onDisk);
  });

  it.each(profiles)("scores an empty dir at 20% or less for $profile", ({ profile }) => {
    const empty = join(scratch, `empty-${profile}`);
    mkdirSync(empty, { recursive: true });
    const result = score(empty, profile);
    expect(result.status).toBe(1);
    expect(result.pass / result.total).toBeLessThanOrEqual(0.2);
  });

  it("keeps an existing start command and creates the project command from the template", () => {
    const dir = join(scratch, "keep-start");
    mkdirSync(join(dir, "commands"), { recursive: true });
    writeFileSync(join(dir, "commands/start.md"), "mine\n");
    scaffoldInto(dir, "tool", "none");
    expect(readFileSync(join(dir, "commands/start.md"), "utf-8")).toBe("mine\n");
    expect(readFileSync(join(dir, "commands/demo-tool.md"), "utf-8")).toContain("Start demo-tool");
  });

  it("never overwrites an existing file", () => {
    const dir = join(scratch, "keep");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "README.md"), "mine\n");
    const out = scaffoldInto(dir, "tool", "none");
    expect(out).toContain("kept    README.md");
    expect(readFileSync(join(dir, "README.md"), "utf-8")).toBe("mine\n");
  });

  it("stops with an install hint when Copier is missing", () => {
    // /usr/bin and /bin hold bash, git and perl but neither copier nor uvx.
    const bare: NodeJS.ProcessEnv = { ...env, PATH: "/usr/bin:/bin" };
    delete bare.BASH_ENV;
    delete bare.ENV;
    const dir = join(scratch, "no-copier");
    const run = spawnSync("/bin/bash", scaffoldArgs(dir, "tool", "none"), { encoding: "utf-8", env: bare });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("uv tool install copier==9.19.1");
    expect(existsSync(dir)).toBe(false);
  });

  it("ships valid YAML templates and a valid evals file", () => {
    const assistant = (dir: string) => `{% if PROFILE == 'assistant' %}${dir}{% endif %}`;
    yaml.load(readFileSync(join(skillRoot, "templates", assistant("config"), "models.yaml"), "utf-8"));
    yaml.loadAll(
      readFileSync(join(skillRoot, "templates", assistant("evals"), "cases", "001-start-session.yaml"), "utf-8"),
    );
    const evals = JSON.parse(readFileSync(join(skillRoot, "evals", "evals.json"), "utf-8"));
    expect(evals.skill_name).toBe("new-project");
    expect(JSON.stringify(evals)).toMatch(/interview prep/);
  });

  describe.skipIf(!copierCmd)(COPIER_SUITE, () => {
    let copier: CopierResults;
    beforeAll(async () => {
      copierWork ??= copierResults();
      copier = await copierWork;
    }, SETUP_TIMEOUT);

    it.each(profiles)("records the Copier answers in the $profile scaffold", ({ profile }) => {
      const answers = yaml.load(readFileSync(join(sharedDir(profile), ".copier-answers.yml"), "utf-8"));
      expect(answers).toMatchObject({ PROFILE: profile, NAME: `demo-${profile}` });
    });

    it("omits the absolute source path from a local Copier copy", async () => {
      const tpl = join(scratch, "local-template");
      for (const part of ["copier.yml", "templates", "scripts"]) {
        cpSync(join(skillRoot, part), join(tpl, part), { recursive: true, verbatimSymlinks: true });
      }
      expect(spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: tpl, env: gitEnv }).status).toBe(128);
      const repo = join(scratch, "local-copy");
      await execAsync(
        "/bin/bash",
        [join(tpl, "scripts", "scaffold.sh"), repo, "--profile", "tool", "--name", "local", "--stack", "ts"],
        { env: gitEnv },
      );
      const answers = readFileSync(join(repo, ".copier-answers.yml"), "utf-8");
      expect(yaml.load(answers)).toMatchObject({ _src_path: "new-project skill (local copy; not updatable)" });
      expect(answers).not.toContain(tpl);
    });

    // Issue 3240: the scaffold replaced a person's own CLAUDE.md link with one to AGENTS.md.
    it(
      "keeps a CLAUDE.md link that was there before, and names one whose target is missing",
      async () => {
        for (const target of ["docs/guide.md", "docs/missing.md"]) {
          const repo = join(scratch, `own-link-${target.replace(/\W/g, "-")}`);
          mkdirSync(join(repo, "docs"), { recursive: true });
          writeFileSync(join(repo, "docs", "guide.md"), "own guide\n");
          symlinkSync(target, join(repo, "CLAUDE.md"));
          const out = await execAsync("/bin/bash", scaffoldArgs(repo, "tool", "none"), { env });
          expect(out).toContain("kept    CLAUDE.md");
          expect(out).not.toContain("fixed   CLAUDE.md");
          expect(readlinkSync(join(repo, "CLAUDE.md"))).toBe(target);
          const named = out.split("\n").filter((line) => line.includes("missing file"));
          expect(named).toEqual(
            target === "docs/missing.md" ? [expect.stringContaining("CLAUDE.md -> docs/missing.md")] : [],
          );
        }
      },
      CHILD_TIMEOUT,
    );

    it("brings a template fix into an older repo and keeps the repo's own edits", () => {
      const { repo, out, answers, update } = unwrap(copier.upgrade);
      expect(out).toContain("created .copier-answers.yml");
      expect(answers).toMatch(/_commit: \S+/);
      expect(update.status, update.stderr).toBe(0);
      expect(readFileSync(join(repo, "docs", "learnings.md"), "utf-8")).toContain("- Template fix line from v2.");
      expect(readFileSync(join(repo, "README.md"), "utf-8")).toContain("Local note kept by the repo.");
      expect(git(repo, "status", "--porcelain")).not.toContain(".rej");
      const result = score(repo, "tool");
      expect(result.status, result.out).toBe(0);
      expect(result.pass).toBe(result.total);
    });
  });
});

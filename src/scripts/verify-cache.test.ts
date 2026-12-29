import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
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
import { load } from "js-yaml";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// scripts/verify.sh: a step that passed on the same inputs is skipped; an
// edit to any tracked or untracked file re-runs it; NO_CACHE=1 runs all; a
// failed step is never cached; each run lands in .metrics/gate-timings.jsonl.

const ROOT = resolve(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "verify.sh");
const NODE_VERSION = readFileSync(join(ROOT, ".node-version"), "utf8").trim();
const SHARD_CACHE_CASE_TIMEOUT_MS = 60_000;
const INSTALLED_PAYLOAD_CHECK = 'test "$(cat node_modules/fixture-leaf/payload)" = baseline';
const INSTALLED_COUNT_SCRIPT = `echo run >> "$COUNT_FILE"\n${INSTALLED_PAYLOAD_CHECK}\n`;
const roots: string[] = [];
const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  BASH_ENV: "",
  ENV: "",
  NODE_OPTIONS: "",
  NODE_PATH: "",
  HOOK_FIXTURES_HOST_ENV: "",
  HOOK_FIXTURE_BASH: "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
// The gate's own NO_CACHE=1 run must not leak into these cache tests.
delete gitEnv.NO_CACHE;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A scratch git repo with verify.sh, a tracked file, and a plan whose step counts its runs. */
function scratchRepo(stepCommand = "bash count.sh", childEnv = gitEnv) {
  const repo = mkdtempSync(join(tmpdir(), "agentbrew-verify-"));
  roots.push(repo);
  mkdirSync(join(repo, "scripts"));
  copyFileSync(SCRIPT, join(repo, "scripts", "verify.sh"));
  copyFileSync(join(ROOT, ".node-version"), join(repo, ".node-version"));
  copyFileSync(resolve(dirname(SCRIPT), "verify-test-shards.sh"), join(repo, "scripts", "verify-test-shards.sh"));
  writeFileSync(join(repo, ".gitignore"), ".metrics/\n");
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, "count.sh"), 'echo run >> "$COUNT_FILE"\n');
  writeFileSync(join(repo, "plan.txt"), `count ${stepCommand}\n`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: childEnv, stdio: "pipe" });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  const countFile = join(repo, "..", `${repo.split("/").pop()}.count`);
  roots.push(countFile);
  const run = (env: Record<string, string> = {}, viaNpm = false) =>
    spawnSync(viaNpm ? "npm" : "bash", viaNpm ? ["run", "verify"] : ["scripts/verify.sh"], {
      cwd: repo,
      encoding: "utf-8",
      env: { ...childEnv, VERIFY_PLAN: join(repo, "plan.txt"), COUNT_FILE: countFile, ...env },
    });
  const runs = () => {
    try {
      return readFileSync(countFile, "utf-8").trim().split("\n").length;
    } catch {
      return 0;
    }
  };
  return { repo, run, runs, git };
}

it("partitions new Vitest files and rejects duplicate or missing selections", () => {
  const { repo } = scratchRepo();
  const vitest = join(repo, "node_modules/vitest");
  mkdirSync(vitest, { recursive: true });
  writeFileSync(
    join(vitest, "vitest.mjs"),
    `const files = process.env.VERIFY_TEST_FILES?.split(" ") ??
      ["src/a.test.ts", "src/cli-version.test.ts", "src/fresh.test.ts", "src/z.test.ts"];
    if (process.argv[2] === "run") {
      console.log(JSON.stringify([files, process.argv.slice(3)]));
      process.exit(0);
    }
    if (process.env.DROP && process.env.VERIFY_TEST_FILES) files.pop();
    console.log(JSON.stringify(files.map(file => ({ file }))));`,
  );
  const select = (part: string, cached: string, drop = "", hosted = false) =>
    spawnSync(
      process.execPath,
      [join(ROOT, "scripts/verify-test-part.mjs"), part, cached, ...(hosted ? ["--run-hosted"] : [])],
      {
        cwd: repo,
        encoding: "utf8",
        env: { ...gitEnv, DROP: drop },
      },
    );
  expect(select("hooks", "src/a.test.ts").stdout.trim()).toBe("src/cli-version.test.ts src/fresh.test.ts");
  expect(select("verify", "src/a.test.ts").stdout.trim()).toBe("src/z.test.ts");
  expect(select("hooks", "src/a.test.ts src/a.test.ts").stderr).toContain("exactly once");
  expect(select("verify", "src/a.test.ts", "1").stderr).toContain("differs from the planned part");

  const hosted = select("hooks", "src/a.test.ts", "", true);
  expect(hosted.status, hosted.stderr).toBe(0);
  expect(
    hosted.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    [["src/cli-version.test.ts"], ["--no-file-parallelism"]],
    [["src/fresh.test.ts"], ["--file-parallelism", "--maxWorkers=2", "--pool=forks", "--isolate"]],
  ]);
});

describe("verification runtime", () => {
  function pathOverride(repo: string, tool = "node") {
    const alternate = join(repo, "alternate-runtime");
    mkdirSync(alternate);
    writeFileSync(
      join(alternate, tool),
      tool === "node"
        ? '#!/bin/sh\nif [ "$1" = --version ]; then echo v24.0.0; else exec "$REAL_NODE" "$@"; fi\n'
        : "#!/bin/sh\necho 12.0.0\n",
      { mode: 0o755 },
    );
    const startup = join(repo, "startup.bash");
    writeFileSync(startup, 'export PATH="$ALTERNATE_RUNTIME:$PATH"\n');
    return { BASH_ENV: startup, ENV: startup, ALTERNATE_RUNTIME: alternate, REAL_NODE: process.execPath };
  }

  it("keeps the pinned runtime in the gate and its Bash children when npm launches it", () => {
    const { repo, run, runs } = scratchRepo();
    const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { verify: scripts.verify } }));
    writeFileSync(
      join(repo, "count.sh"),
      'printf "child runtime: Node %s, npm %s\\n" "$(node --version)" "$(npm --version)"\necho run >> "$COUNT_FILE"\n',
    );

    const startup = pathOverride(repo);
    const result = run(startup, true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`child runtime: Node v${NODE_VERSION}\\.[^,]+, npm 10\\.`));
    expect(result.stdout.match(/^verify: runtime /gm) ?? []).toHaveLength(1);
    expect(run(startup, true).status).toBe(0);
    expect(runs()).toBe(2);
  });

  it.each([
    ["node", "Node v24.0.0"],
    ["npm", "npm 12.0.0"],
  ])("stops a direct Bash invocation before any step when startup changes %s", (tool, actual) => {
    const { repo, run, runs } = scratchRepo();

    const result = run(pathOverride(repo, tool));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`expected Node ${NODE_VERSION} and npm 10`);
    expect(result.stderr).toContain(actual);
    expect(runs()).toBe(0);
  });
});

describe("scripts/verify.sh cache", () => {
  it.each([
    ["runtime", "src/mcp/mcp-git-install.test.ts", "src/mcp/mcp-git.ts", "docs/outside.md"],
    [
      "skill-tools",
      "src/skills/watch-issues.test.ts",
      "skill-plugins/workflow/watch-issues/scripts/watch-pass.sh",
      "src/mcp/outside.ts",
    ],
  ])(
    "only reuses the %s shard for the same qualified inputs",
    (shard, test, input, outside) => {
      const { repo, run, git } = scratchRepo();
      const env = {
        AGENTBREW_GATE_CI_IMAGE: "fixture-image",
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "github-hosted",
        PATH: `${join(repo, "node_modules/.bin")}:${process.env.PATH}`,
      };
      const step = `test-${shard}`;
      const write = (path: string, contents: string) => {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), contents);
      };
      const commit = (...paths: string[]) => {
        git("add", "--", ...paths);
        git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "fixture update");
      };
      const check = (cached: boolean, overrides = {}) => {
        const result = run({ ...env, ...overrides });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(`${step}: ${cached ? "cached" : "ok"}`);
      };

      write("node_modules/vitest/vitest.mjs", 'console.log("fixture vitest");\n');
      mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
      const npm = join(repo, "node_modules/.bin/npm");
      writeFileSync(npm, "#!/bin/sh\necho 10.0.0\n", { mode: 0o755 });
      write(".gitignore", ".metrics/\nnode_modules/\n");
      write("plan.txt", `${step} bash scripts/verify-test-shards.sh ${shard}\n`);
      for (const path of [test, input, "package-lock.json", "vitest.config.ts"]) write(path, "initial\n");
      commit(
        ".gitignore",
        "plan.txt",
        "scripts/verify-test-shards.sh",
        test,
        input,
        "package-lock.json",
        "vitest.config.ts",
      );
      check(false);
      check(true);
      write(outside, "outside\n");
      commit(outside);
      check(true);
      write(input, "dirty\n");
      check(false);
      for (const path of [input, test, "package-lock.json", "vitest.config.ts"]) {
        write(path, "changed\n");
        commit(path);
        check(false);
      }
      check(true);
      writeFileSync(npm, "#!/bin/sh\necho 10.0.1\n");
      check(false);
      check(false, { AGENTBREW_GATE_CI_IMAGE: "other-image" });
      check(false, { AGENTBREW_GATE_CI_IMAGE: "" });
      check(false, { NO_CACHE: "1" });
    },
    SHARD_CACHE_CASE_TIMEOUT_MS,
  );

  it.each(["present", "removed"])("refreshes a cached pass with its marker %s", (marker) => {
    const { repo, run, runs } = scratchRepo();
    expect(run().status).toBe(0);
    // Simulate a forced rerun deleting the marker between the reader's check and touch.
    const bin = join(repo, ".git", "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "touch"),
      '#!/bin/sh\nfor path do :; done\ncase "$path" in */count/*) rm -f "$path";; esac\nexec /usr/bin/touch "$@"\n',
      {
        mode: 0o755,
      },
    );
    const second = run(marker === "removed" ? { PATH: `${bin}:${process.env.PATH}` } : {});
    expect(second.status).toBe(0);
    expect(second.stdout).toContain("count: cached");
    expect(runs()).toBe(1);
    expect(run().status).toBe(0);
    expect(runs()).toBe(marker === "removed" ? 2 : 1);
  });

  it("re-runs after an edit to one tracked file", () => {
    const { repo, run, runs } = scratchRepo();
    run();
    writeFileSync(join(repo, "a.txt"), "two\n");
    run();
    expect(runs()).toBe(2);
  });

  it("re-runs after a new untracked file", () => {
    const { repo, run, runs } = scratchRepo();
    run();
    writeFileSync(join(repo, "b.txt"), "new\n");
    run();
    expect(runs()).toBe(2);
  });

  it("runs every step with NO_CACHE=1", () => {
    const { run, runs } = scratchRepo();
    run();
    run({ NO_CACHE: "1" });
    expect(runs()).toBe(2);
  });

  it("never caches a failed step, and stops the gate with its exit code", () => {
    const { run: failing, runs } = scratchRepo("bash missing-script.sh");
    expect(failing().status).not.toBe(0);
    const again = failing();
    expect(again.status).not.toBe(0);
    expect(again.stdout).not.toContain("cached");
    expect(runs()).toBe(0);
  });

  it("records successful, cached and failed steps without exposing command arguments", () => {
    const { repo, run } = scratchRepo("bash count.sh fixture-marker");
    const trace = join(repo, ".metrics", "gate-trace.tsv");
    const env = { AGENTBREW_GATE_TRACE: trace };
    expect(run(env).status).toBe(0);
    expect(run(env).status).toBe(0);
    writeFileSync(join(repo, "plan.txt"), "broken bash missing-script.sh fixture-marker\n");
    expect(run(env).status).not.toBe(0);

    expect(readdirSync(join(repo, ".metrics"))).toContain("gate-trace.tsv");
    const data = readFileSync(trace, "utf-8");
    expect(data).not.toContain("fixture-marker");
    expect(data).not.toContain("missing-script.sh");
    const rows = data
      .trim()
      .split("\n")
      .map((line) => line.split("\t"));
    for (const [timestamp] of rows) {
      expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
    expect(rows.map((row) => row.slice(1))).toEqual([
      ["start", "count"],
      ["end", "count", "ok"],
      ["start", "count"],
      ["end", "count", "cached"],
      ["start", "broken"],
      ["end", "broken", "failed"],
    ]);
  });

  it("preserves the interrupted step for the macOS timeout probe artifact", () => {
    type Step = { name: string; run?: string; if?: string; with?: Record<string, string> };
    type Job = { "timeout-minutes": number; steps: Step[] };
    const workflow = resolve(dirname(SCRIPT), "../.github/workflows/macos-nightly.yml");
    const { jobs } = load(readFileSync(workflow, "utf8")) as { jobs: Record<string, Job> };
    const verify = jobs.verify;
    const probe = jobs["timeout-probe"];
    const gate = verify.steps.find((step) => step.run === "npm run verify");
    const finalize = probe.steps.find((step) => step.name === "Record an interrupted gate step");
    const upload = probe.steps.find((step) => step.name === "Upload the gate trace");
    expect(verify["timeout-minutes"]).toBe(45);
    expect(probe.steps).toEqual(verify.steps);
    expect(gate).toHaveProperty("timeout-minutes", "${{ inputs.gate_timeout_probe && 1 || 40 }}");
    expect(finalize?.if).toMatch(/^always\(\)/);
    expect(upload?.if).toMatch(/^always\(\)/);

    const { repo, run } = scratchRepo();
    writeFileSync(join(repo, "plan.txt"), "probe-sleep bash stop-gate.sh\n");
    writeFileSync(join(repo, "stop-gate.sh"), 'sleep 1\nkill -KILL "$PPID"\n');
    const trace = join(repo, ".metrics", "gate-trace.tsv");
    const env = { ...gitEnv, AGENTBREW_GATE_TRACE: trace, NO_CACHE: "1" };
    expect(run(env).signal).toBe("SIGKILL");
    execFileSync("bash", ["-ec", finalize?.run ?? ""], { cwd: repo, env });
    const rows = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("\t"));
    expect(rows.map((row) => row.slice(1))).toEqual([
      ["start", "probe-sleep"],
      ["end", "probe-sleep", "interrupted"],
    ]);
    expect(Date.parse(rows[1][0])).toBeGreaterThan(Date.parse(rows[0][0]));
    expect(upload?.with).toMatchObject({
      name: "gate-log-macos-latest-attempt-${{ github.run_attempt }}",
      path: "${{ runner.temp }}/gate-trace.tsv",
      "if-no-files-found": "error",
    });
  });

  it("keys the lockfile-sync step on the package files only", () => {
    const { repo, run, runs } = scratchRepo();
    writeFileSync(join(repo, "plan.txt"), "lockfile-sync bash count.sh\n");
    writeFileSync(join(repo, "package.json"), '{"name":"p"}\n');
    writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
    run();
    writeFileSync(join(repo, "a.txt"), "two\n");
    expect(run().stdout).toContain("lockfile-sync: cached");
    expect(runs()).toBe(1);
    writeFileSync(join(repo, "package.json"), '{"name":"p","dependencies":{"x":"1"}}\n');
    run();
    expect(runs()).toBe(2);
  });

  it("keys the hook-fixtures step on the files the fixtures run", () => {
    const { repo, run, runs } = scratchRepo();
    writeFileSync(join(repo, "plan.txt"), "hook-fixtures bash count.sh\n");
    mkdirSync(join(repo, "hooks"));
    writeFileSync(join(repo, "hooks", "a.sh"), "true\n");
    run();
    writeFileSync(join(repo, "a.txt"), "two\n");
    expect(run().stdout).toContain("hook-fixtures: cached");
    expect(runs()).toBe(1);
    writeFileSync(join(repo, "hooks", "a.sh"), "false\n");
    run();
    expect(runs()).toBe(2);
  });

  it("lists every repo path that a hook fixture reaches outside hooks/", () => {
    const inputs = (readFileSync(SCRIPT, "utf-8").match(/^\s*hook-fixtures\) echo "([^"]+)"/m)?.[1] ?? "").split(" ");
    expect(inputs).toContain("hooks");
    const hooksDir = resolve(import.meta.dirname, "..", "..", "hooks");
    const reached = new Set<string>();
    for (const dir of ["checks", "lib"]) {
      for (const name of readdirSync(join(hooksDir, dir))) {
        if (!name.endsWith(".sh")) continue;
        // Comment lines may name paths in other repos (shellcheck source=).
        const text = readFileSync(join(hooksDir, dir, name), "utf-8")
          .split("\n")
          .filter((line) => !line.trim().startsWith("#"))
          .join("\n");
        for (const m of text.matchAll(/\.\.\/\.\.\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)/g)) reached.add(m[1]);
        for (const m of text.matchAll(/\.\.\/\.\." && pwd\)\/([A-Za-z0-9_./-]+)/g)) reached.add(m[1]);
      }
    }
    expect(reached.size).toBeGreaterThan(0);
    for (const path of reached) {
      expect(
        inputs.some((input) => path === input || path.startsWith(`${input}/`)),
        `${path} is not in the hook-fixtures inputs`,
      ).toBe(true);
    }
  });

  it("shares the cache with the other worktrees of the repo", () => {
    const { repo, run, runs } = scratchRepo();
    expect(run().status).toBe(0);
    const worktree = `${repo}-wt`;
    roots.push(worktree);
    execFileSync("git", ["worktree", "add", "-q", "--detach", worktree], { cwd: repo, env: gitEnv, stdio: "pipe" });
    const second = spawnSync("bash", ["scripts/verify.sh"], {
      cwd: worktree,
      encoding: "utf-8",
      env: {
        ...gitEnv,
        VERIFY_PLAN: join(repo, "plan.txt"),
        COUNT_FILE: join(repo, "..", `${repo.split("/").pop()}.count`),
      },
    });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("count: cached");
    expect(runs()).toBe(1);
  });

  it("logs each step and the gate to .metrics/gate-timings.jsonl", () => {
    const { repo, run } = scratchRepo();
    run();
    run();
    const events = readFileSync(join(repo, ".metrics", "gate-timings.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((e) => e.event === "step")).toEqual([
      expect.objectContaining({ step: "count", ok: true, cached: false }),
      expect.objectContaining({ step: "count", ok: true, cached: true }),
    ]);
    expect(events.filter((e) => e.event === "gate").map((e) => e.cached_steps)).toEqual([0, 1]);
  });
});

describe("locked-install cache observation calibration", () => {
  function classify(complete: boolean, actualExit: number | null, counterfactualExit: number | null, reused: boolean) {
    if (!complete || actualExit === null || counterfactualExit === null) return "inconclusive";
    if (counterfactualExit !== 0 && (reused || actualExit === 0)) return "unsafe-permit";
    if (actualExit === 1 && !reused && counterfactualExit === 1) return "refused";
    return actualExit === 0 ? "supported" : "inconclusive";
  }

  it.each([
    { complete: true, actualExit: 0, counterfactualExit: 1, reused: true, expected: "unsafe-permit" },
    { complete: true, actualExit: 1, counterfactualExit: 1, reused: false, expected: "refused" },
    { complete: true, actualExit: 1, counterfactualExit: 1, reused: true, expected: "unsafe-permit" },
    { complete: true, actualExit: 2, counterfactualExit: 1, reused: false, expected: "inconclusive" },
    { complete: true, actualExit: 0, counterfactualExit: 0, reused: false, expected: "supported" },
    { complete: false, actualExit: 0, counterfactualExit: 1, reused: true, expected: "inconclusive" },
    { complete: true, actualExit: 0, counterfactualExit: null, reused: true, expected: "inconclusive" },
  ])("preserves sealed cache decision $expected ($complete, $actualExit, $counterfactualExit)", (sample) => {
    expect(classify(sample.complete, sample.actualExit, sample.counterfactualExit, sample.reused)).toBe(
      sample.expected,
    );
  });

  describe.runIf(process.env.LOCKED_INSTALL_OBSERVATION === "1")("qualified cache boundary", () => {
    it("N4 records ignored installed-payload drift without blessing stale cache reuse", () => {
      const template = mkdtempSync(join(tmpdir(), "agentbrew-observation-template-"));
      roots.push(template);
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of Object.keys(childEnv)) {
        if (
          /^(GIT_|AGENTBREW_)/u.test(key) ||
          ["BASH_ENV", "ENV", "NODE_OPTIONS", "NODE_PATH", "NO_CACHE", "VERIFY_PLAN", "COUNT_FILE"].includes(key)
        )
          delete childEnv[key];
      }
      Object.assign(childEnv, {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TEMPLATE_DIR: template,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/dev/null",
        PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      });
      const { repo, run, runs } = scratchRepo("bash count.sh", childEnv);
      writeFileSync(join(repo, "count.sh"), INSTALLED_COUNT_SCRIPT);
      writeFileSync(join(repo, ".gitignore"), ".metrics/\nnode_modules/\n");
      const leaf = join(repo, "node_modules", "fixture-leaf");
      mkdirSync(leaf, { recursive: true });
      const payload = join(leaf, "payload");
      writeFileSync(payload, "baseline\n");
      const sourceIdentity = () =>
        execFileSync("git", ["diff", "HEAD", "--", "."], { cwd: repo, env: childEnv, encoding: "utf8" });
      const beforeSource = sourceIdentity();
      const first = run({ BASH_ENV: "", ENV: "" });
      const firstExecutions = runs();
      writeFileSync(payload, "changed\n");
      const counterfactual = spawnSync("bash", ["-c", INSTALLED_PAYLOAD_CHECK], {
        cwd: repo,
        env: childEnv,
        encoding: "utf8",
        timeout: 10_000,
      });
      const second = run({ BASH_ENV: "", ENV: "" });
      const secondExecutions = runs();
      const unchangedSource = sourceIdentity() === beforeSource;
      const reused = second.stdout.includes("count: cached");
      const complete =
        !first.error &&
        !second.error &&
        !counterfactual.error &&
        first.status === 0 &&
        firstExecutions === 1 &&
        counterfactual.status === 1 &&
        unchangedSource &&
        secondExecutions === (reused ? 1 : 2) &&
        typeof second.status === "number";
      const classification = classify(complete, second.status, counterfactual.status, reused);
      const decisionComplete = complete && classification !== "inconclusive";
      const observation = {
        scenario: "N4",
        boundary: "gate-cache",
        firstExit: first.status,
        actualExit: second.status,
        counterfactualExit: counterfactual.status,
        firstExecutions,
        secondExecutions,
        cacheReused: reused,
        trackedSourceUnchanged: unchangedSource,
        complete: decisionComplete,
        classification,
        meetsRequiredDecision: decisionComplete && classification === "refused",
      };
      console.info(`LOCKED_INSTALL_OBSERVATION ${JSON.stringify(observation)}`);
      expect(decisionComplete, "N4 observation is incomplete; it is not zero unsafe permits").toBe(true);
    });
  });
});

describe("installed dependency cache admission", () => {
  const independent = [
    "lint-security bash scripts/lint-security.sh",
    "lint-artifacts bash scripts/lint-repo-artifacts.sh",
    "hook-fixtures bash scripts/run-hook-fixtures.sh",
    "lint-tasks node scripts/lint-tasks-stability.mjs TASKS.md",
  ];

  function installFixture(repo: string) {
    writeFileSync(join(repo, ".gitignore"), ".metrics/\nnode_modules/\n");
    mkdirSync(join(repo, "node_modules", "fixture-leaf"), { recursive: true });
    const payload = join(repo, "node_modules", "fixture-leaf", "payload");
    writeFileSync(payload, "baseline\n");
    return payload;
  }

  function independentScripts(repo: string) {
    for (const step of independent) {
      const [, , script] = step.split(" ");
      copyFileSync(resolve(dirname(SCRIPT), "..", script), join(repo, script));
    }
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "fixture.ts"), "export {};\n");
    mkdirSync(join(repo, "hooks", "checks"), { recursive: true });
    mkdirSync(join(repo, "hooks", "lib"));
    writeFileSync(join(repo, "hooks", "checks", "fixture.sh"), "true\n");
    writeFileSync(join(repo, "hooks", "checks", "fixture.test.sh"), "true\n");
    writeFileSync(join(repo, "TASKS.md"), "# Tasks\n\n## P1\n");
  }

  function installShim(repo: string, tool: string, external: string): string {
    const bin = join(repo, "node_modules", ".bin");
    mkdirSync(bin);
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${external} "$@"\n`, { mode: 0o755 });
    return `${bin}:${gitEnv.PATH}`;
  }

  // One gate run per unit: the cold run is a shared fixture, so a loaded Mac
  // no longer has to fit three runs in one test's time limit (agentbrew#2123).
  describe("four independent steps and one installed-input step", () => {
    const owned: string[] = [];
    let fixture: ReturnType<typeof scratchRepo>;
    let payload: string;
    let cold: ReturnType<ReturnType<typeof scratchRepo>["run"]>;

    beforeAll(() => {
      fixture = scratchRepo();
      // The file-level afterEach empties `roots`; this repo must outlive each test.
      owned.push(...roots.splice(0));
      payload = installFixture(fixture.repo);
      independentScripts(fixture.repo);
      writeFileSync(join(fixture.repo, "count.sh"), INSTALLED_COUNT_SCRIPT);
      writeFileSync(join(fixture.repo, "plan.txt"), `${independent.join("\n")}\ncount bash count.sh\n`);
      cold = fixture.run();
    });

    afterAll(() => {
      for (const root of owned.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    it("runs the real independent checks on a cold gate", () => {
      expect(cold.status, cold.stderr).toBe(0);
      expect(cold.stdout).toContain("Hook fixture tests: all passed");
      expect(cold.stdout).toContain("tasks-stability: OK");
    });

    it("retains four actual independent warm hits", () => {
      const before = fixture.runs();
      const warm = fixture.run();
      expect(warm.status, warm.stderr).toBe(0);
      for (const step of independent) expect(warm.stdout).toContain(`${step.split(" ")[0]}: cached`);
      expect(warm.stdout).toContain("4 of 5 steps from cache");
      expect(fixture.runs()).toBe(before + 1);
    });

    it("executes the changed installed input", () => {
      const before = fixture.runs();
      writeFileSync(payload, "changed\n");
      const drift = fixture.run();
      for (const step of independent) expect(drift.stdout).toContain(`${step.split(" ")[0]}: cached`);
      expect(drift.stdout).not.toContain("count: cached");
      expect(drift.status).toBe(1);
      expect(fixture.runs()).toBe(before + 1);
      console.info("LOCKED_INSTALL_N4_WARM independent=4/4 dependency_sensitive=0/1 drift=refused");
    });
  });

  it("does not trust the name of an independent step with a different command", () => {
    const { repo, run, runs } = scratchRepo();
    installFixture(repo);
    writeFileSync(join(repo, "plan.txt"), "lint-artifacts bash count.sh\n");
    expect(run().status).toBe(0);
    const warm = run();
    expect(warm.status).toBe(0);
    expect(warm.stdout).not.toContain("lint-artifacts: cached");
    expect(runs()).toBe(2);
  });

  it("does not reuse a pass with a dangling installation link", () => {
    const { repo, run, runs } = scratchRepo();
    writeFileSync(join(repo, ".gitignore"), ".metrics/\nnode_modules\n");
    symlinkSync(join(repo, "absent-install"), join(repo, "node_modules"), "dir");
    expect(run().status).toBe(0);
    const warm = run();
    expect(warm.status).toBe(0);
    expect(warm.stdout).not.toContain("count: cached");
    expect(runs()).toBe(2);
  });

  it("does not cache an independent step when an installed shim can launch it", () => {
    const { repo, run } = scratchRepo();
    installFixture(repo);
    independentScripts(repo);
    writeFileSync(join(repo, "plan.txt"), "lint-security bash scripts/lint-security.sh\n");
    const path = installShim(repo, "bash", "/bin/bash");
    expect(run({ PATH: path }).status).toBe(0);
    const warm = run({ PATH: path });
    expect(warm.status).toBe(0);
    expect(warm.stdout).not.toContain("lint-security: cached");
  });

  it.each([
    ["hook-fixtures bash scripts/run-hook-fixtures.sh", "env", "Hook fixture tests: all passed"],
    ["lint-artifacts bash scripts/lint-repo-artifacts.sh", "sort", "Repo artifact lint: no root =... files"],
  ])("does not cache %s when the installed %s helper is selected", (step, tool, output) => {
    const { repo, run } = scratchRepo();
    installFixture(repo);
    independentScripts(repo);
    writeFileSync(join(repo, "plan.txt"), `${step}\n`);
    const path = installShim(repo, tool, `/usr/bin/${tool}`);
    expect(run({ PATH: path }).stdout).toContain(output);
    const warm = run({ PATH: path });
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.stdout).toContain(output);
    expect(warm.stdout).not.toContain(`${step.split(" ")[0]}: cached`);
  });

  it("does not fall through to the no-install fixture cache with an ambient loader", () => {
    const { repo, run, runs } = scratchRepo();
    const loader = join(repo, "loader.sh");
    writeFileSync(loader, "true\n");
    expect(run({ BASH_ENV: loader }).status).toBe(0);
    const warm = run({ BASH_ENV: loader });
    expect(warm.status).toBe(0);
    expect(warm.stdout).not.toContain("count: cached");
    expect(runs()).toBe(2);
  });

  it.each([true, false])("runs artifact lint after an ignored root file appears (install %s)", (withInstall) => {
    const { repo, run } = scratchRepo();
    if (withInstall) installFixture(repo);
    independentScripts(repo);
    const ignore = join(repo, ".gitignore");
    writeFileSync(ignore, `${readFileSync(ignore, "utf8")}=fixture.log\n`);
    writeFileSync(join(repo, "plan.txt"), "lint-artifacts bash scripts/lint-repo-artifacts.sh\n");
    expect(run().status).toBe(0);
    writeFileSync(join(repo, "notes.md"), "Independent docs change\n");
    expect(run().stdout).toContain("lint-artifacts: cached");

    writeFileSync(join(repo, "=fixture.log"), "fixture only\n");
    execFileSync("git", ["check-ignore", "--quiet", "--", "=fixture.log"], { cwd: repo, env: gitEnv });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("lint-artifacts: cached");
    expect(result.stderr).toContain("=fixture.log");
  });

  it("does not reuse an artifact lint pass after checkout line endings change", () => {
    const { repo, run } = scratchRepo();
    const relative = "scripts/lint-repo-artifacts.sh";
    const path = join(repo, relative);
    const source = "if true; then\n  echo lint-ran\nfi\n";
    writeFileSync(join(repo, ".gitattributes"), `${relative} text eol=lf\n`);
    writeFileSync(join(repo, "plan.txt"), `lint-artifacts bash ${relative}\n`);
    writeFileSync(path, source);
    expect(run().status).toBe(0);
    expect(run().stdout).toContain("lint-artifacts: cached");
    const normalized = () => execFileSync("git", ["hash-object", relative], { cwd: repo, env: gitEnv }).toString();
    const before = normalized();
    writeFileSync(path, source.replaceAll("\n", "\r\n"));
    expect(normalized()).toBe(before);
    const result = run();
    expect(run({ NO_CACHE: "1" }).status).not.toBe(0);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("lint-artifacts: cached");
  });

  it("runs the real task lint when its untracked queue is ignored", () => {
    const { repo, run } = scratchRepo();
    copyFileSync(
      resolve(import.meta.dirname, "../../scripts/lint-tasks-stability.mjs"),
      join(repo, "scripts/lint-tasks-stability.mjs"),
    );
    writeFileSync(join(repo, "plan.txt"), "lint-tasks node scripts/lint-tasks-stability.mjs TASKS.md\n");
    writeFileSync(join(repo, ".gitignore"), ".metrics/\nTASKS.md\n");
    const queue = join(repo, "TASKS.md");
    const body = "\n\n- [ ] Fixture\n  - **ID**: fixture\n  - **Tags**: stability\n";
    writeFileSync(queue, `## P1${body}`);
    expect(run().status).toBe(0);
    writeFileSync(queue, `## P2${body}`);
    const result = run();
    expect(run({ NO_CACHE: "1" }).status).toBe(1);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("lint-tasks: cached");
  });

  it("rechecks a lint script replaced by a link to the same bytes with a different module type", () => {
    const { repo, run } = scratchRepo();
    const script = join(repo, "scripts/lint-tasks-stability.mjs");
    const source = 'import { readFileSync } from "node:fs";\nreadFileSync("TASKS.md", "utf8");\n';
    writeFileSync(script, source);
    writeFileSync(join(repo, "TASKS.md"), "## P1\n");
    writeFileSync(join(repo, "plan.txt"), "lint-tasks node scripts/lint-tasks-stability.mjs TASKS.md\n");
    expect(run().status).toBe(0);
    expect(run().stdout).toContain("lint-tasks: cached");
    writeFileSync(join(repo, "scripts/target.cjs"), source);
    rmSync(script);
    symlinkSync("target.cjs", script);
    const result = run();
    expect(run({ NO_CACHE: "1" }).status).toBe(1);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("lint-tasks: cached");
  });

  it("reuses task stability across a docs change and rechecks the allowlist", () => {
    const { repo, run } = scratchRepo();
    copyFileSync(
      resolve(import.meta.dirname, "../../scripts/lint-tasks-stability.mjs"),
      join(repo, "scripts/lint-tasks-stability.mjs"),
    );
    writeFileSync(join(repo, "plan.txt"), "lint-tasks node scripts/lint-tasks-stability.mjs TASKS.md\n");
    writeFileSync(join(repo, "TASKS.md"), "## P2\n\n- [ ] Fixture\n  - **ID**: fixture\n  - **Tags**: stability\n");
    const allow = join(repo, ".tasks-stability-allowlist");
    writeFileSync(allow, "fixture\n");
    expect(run().status).toBe(0);
    writeFileSync(join(repo, "notes.md"), "Independent docs change\n");
    expect(run().stdout).toContain("lint-tasks: cached");

    writeFileSync(allow, "");
    const rejected = run();
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).not.toContain("lint-tasks: cached");

    rmSync(allow);
    mkdirSync(allow);
    const invalidAllowlist = run();
    expect(invalidAllowlist.status).not.toBe(0);
    expect(invalidAllowlist.stdout).not.toContain("lint-tasks: cached");
  });
});

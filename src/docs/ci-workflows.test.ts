import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

import { collectAgentBloatFindings, README_MAX_BYTES } from "../agent-bloat-lint.js";

// Pins the safety contract of the hosted workflows (docs/ci.md): a public
// repo runs code from strangers' pull requests, so each rule here closes one
// way a workflow could leak a token or run with more rights than it needs.
const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const workflows = readdirSync(workflowsDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, text: readFileSync(join(workflowsDir, name), "utf8") }));

/** The one workflow that may write to the repository. */
const RELEASE = "release-on-need.yml";

/** The one other workflow that may write: it reruns a completed run's job. */
const RERUN_WATCHER = "macos-rerun.yml";

/** Lines that are not YAML comments. */
function codeLines(text: string): string[] {
  return text.split("\n").filter((line) => !line.trim().startsWith("#"));
}

describe("hosted workflows", () => {
  it("runs text guards on drafts and reports a README one byte over budget", () => {
    const root = mkdtempSync(join(tmpdir(), "draft-lint-"));
    try {
      writeFileSync(join(root, "README.md"), "x".repeat(README_MAX_BYTES + 1));
      const findings = collectAgentBloatFindings({ repoRoot: root, commandsDir: join(root, "commands") });
      expect(findings).toContainEqual(
        expect.objectContaining({
          path: "README.md",
          severity: "error",
          measured: README_MAX_BYTES + 1,
          threshold: README_MAX_BYTES,
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const text = readFileSync(join(workflowsDir, "pr-lint.yml"), "utf8");
    type Step = { if?: string; run?: string };
    const { jobs } = load(text) as { jobs: { lint: { steps: Step[] } } };
    const commands = jobs.lint.steps.filter((step) => !step.if).map((step) => step.run);
    expect(commands).toContain("npx vitest run src/agent-bloat-lint.test.ts src/docs/volatile-count-claims.test.ts");
  });

  it("finds the workflows", () => {
    expect(workflows.map((w) => w.name)).toContain("ci.yml");
  });

  it("runs M13 parity when the reference adapter or its home resolver changes", () => {
    const text = workflows.find((workflow) => workflow.name === "m13-mcp-writer.yml")?.text ?? "";
    const workflow = load(text) as { on: { pull_request: { paths: string[] } } };
    expect(workflow.on.pull_request.paths).toEqual(
      expect.arrayContaining(["src/revamp/mcp-writer-reference.ts", "src/sync/mcp-sync.ts", "src/utils.ts"]),
    );
  });

  it.each(workflows)("$name pins every action to a full commit SHA", ({ text }) => {
    const uses = codeLines(text).filter((line) => /^\s*(-\s*)?uses:/.test(line));
    for (const line of uses) {
      // Only GitHub-owned actions, each at a full commit SHA.
      expect(line).toMatch(/uses:\s*(actions|github)\/[\w./-]+@[0-9a-f]{40}\s+#\s*v\d/);
    }
  });

  it.each(workflows)("$name sets top-level permissions", ({ text }) => {
    expect(codeLines(text).some((line) => /^permissions:/.test(line))).toBe(true);
  });

  it.each(workflows)("$name never runs fork code with repo rights or secrets", ({ name, text }) => {
    const release = name === RELEASE;
    const watcher = name === RERUN_WATCHER;
    const code = codeLines(text).join("\n");
    expect(code).not.toMatch(
      release || watcher ? /pull_request_target|issue_comment/ : /pull_request_target|workflow_run|issue_comment/,
    );
    // Event text (a PR title, a branch name) may steer a job, never a script.
    const eventLines = codeLines(text).filter((line) => line.includes("github.event."));
    // A job name may pick one of two fixed texts by the draft flag, a boolean.
    const draftName = /^name: \$\{\{ github\.event\.pull_request\.draft && '[^']+' \|\| '[^']+' \}\}$/;
    // The base commit is a hash that GitHub sets, not text that a person writes.
    const baseCommit = "BASE_SHA: ${{ github.event.pull_request.base.sha }}";
    for (const line of eventLines) {
      if (draftName.test(line.trim()) || line.trim() === baseCommit) continue;
      expect(line.trim()).toMatch(/^(if|group|cancel-in-progress):/);
    }
    // The release workflow alone reads one secret, for the Homebrew tap. Its
    // two tap steps (agentbrew and agentbrew-hook) both name it.
    const secrets = [...new Set(code.match(/\$\{\{\s*secrets\.\w+/g) ?? [])];
    expect(secrets).toEqual(release ? ["${{ secrets.HOMEBREW_TAP_TOKEN"] : []);
    // A step that prints the environment could expose values in a public log.
    expect(code).not.toMatch(/^\s*(-\s*)?run:\s*(env|printenv|set)\s*$/m);
  });

  it("only the release and rerun workflows may write", () => {
    for (const { name, text } of workflows) {
      if (name === RELEASE || name === RERUN_WATCHER) continue;
      expect(codeLines(text).join("\n"), name).not.toMatch(/:\s*write\b/);
    }
  });

  it("every workflow starts only from its allowed triggers", () => {
    // A new trigger is a decision: add it here in the same change.
    const allowed: Record<string, string[]> = {
      "ci-flake-report.yml": ["workflow_dispatch"],
      "ci.yml": ["pull_request", "push", "schedule", "workflow_dispatch"],
      "m13-mcp-writer.yml": ["pull_request"],
      "macos-nightly.yml": ["schedule", "workflow_dispatch"],
      "macos-rerun.yml": ["workflow_run"],
      "memory-pin-upgrade.yml": ["pull_request"],
      "oss-readiness.yml": ["pull_request", "push", "workflow_dispatch"],
      "pr-lint.yml": ["pull_request"],
      "preregistration.yml": ["pull_request"],
      "publish.yml": ["push"],
      [RELEASE]: ["workflow_run", "workflow_dispatch"],
      "revamp-backup.yml": ["pull_request"],
      "rust-agentbrew-hook.yml": ["pull_request"],
      "rust-inventory-core.yml": ["pull_request"],
    };
    for (const { name, text } of workflows) {
      const code = codeLines(text).join("\n");
      const on = code.match(/^on:\n((?:[ \t]+.*\n|\n)*)/m)?.[1] ?? "";
      const keys = on
        .split("\n")
        .filter((line) => /^ {2}\S/.test(line))
        .map((line) => line.trim().replace(/:.*$/, ""));
      expect(keys, name).toEqual(allowed[name] ?? []);
    }
  });

  it("runs prediction checks unless the pull request event identifies a closed PR", () => {
    const text = workflows.find((workflow) => workflow.name === "preregistration.yml")?.text ?? "";
    expect(text).toContain(
      "if: github.event.pull_request.state != 'closed' && (github.event.pull_request.state == 'open' || github.ref != 'refs/heads/main')",
    );
    expect(text).toContain("types: [opened, reopened, synchronize, edited]");
    expect(text).toContain("git rev-parse --verify HEAD^2");
    expect(text).toContain('check-preregistration.mjs "$GITHUB_EVENT_PATH" --pull-request-event');
    expect(text).toContain("bash scripts/check-task-predictions.sh HEAD^1");
  });

  it("checks the description even on title edits and skips only redundant task checks", () => {
    const text = workflows.find((workflow) => workflow.name === "preregistration.yml")?.text ?? "";
    const { jobs } = load(text) as {
      jobs: { preregistration: { if: string; steps: { name: string; if?: string }[] } };
    };
    expect(jobs.preregistration.if).toBe(
      "github.event.pull_request.state != 'closed' && (github.event.pull_request.state == 'open' || github.ref != 'refs/heads/main')",
    );
    const steps = jobs.preregistration.steps;
    expect(steps.find((step) => step.name === "Check new or changed tasks")?.if).toBe(
      "github.event.action != 'edited' || github.event.changes.base != null || hashFiles('TASKS.md') != ''",
    );
    const description = steps.find((step) => step.name === "Check the pull request description");
    expect(description).toBeDefined();
    expect(description?.if).toBeUndefined();
  });

  it("groups only admitted prediction jobs and keeps unknown PR events separate", () => {
    const text = workflows.find((workflow) => workflow.name === "preregistration.yml")?.text ?? "";
    expect(text).not.toMatch(/^concurrency:/m);
    expect(text).toContain("    concurrency:\n      group: preregistration-");
    expect(text).toContain("github.event.pull_request.number || format('run-{0}', github.run_id)");
    expect(text).toMatch(/group: preregistration-.*github\.event\.action/);
    expect(text).toContain("      cancel-in-progress: true");
  });

  it("the release workflow releases main's head only, never a pull request run, and never commits", () => {
    const text = workflows.find((w) => w.name === RELEASE)?.text ?? "";
    const code = codeLines(text).join("\n");
    expect(code).toContain("if: github.ref == 'refs/heads/main' && (");
    expect(code).toContain("github.event.workflow_run.conclusion == 'success'");
    expect(code).toContain("github.event.workflow_run.event != 'pull_request'");
    // It checks out main itself and never builds the triggering run's commit.
    expect(code).toMatch(/ref: main\n/);
    expect(code).not.toContain("workflow_run.head_sha");
    expect(code).not.toMatch(/git (commit|push)/);
    // Required checks are verified before anything is tagged.
    expect(code.indexOf("release-on-need.mjs gate")).toBeLessThan(code.indexOf("git/tags"));
  });

  it("the release workflow retries the Homebrew tap on a rerun after the release exists", () => {
    const text = workflows.find((w) => w.name === RELEASE)?.text ?? "";
    type Step = { name?: string; if?: string; run?: string };
    const { jobs } = load(text) as { jobs: Record<string, { steps: Step[] }> };
    const steps = jobs.release?.steps ?? [];
    const plan = steps.find((step) => step.name?.startsWith("Need gate"))?.run ?? "";
    // An existing release only skips publishing; the tap still runs.
    expect(plan).toContain('echo "needed=$needed" >> "$GITHUB_OUTPUT"');
    const publish = steps.find((step) => step.name === "Publish the GitHub Release");
    expect(publish?.if).toBe("steps.plan.outputs.release == 'true'");
    const tap = steps.find((step) => step.name === "Update the Homebrew formula");
    expect(tap?.if).toBe("steps.plan.outputs.needed == 'true'");
    // It pins the published asset and writes through the tested script, which throws on API errors.
    expect(tap?.run).toContain('gh release download "$TAG"');
    expect(tap?.run).toContain("release-on-need.mjs tap");
    expect(tap?.run).not.toMatch(/\|\| true/);
  });

  it("the release workflow finishes the newest release when a later push needs no release", () => {
    const text = workflows.find((w) => w.name === RELEASE)?.text ?? "";
    type Step = { id?: string; name?: string; if?: string; run?: string };
    const { jobs } = load(text) as { jobs: Record<string, { steps: Step[] }> };
    const steps = jobs.release?.steps ?? [];
    const plan = steps.find((step) => step.id === "plan")?.run ?? "";
    // A plan that names the newest release for repair turns on the archive
    // and tap steps for it, never the build, tag or publish steps.
    const repair = plan.slice(plan.indexOf('if [ "$(field repair)" = true ]'), plan.indexOf("elif"));
    expect(repair).toContain("needed=true");
    expect(repair).toContain("release=false");
    // A tag without a GitHub Release fails loudly instead of skipping green.
    expect(repair).toContain("exit 1");
    expect(plan).toContain("-e '^repair='");
    // The tap step says whether the agentbrew-hook formula is behind, before
    // the agentbrew formula write can fail.
    const tap = steps.find((step) => step.id === "tap")?.run ?? "";
    expect(tap.indexOf("release-on-need.mjs tap-behind")).toBeGreaterThan(-1);
    expect(tap.indexOf("tap-behind")).toBeLessThan(tap.indexOf("release-on-need.mjs tap "));
    expect(tap.indexOf('echo "hook_tap=false"')).toBeLessThan(tap.indexOf("exit 0"));
  });

  it("the release workflow ships agentbrew-hook: one archive per formula platform, then the tap formula", async () => {
    // @ts-expect-error -- plain ESM script without type declarations
    const { PLATFORMS } = await import("../../scripts/agentbrew-hook-formula.mjs");
    const text = workflows.find((w) => w.name === RELEASE)?.text ?? "";
    type Step = {
      id?: string;
      name?: string;
      if?: string;
      run?: string;
      env?: Record<string, string>;
      with?: Record<string, unknown>;
    };
    type Job = {
      name: string;
      needs: string | string[];
      if?: string;
      outputs?: Record<string, string>;
      permissions?: Record<string, string>;
      env?: Record<string, string>;
      strategy?: { "fail-fast": boolean; matrix: { include: { runner: string; target: string }[] } };
      steps: Step[];
    };
    const { jobs } = load(text) as { jobs: Record<string, Job> };
    expect(jobs.release?.outputs).toEqual({
      needed: "${{ steps.plan.outputs.needed }}",
      version: "${{ steps.plan.outputs.version }}",
      tag: "${{ steps.plan.outputs.tag }}",
      hook_build: "${{ steps.hook.outputs.build }}",
      hook_tap: "${{ steps.tap.outputs.hook_tap }}",
    });
    // The release job says whether an archive is missing. It runs on `needed`
    // (a rerun included), after the release exists and before the tap step,
    // so a tap error cannot hold back the archives.
    const releaseSteps = (jobs.release as Job).steps;
    const names = releaseSteps.map((step) => step.name);
    const missing = releaseSteps.find((step) => step.id === "hook");
    expect(missing?.if).toBe("steps.plan.outputs.needed == 'true'");
    // A half-uploaded file is not `uploaded`, so it counts as missing.
    expect(missing?.run).toContain('select(.state == "uploaded")');
    expect(missing?.run).toContain("release-on-need.mjs hook-missing");
    expect(names.indexOf(missing?.name)).toBeGreaterThan(names.indexOf("Publish the GitHub Release"));
    expect(names.indexOf(missing?.name)).toBeLessThan(names.indexOf("Update the Homebrew formula"));

    const hookJobs = [jobs["hook-binaries"], jobs["hook-formula"]] as Job[];
    for (const job of hookJobs) {
      // The safe gate skips checks named "Release on need: ...", so a failed
      // hook job never blocks the run that repairs it.
      expect(job.name).toMatch(/^Release on need: /);
      // They build the released commit, not a later main.
      expect(job.steps[0]?.with?.ref).toBe("${{ needs.release.outputs.tag }}");
      expect(JSON.stringify(job.steps)).not.toMatch(/\|\| true/);
    }

    const binaries = jobs["hook-binaries"] as Job;
    expect(binaries.needs).toBe("release");
    // Only when an archive is missing: a run with nothing to build starts no
    // macOS runner. `!cancelled()` lets it run after a failed tap step.
    expect(binaries.if).toBe("${{ !cancelled() && needs.release.outputs.hook_build == 'true' }}");
    expect(binaries.strategy?.["fail-fast"]).toBe(false);
    const targets = binaries.strategy?.matrix.include.map((entry) => entry.target);
    expect(targets).toEqual(PLATFORMS.map((platform: { target: string }) => platform.target));
    // Both platforms build on Linux, so a release never waits for a Mac runner.
    expect(binaries.strategy?.matrix.include.map((entry) => entry.runner)).toEqual(["ubuntu-latest", "ubuntu-latest"]);
    const step = (name: string) => binaries.steps.find((candidate) => candidate.name === name);
    const find = step("Look for the attached archive");
    const build = step("Build the archive");
    const attach = step("Attach the archive to the release");
    // The formula pins the published bytes, so a rerun never replaces a
    // complete upload. It also downloads no tools then, so a download site
    // that is down cannot hold back the formula.
    expect(find?.run).toContain('select(.state == "uploaded")');
    expect(find?.run).toContain("attached=true");
    expect(binaries.steps.indexOf(find as Step)).toBeLessThan(binaries.steps.indexOf(build as Step));
    expect([build?.if, attach?.if]).toEqual(Array(2).fill("steps.asset.outputs.attached != 'true'"));
    expect(build?.run).toContain("install-mac-cross-tools.sh");
    expect(build?.run).toContain("build-agentbrew-hook.sh");
    expect(attach?.run).toContain('gh release upload "$TAG"');
    expect(attach?.run).toContain("--clobber");
    // The build runs third-party programs, so it gets no write token, and its
    // tool folders do not reach the upload step's PATH.
    expect(binaries.env).not.toHaveProperty("GH_TOKEN");
    expect(build?.env).toBeUndefined();
    expect(build?.run).not.toContain("GITHUB_PATH");
    expect([find?.env, attach?.env]).toEqual(Array(2).fill({ GH_TOKEN: "${{ github.token }}" }));

    const formula = jobs["hook-formula"] as Job;
    expect(formula.needs).toEqual(["release", "hook-binaries"]);
    // It runs when the release exists and an archive was built, or the tap
    // check did not say the tap is current. A push after a complete release
    // starts no extra job. A failed build stops it.
    expect(formula.if).toBe(
      "${{ !cancelled() && needs.release.outputs.hook_build != '' && needs.hook-binaries.result != 'failure' && (needs.release.outputs.hook_build == 'true' || needs.release.outputs.hook_tap != 'false') }}",
    );
    expect(formula.permissions).toEqual({ contents: "read" });
    const download = formula.steps.find((step) => step.name === "Download the published agentbrew-hook archives");
    expect(download?.run).toContain('gh release download "$TAG"');
    const tap = formula.steps.find((step) => step.name === "Update the agentbrew-hook Homebrew formula");
    expect(tap?.run).toContain("release-on-need.mjs hook-tap");
    // The tap token reaches the tap step only, and that step has no other token.
    expect(Object.keys(tap?.env ?? {})).toEqual(["TAP_TOKEN"]);
    const withSecret = formula.steps.filter((step) => JSON.stringify(step).includes("secrets."));
    expect(withSecret).toEqual([tap]);
    expect(JSON.stringify(binaries)).not.toContain("secrets.");
  });

  it("the macOS rerun watcher reruns a capacity-cancelled macOS job once, and nothing else", async () => {
    // @ts-expect-error -- plain ESM script without type declarations
    const { MACOS_RERUN_CHECK } = await import("../../scripts/release-on-need.mjs");
    const text = workflows.find((w) => w.name === RERUN_WATCHER)?.text ?? "";
    const code = codeLines(text).join("\n");
    type Workflow = {
      on: { workflow_run: { workflows: string[]; types: string[] } };
      concurrency: { group: string; "cancel-in-progress": boolean };
      permissions: Record<string, string>;
      jobs: Record<
        string,
        {
          name?: string;
          if?: string;
          "runs-on"?: string;
          "timeout-minutes"?: number;
          steps?: { uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> }[];
        }
      >;
    };
    const workflow = load(text) as Workflow;
    // It watches exactly the workflows that own macOS jobs (pinned above, with
    // the reason). A new macOS job owner is a decision: add it here too.
    expect(workflow.on.workflow_run.workflows).toEqual(["macOS nightly", "Release on need"]);
    expect(workflow.on.workflow_run.types).toEqual(["completed"]);
    // actions: write is the only write; checks: read serves the annotation
    // lookup, contents: read the checkout. Anything else fails this pin.
    expect(workflow.permissions).toEqual({ actions: "write", checks: "read", contents: "read" });
    // A rerun in flight is never interrupted by a later event for the same run.
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    expect(workflow.concurrency.group).toContain("github.event.workflow_run.id");
    const jobs = Object.values(workflow.jobs);
    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBeDefined();
    expect(job.if).toContain("github.event.workflow_run.conclusion");
    // The release gate skips exactly this check name; renaming the job
    // without the constant breaks the pin below.
    expect(job.name).toBe(MACOS_RERUN_CHECK);
    // It never builds the watched run's commit: no head SHA anywhere, and the
    // checkout takes the default-branch ref for the script alone.
    expect(code).not.toContain("workflow_run.head_sha");
    const checkout = job.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.ref).toBeUndefined();
    // The run id reaches the script through the event payload file; the rerun
    // of the pinned cancelled job is the only call the token can make.
    const step = job.steps?.find((s) => s.run?.includes("rerun-cancelled-macos-jobs.mjs"));
    expect(step?.run).toContain("--rerun");
    expect(step?.run).not.toContain("github.event");
    expect(JSON.stringify(job.steps)).not.toMatch(/secrets\./);
  });

  it.each(workflows)("$name gives every job a time limit", ({ text }) => {
    const { jobs } = load(text) as { jobs: Record<string, Record<string, unknown>> };
    for (const [name, job] of Object.entries(jobs)) {
      if ("runs-on" in job) expect(job["timeout-minutes"], name).toBeDefined();
    }
  });

  it.each(workflows)("$name groups manual runs by their scope", ({ name, text }) => {
    const workflow = load(text) as {
      on: Record<string, unknown>;
      concurrency?: { group: string; "cancel-in-progress": boolean | string };
    };
    if (!("workflow_dispatch" in workflow.on)) return;
    const group = workflow.concurrency?.group;
    expect(group).not.toContain("github.run_id");
    expect(group).not.toContain("github.sha");
    // The shared Mac queue has its own exact concurrency assertion below.
    if (name === "macos-nightly.yml") return;
    expect(group).toContain("github.ref");
    if ("pull_request" in workflow.on) expect(group).toContain("github.head_ref");
    // A release must finish even when a newer push supersedes CI.
    expect(workflow.concurrency?.["cancel-in-progress"]).toBe(!("workflow_run" in workflow.on));
  });

  // The account shares a few macOS runner slots across every repo, and a
  // macOS job on the PR path queued about 300 runs for hours (#2038). CI is
  // Linux only; macOS runs nightly in macos-nightly.yml and in the local gate.
  it.each(workflows)("$name keeps macOS runners off the pull-request and push path", ({ name, text }) => {
    const workflow = load(text) as { on: Record<string, unknown>; jobs: Record<string, Record<string, unknown>> };
    const prPath = ["pull_request", "push", "merge_group"].filter((event) => event in workflow.on);
    if (prPath.length === 0) return;
    for (const [id, job] of Object.entries(workflow.jobs)) {
      // A reusable workflow or a runner expression hides the real label.
      expect(job.uses, `${name}/${id}`).toBeUndefined();
      expect(job["runs-on"], `${name}/${id}`).toMatch(/^ubuntu-(latest|\d+\.\d+)(-arm)?$/);
      expect(JSON.stringify(job.strategy ?? {}), `${name}/${id}`).not.toMatch(/macos/i);
    }
  });

  it("runs every macOS job from the nightly workflow", () => {
    // The rerun watcher names macOS in a script path but runs on Linux and
    // holds no macOS slot; it is pinned separately above.
    const macos = workflows
      .filter(({ name, text }) => name !== RERUN_WATCHER && /macos-/.test(codeLines(text).join("\n")))
      .map(({ name }) => name);
    // A new macOS job is a decision: add it here with its reason. A release
    // needs no Mac runner: it cross-builds the Apple silicon file on Linux.
    expect(macos).toEqual(["macos-nightly.yml"]);
  });

  it("runs the Linux-built Apple silicon hook file on a real Mac each night", () => {
    type Job = { "runs-on": string; needs?: string[]; steps: { run?: string }[] };
    const text = workflows.find((workflow) => workflow.name === "macos-nightly.yml")?.text ?? "";
    const { jobs } = load(text) as { jobs: Record<string, Job> };
    const build = jobs["hook-mac-build"] as Job;
    const run = jobs["hook-mac-run"] as Job;
    expect(build["runs-on"]).toBe("ubuntu-latest");
    expect(build.steps.map((step) => step.run).join("\n")).toContain("build-agentbrew-hook.sh");
    expect(run["runs-on"]).toBe("macos-latest");
    expect(run.needs).toEqual(["verify", "revamp-controls", "hook-mac-build"]);
    const commands = run.steps.map((step) => step.run).join("\n");
    expect(commands).toContain("codesign --verify");
    expect(commands).toContain("--version");
  });

  // GitHub Free runs at most 5 macOS jobs at once for the whole account, and
  // agentbrew, careerbrew and dotfiles share them (#2233). This repo holds at
  // most 1: the nightly runs its macOS jobs one after another.
  it("keeps this repo within 1 of the account's 5 macOS slots", () => {
    type Job = { "runs-on"?: string; needs?: string | string[]; strategy?: Record<string, unknown> };
    type Workflow = {
      on: Record<string, unknown>;
      concurrency?: { group: string; "cancel-in-progress": boolean };
      jobs: Record<string, Job>;
    };
    const macos = workflows
      .map(({ name, text }) => ({ name, workflow: load(text) as Workflow }))
      // The rerun watcher holds no macOS slot: it reruns one from Linux.
      .filter(({ name, workflow }) => name !== RERUN_WATCHER && /macos/i.test(JSON.stringify(workflow.jobs)));
    expect(macos.map(({ name }) => name)).toEqual(["macos-nightly.yml"]);
    for (const { name, workflow } of macos) {
      // A macOS matrix takes at most 2 slots per run.
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if (!/macos/i.test(JSON.stringify(job.strategy ?? {}))) continue;
        expect(job.strategy?.["max-parallel"], `${name}/${id}`).toBeLessThanOrEqual(2);
      }
      // agentbrew starts scheduled macOS work at 05:xx UTC, on an odd minute;
      // careerbrew uses 07:xx and dotfiles 09:xx.
      const schedule = (workflow.on.schedule ?? []) as { cron: string }[];
      for (const { cron } of schedule) {
        const [minute, hour] = cron.split(" ");
        expect(hour, `${name} ${cron}`).toBe("5");
        expect(Number(minute) % 2, `${name} ${cron}`).toBe(1);
      }
    }
    // The probe runs alone. Otherwise fixtures run first, then verification.
    const nightly = macos.find(({ name }) => name === "macos-nightly.yml")?.workflow.jobs ?? {};
    expect(nightly.verify.needs).toBe("hook-fixtures");
    for (const [id, job] of Object.entries(nightly)) {
      if (["hook-fixtures", "verify", "timeout-probe"].includes(id) || !/macos/.test(job["runs-on"] ?? "")) continue;
      expect([job.needs].flat(), id).toContain("verify");
    }
  });

  it.each(workflows)("$name cancels a superseded pull request run", ({ name, text }) => {
    type Concurrency = { group: string; "cancel-in-progress": boolean | string };
    const workflow = load(text) as {
      on: Record<string, unknown>;
      concurrency?: Concurrency;
      jobs: Record<string, { concurrency?: Concurrency }>;
    };
    if (!("pull_request" in workflow.on)) return;
    const groups = workflow.concurrency
      ? [workflow.concurrency]
      : Object.values(workflow.jobs).map((job) => job.concurrency);
    for (const concurrency of groups) {
      expect(concurrency?.group, name).toMatch(/github\.head_ref|github\.event\.pull_request\.number/);
      expect(concurrency?.["cancel-in-progress"], name).toBe(true);
    }
  });

  it("ci.yml isolates manual runs from branch runs", () => {
    const text = workflows.find((workflow) => workflow.name === "ci.yml")?.text ?? "";
    const workflow = load(text) as { concurrency: { group: string } };
    // A manual run on main must not share a group with a branch named main-manual.
    expect(workflow.concurrency.group).toContain(
      "github.event_name == 'workflow_dispatch' && 'manual' || 'branch' }}-${{ github.head_ref",
    );
  });

  it("runs fresh Mac fixtures before the full plan and keeps the timeout probe separate", () => {
    const text = workflows.find((w) => w.name === "macos-nightly.yml")?.text ?? "";
    type Job = { if: string; "runs-on": string; steps: { run?: string; if?: string; with?: { name?: string } }[] };
    const { jobs } = load(text) as { jobs: Record<string, Job> };
    const hooks = jobs["hook-fixtures"];
    expect(hooks?.["runs-on"]).toBe("macos-latest");
    expect(hooks.if).toBe("${{ !inputs.gate_timeout_probe }}");
    expect(jobs.verify.if).toBe("${{ !cancelled() && !inputs.gate_timeout_probe }}");
    expect(hooks.steps).toEqual(jobs.verify.steps);
    const plan = hooks.steps.find((step) => step.if === "github.job == 'hook-fixtures'");
    const gate = readFileSync(join(workflowsDir, "..", "..", "scripts", "verify.sh"), "utf8");
    for (const step of ["build-pipeline", "hook-fixtures"]) {
      const line = gate.split("\n").find((line) => line.startsWith(`${step} `));
      expect(line).toBeDefined();
      expect(plan?.run).toContain(`'${line}'`);
    }
    expect(plan?.run).toContain("NO_CACHE=1");
    expect(jobs.verify.steps.filter((s) => s.run?.includes("VERIFY_PLAN=")).map((s) => s.if)).toEqual([
      "github.job == 'hook-fixtures'",
      "inputs.gate_timeout_probe",
    ]);
    const verify = jobs.verify.steps.find((s) => s.run === "npm run verify");
    expect(verify).toBeDefined();
    expect(verify?.if).toBe("needs.hook-fixtures.result != 'failure' && needs.hook-fixtures.result != 'cancelled'");
    const rest = jobs.verify.steps.find((s) => s.run === "npm run verify -- --without-hook-fixtures");
    expect(rest?.if).toBe("needs.hook-fixtures.result == 'failure' || needs.hook-fixtures.result == 'cancelled'");
    const uploads = hooks.steps.filter((s) => s.with?.name?.includes("macos-latest-attempt-"));
    expect(uploads.map((s) => s.with?.name)).toEqual([
      "hook-fixtures-macos-latest-attempt-${{ github.run_attempt }}",
      "gate-log-macos-latest-attempt-${{ github.run_attempt }}",
    ]);
    expect(uploads[0].if).toContain("github.job == 'hook-fixtures'");
    expect(uploads[1].if).toContain("github.job != 'hook-fixtures'");
    expect(jobs["timeout-probe"].steps).toEqual(jobs.verify.steps);
  });

  it("saves image-scoped Mac passes even when the gate times out", () => {
    const text = workflows.find((w) => w.name === "macos-nightly.yml")?.text ?? "";
    type Step = { run?: string; uses?: string; if?: string; with: Record<string, string> };
    const { jobs } = load(text) as { jobs: { verify: { steps: Step[] } } };
    const steps = jobs.verify.steps;
    const restoreIndex = steps.findIndex((s) => s.uses?.startsWith("actions/cache/restore@"));
    const restore = steps[restoreIndex];
    const saveIndex = steps.findIndex((s) => s.uses?.startsWith("actions/cache/save@"));
    const save = steps[saveIndex];
    const gate = steps.findIndex((s) => s.run === "npm run verify");
    expect(restore?.with.key).toBe(
      "${{ steps.gate-image.outputs.scope }}-${{ github.run_id }}-${{ github.run_attempt }}-hook-fixtures",
    );
    expect(restore?.with["restore-keys"]).toBe(
      "${{ steps.gate-image.outputs.scope }}-${{ github.job == 'verify' && format('{0}-', github.run_id) || '' }}",
    );
    expect(restoreIndex).toBeLessThan(gate);
    expect(saveIndex).toBeGreaterThan(gate);
    expect(save?.if).toContain("always() && steps.gate-image.outputs.scope != ''");
    expect(save?.with.path).toBe(restore?.with.path);
    expect(save?.with.key).toBe(
      "${{ steps.gate-image.outputs.scope }}-${{ github.run_id }}-${{ github.run_attempt }}-${{ github.job }}",
    );
  });

  it.each(["fail", "interrupt"])("drops an earlier pass when a forced step ends with %s", (mode) => {
    const repo = mkdtempSync(join(tmpdir(), "gate-marker-"));
    try {
      const root = join(workflowsDir, "..", "..");
      mkdirSync(join(repo, "scripts"));
      for (const file of [".node-version", "scripts/verify.sh", "scripts/verify-test-shards.sh"]) {
        cpSync(join(root, file), join(repo, file));
      }
      const env = {
        ...process.env,
        VERIFY_PLAN: join(repo, "plan"),
        AGENTBREW_GATE_CACHE_DIR: join(repo, ".metrics", "cache"),
        AGENTBREW_METRICS_DIR: join(repo, ".metrics"),
        AGENTBREW_GATE_TRACE: "",
        BASH_ENV: "",
        ENV: "",
        NODE_OPTIONS: "",
        NODE_PATH: "",
        VERIFY_STARTUP_ENV: "",
      };
      execFileSync("git", ["init", "-q"], { cwd: repo, env });
      writeFileSync(join(repo, ".gitignore"), ".metrics/\n");
      writeFileSync(join(repo, "plan"), "first true\nsecond bash check.sh\n");
      writeFileSync(join(repo, "check.sh"), 'case "$MODE" in fail) exit 7 ;; interrupt) kill -KILL "$PPID" ;; esac\n');
      const run = (action = "") =>
        spawnSync("bash", ["scripts/verify.sh"], {
          cwd: repo,
          encoding: "utf8",
          env: { ...env, MODE: action, NO_CACHE: action ? "1" : "0" },
        });
      expect(run().status).toBe(0);
      expect(run().stdout).toContain("second: cached");
      const stopped = run(mode);
      if (mode === "fail") expect(stopped.status).toBe(7);
      else expect(stopped.signal).toBe("SIGKILL");
      const retry = run();
      expect(retry.stdout).toContain("first: cached");
      expect(retry.stdout).toContain("second: ok");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("queues manual Mac runs behind the nightly without replacing pending runs", () => {
    const text = workflows.find((workflow) => workflow.name === "macos-nightly.yml")?.text ?? "";
    const workflow = load(text) as { concurrency: unknown };
    expect(workflow.concurrency).toEqual({
      group: "${{ github.workflow }}",
      queue: "max",
    });
  });

  it("ci.yml runs the same gate as a local checkout", () => {
    const text = workflows.find((w) => w.name === "ci.yml")?.text ?? "";
    expect(text).toContain("run: npm run verify -- --without-hook-fixtures verify");
    expect(text).toMatch(/persist-credentials: false/);
    expect(text).toMatch(/cancel-in-progress:/);
    const nightly = workflows.find((w) => w.name === "macos-nightly.yml")?.text ?? "";
    expect(nightly).toMatch(/run: npm run verify$/m);
    expect(nightly).toContain("revamp/tests/acceptance-integrity.bats");
  });

  it("macos-nightly.yml provisions the Rust toolchain before the gate runs (#1398)", () => {
    const text = workflows.find((w) => w.name === "macos-nightly.yml")?.text ?? "";
    const lines = codeLines(text).map((line) => line.trim());
    const provision = lines.indexOf("- name: Provision the Rust toolchain");
    const gate = lines.indexOf("run: npm run verify");
    expect(provision).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(provision);
    expect(lines).toContain("rustup toolchain install stable --profile minimal --no-self-update");
    expect(lines).toContain("rustup default stable");
  });

  it("ci.yml checks lockfile integrity before installing dependencies", () => {
    const text = workflows.find((w) => w.name === "ci.yml")?.text ?? "";
    const lines = codeLines(text).map((line) => line.trim());
    const integrity = lines.indexOf("run: node scripts/check-lockfile-integrity.mjs --github-actions");
    const install = lines.indexOf("run: npm ci");
    expect(integrity).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(integrity);
  });

  it("runs every hook fixture fresh on each pull request, outside the gate step cache", () => {
    const text = workflows.find((workflow) => workflow.name === "ci.yml")?.text ?? "";
    type Step = { uses?: string; run?: string; env?: Record<string, string> };
    type Job = { if?: string; "runs-on"?: string; needs?: string[]; env?: unknown; steps?: Step[] };
    const { jobs } = load(text) as { jobs: Record<string, Job> };
    const hooks = jobs.hooks;
    expect(hooks?.["runs-on"]).toBe("ubuntu-latest");
    // Every ready PR runs it; only a draft does not.
    expect(hooks?.if).toBe("${{ !github.event.pull_request.draft }}");
    const steps = hooks?.steps ?? [];
    expect(steps.map((step) => step.run)).toContain("bash scripts/run-hook-fixtures.sh");
    expect(steps.map((step) => step.run)).toContain("npm run verify -- --without-hook-fixtures hooks");
    // A restored gate cache would let scripts/verify.sh print "cached" for a changed hook.
    expect(steps.filter((step) => step.uses?.startsWith("actions/cache"))).toEqual([]);
    expect(JSON.stringify({ env: hooks?.env, steps })).not.toContain("AGENTBREW_GATE_CACHE_DIR");
    expect(text).toContain("run: npm run verify -- --without-hook-fixtures verify");
  });

  // The hosted full gate is the merge check (#2097): in six hours of the
  // local-gate route (#2080) no PR got a passing result, while hosted runs
  // finished in under an hour. Both jobs run on every pull request, and no
  // job waits for a runner only to combine their results.
  it("runs the full gate on pull requests in two jobs with no summary job", () => {
    const text = workflows.find((w) => w.name === "ci.yml")?.text ?? "";
    const ci = load(text) as {
      on: Record<string, { branches?: string[]; types?: string[] } | null>;
      concurrency: { group: string };
      jobs: Record<string, { name?: string; if?: string; needs?: unknown }>;
    };
    expect(ci.on.pull_request?.branches).toEqual(["main"]);
    expect(ci.on.pull_request?.types).toContain("synchronize");
    expect(ci.on.push?.branches).toEqual(["main"]);
    expect(ci.on).toHaveProperty("schedule");
    // A draft runs neither job, under another name: a skipped required check counts as passed.
    expect(ci.on.pull_request?.types).toContain("ready_for_review");
    expect(Object.keys(ci.jobs)).toEqual(["verify", "hooks"]);
    expect(Object.values(ci.jobs).map((job) => [job.name, job.if])).toEqual(
      [
        ["Draft, not run", "Linux verification"],
        ["Draft, fixtures not run", "Linux hook fixtures"],
      ].map(([draft, name]) => [
        `\${{ github.event.pull_request.draft && '${draft}' || '${name}' }}`,
        "${{ !github.event.pull_request.draft }}",
      ]),
    );
    expect(Object.values(ci.jobs).filter((job) => job.needs)).toEqual([]);
    // A main push must not cancel the nightly run, which shares main's ref.
    expect(ci.concurrency.group).toContain("github.event_name == 'schedule' && 'nightly'");
  });

  // The README claims sync never changes a user file (#2573). The nightly run
  // re-proves it, goes red on a changed file and keeps the content-free record.
  it("runs the user-files proof on the nightly schedule and keeps its record", () => {
    const { jobs } = load(workflows.find((w) => w.name === "ci.yml")?.text ?? "") as {
      jobs: { hooks: { steps: { run?: string; if?: string; with?: Record<string, unknown> }[] } };
    };
    const when = "${{ !cancelled() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}";
    const proof = jobs.hooks.steps.find((step) => step.run === "npm run proof:user-files");
    expect(proof?.if).toBe(when);
    const upload = jobs.hooks.steps.find((step) => step.with?.path === ".metrics/user-files.jsonl");
    expect(upload?.if).toBe(when);
    // upload-artifact skips dot folders unless told otherwise.
    expect(upload?.with?.["include-hidden-files"]).toBe(true);
  });

  it("keeps scripts/local-gate.sh as the optional route that posts the local-gate status", () => {
    const text = readFileSync(join(workflowsDir, "..", "..", "scripts", "local-gate.sh"), "utf8");
    expect(text).toContain('context="local-gate"');
    expect(text).toMatch(/heavy-run --no-pause [^\n]*\bnpm run verify\b/);
    expect(text).toContain("fork code never runs here");
  });

  it("restores the image-scoped cache on PRs and publishes unique snapshots only from main", () => {
    const text = workflows.find((workflow) => workflow.name === "ci.yml")?.text ?? "";
    const { jobs } = load(text) as {
      jobs: {
        verify: { steps: { id?: string; name?: string; uses?: string; if?: string; with?: { key?: string } }[] };
      };
    };
    const steps = jobs.verify.steps;
    expect(text).toContain('"$ImageOS" "$ImageVersion" "$RUNNER_ARCH" >> "$GITHUB_OUTPUT"');
    const restore = steps.find((step) => step.id === "gate-cache");
    expect(restore?.uses).toMatch(/^actions\/cache\/restore@/);
    expect(restore?.if).toBe("steps.gate-image.outputs.scope != ''");
    expect(text).toContain("restore-keys: |\n            ${{ steps.gate-image.outputs.scope }}-");
    const snapshot = steps.find((step) => step.id === "gate-snapshot");
    expect(snapshot?.if).toContain("github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
    const save = steps.find((step) => step.uses?.startsWith("actions/cache/save@"));
    expect(save?.if).toContain("steps.gate-snapshot.outputs.digest != ''");
    expect(save?.if).toContain("steps.gate-cache.outputs.cache-matched-key !=");
    expect(save?.with?.key).toBe("${{ steps.gate-image.outputs.scope }}-${{ steps.gate-snapshot.outputs.digest }}");
    expect(steps.filter((step) => step.uses?.startsWith("actions/cache@")).map((step) => step.name)).toEqual([]);
  });

  it("downloads no browser on Linux, on macOS or in the gate script", () => {
    const gate = readFileSync(join(workflowsDir, "..", "..", "scripts", "verify.sh"), "utf8");
    for (const { name, text } of [...workflows, { name: "verify.sh", text: gate }]) {
      expect(text, name).not.toMatch(/ms-playwright|playwright[ :-]install|chromium/i);
    }
  });
});

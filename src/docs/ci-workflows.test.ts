import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

// Pins the safety contract of the hosted workflows (docs/ci.md): a public
// repo runs code from strangers' pull requests, so each rule here closes one
// way a workflow could leak a token or run with more rights than it needs.
const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const workflows = readdirSync(workflowsDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, text: readFileSync(join(workflowsDir, name), "utf8") }));

/** The one workflow that may write to the repository. */
const RELEASE = "release-on-need.yml";

/** Lines that are not YAML comments. */
function codeLines(text: string): string[] {
  return text.split("\n").filter((line) => !line.trim().startsWith("#"));
}

describe("hosted workflows", () => {
  it("finds the workflows", () => {
    expect(workflows.map((w) => w.name)).toContain("ci.yml");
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
    const code = codeLines(text).join("\n");
    expect(code).not.toMatch(
      release ? /pull_request_target|issue_comment/ : /pull_request_target|workflow_run|issue_comment/,
    );
    // Event text (a PR title, a branch name) may steer a job, never a script.
    const eventLines = codeLines(text).filter((line) => line.includes("github.event."));
    for (const line of eventLines) {
      expect(line.trim()).toMatch(/^(if|group|cancel-in-progress):/);
    }
    // The release workflow alone reads one secret, for the Homebrew tap.
    const secrets = code.match(/\$\{\{\s*secrets\.\w+/g) ?? [];
    expect(secrets).toEqual(release ? ["${{ secrets.HOMEBREW_TAP_TOKEN"] : []);
    // A step that prints the environment could expose values in a public log.
    expect(code).not.toMatch(/^\s*(-\s*)?run:\s*(env|printenv|set)\s*$/m);
  });

  it("only the release workflow may write to the repository", () => {
    for (const { name, text } of workflows) {
      if (name === RELEASE) continue;
      expect(codeLines(text).join("\n"), name).not.toMatch(/:\s*write\b/);
    }
  });

  it("every workflow starts only from its allowed triggers", () => {
    // A new trigger is a decision: add it here in the same change.
    const allowed: Record<string, string[]> = {
      "ci-flake-report.yml": ["workflow_dispatch"],
      "ci.yml": ["pull_request", "push", "schedule", "workflow_dispatch"],
      "oss-readiness.yml": ["pull_request", "push", "workflow_dispatch"],
      "pr-vision-trace.yml": ["workflow_dispatch"],
      "preregistration.yml": ["pull_request"],
      "publish.yml": ["push"],
      [RELEASE]: ["workflow_run", "workflow_dispatch"],
      "revamp-acceptance.yml": ["push", "schedule", "workflow_dispatch"],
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
  });

  it("groups only admitted prediction jobs and keeps unknown PR events separate", () => {
    const text = workflows.find((workflow) => workflow.name === "preregistration.yml")?.text ?? "";
    expect(text).not.toMatch(/^concurrency:/m);
    expect(text).toContain("    concurrency:\n      group: preregistration-");
    expect(text).toContain("github.event.pull_request.number || format('run-{0}', github.run_id)");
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

  it.each(workflows)("$name gives every job a time limit", ({ text }) => {
    const { jobs } = load(text) as { jobs: Record<string, Record<string, unknown>> };
    for (const [name, job] of Object.entries(jobs)) {
      if ("runs-on" in job) expect(job["timeout-minutes"], name).toBeDefined();
    }
  });

  it.each(workflows)("$name groups manual runs by branch", ({ text }) => {
    const workflow = load(text) as {
      on: Record<string, unknown>;
      concurrency?: { group: string; "cancel-in-progress": boolean | string };
    };
    if (!("workflow_dispatch" in workflow.on)) return;
    const group = workflow.concurrency?.group;
    expect(group).toContain("github.ref");
    expect(group).not.toContain("github.run_id");
    if ("pull_request" in workflow.on) expect(group).toContain("github.head_ref");
    // A release cut in half (tag without release) must finish, so it never cancels.
    expect(workflow.concurrency?.["cancel-in-progress"]).toBe(
      "workflow_run" in workflow.on ? false : "push" in workflow.on ? "${{ github.event_name != 'push' }}" : true,
    );
  });

  it.each(workflows)("$name defers macOS jobs until a PR is ready", ({ text }) => {
    const workflow = load(text) as {
      on: { pull_request?: { types?: string[] } };
      jobs: Record<string, Record<string, unknown>>;
    };
    for (const job of Object.values(workflow.jobs)) {
      if (job["runs-on"] !== "macos-latest" || !workflow.on.pull_request) continue;
      if (job.name === "verify timeout probe (macos-latest)") {
        expect(job.if).toBe("github.event_name == 'workflow_dispatch' && inputs.gate_timeout_probe");
        continue;
      }
      expect(job.if).toContain("github.event_name != 'pull_request' || !github.event.pull_request.draft");
      expect(workflow.on.pull_request.types).toEqual(
        expect.arrayContaining(["opened", "synchronize", "reopened", "ready_for_review"]),
      );
    }
  });

  it("admits only one macOS runner across all ready-PR workflows", () => {
    const admitted = [];
    for (const { name, text } of workflows) {
      const workflow = load(text) as {
        on: Record<string, unknown>;
        jobs: Record<string, Record<string, unknown>>;
      };
      if (!("pull_request" in workflow.on)) continue;
      for (const [id, job] of Object.entries(workflow.jobs)) {
        if (job.if === "github.event_name == 'workflow_dispatch' && inputs.gate_timeout_probe") continue;
        // A dynamic runner or reusable workflow needs an explicit budget review.
        if (job["runs-on"] === "ubuntu-latest") continue;
        expect(job["runs-on"], name).toBe("macos-latest");
        expect(job.strategy, name).toBeUndefined();
        admitted.push(`${name}/${id}`);
      }
    }
    expect(admitted).toEqual(["ci.yml/verify-macos"]);
  });

  it("ci.yml runs the same gate as a local checkout", () => {
    const text = workflows.find((w) => w.name === "ci.yml")?.text ?? "";
    expect(text).toMatch(/run: npm run verify$/m);
    expect(text).toMatch(/persist-credentials: false/);
    expect(text).toMatch(/cancel-in-progress:/);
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
    // Only the timeout probe may skip it: drafts and ready PRs both run it.
    expect(hooks?.if).toBe("${{ !inputs.gate_timeout_probe }}");
    const steps = hooks?.steps ?? [];
    expect(steps.map((step) => step.run)).toContain("bash scripts/run-hook-fixtures.sh");
    // A restored gate cache would let scripts/verify.sh print "cached" for a changed hook.
    expect(steps.filter((step) => step.uses?.startsWith("actions/cache"))).toEqual([]);
    expect(JSON.stringify({ env: hooks?.env, steps })).not.toContain("AGENTBREW_GATE_CACHE_DIR");
    expect(jobs["linux-gate"]?.needs).toEqual(expect.arrayContaining(["verify", "hooks"]));
    expect(text).toContain('test "${{ needs.hooks.result }}" = success');
    expect(text).toMatch(/run: npm run verify -- --without-hook-fixtures$/m);
  });

  it("scopes both gate cache operations to the runner image version", () => {
    const text = workflows.find((workflow) => workflow.name === "ci.yml")?.text ?? "";
    expect(text).toContain('"$ImageOS" "$ImageVersion" "$RUNNER_ARCH" >> "$GITHUB_OUTPUT"');
    expect(text).toContain("if: steps.gate-image.outputs.scope != ''");
    expect(text).toContain("key: ${{ steps.gate-image.outputs.scope }}-");
    expect(text).toContain("restore-keys: |\n            ${{ steps.gate-image.outputs.scope }}-");
  });
});

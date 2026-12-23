import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/rerun-cancelled-macos-jobs.mjs", import.meta.url));

function runFixture(input: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "agentbrew-macos-rerun-"));
  try {
    const file = join(dir, "run.json");
    writeFileSync(file, JSON.stringify(input));
    return spawnSync(process.execPath, [script, "--fixture", file], { encoding: "utf8", timeout: 5000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runApiFixture(run: { id: number; run_attempt: number }, jobsPages: unknown[], rerun: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "agentbrew-macos-rerun-api-"));
  try {
    writeFileSync(join(dir, "run.json"), JSON.stringify(run));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify(jobsPages));
    writeFileSync(join(dir, "event.json"), JSON.stringify({ workflow_run: { id: run.id } }));
    writeFileSync(
      join(dir, "gh"),
      [
        "#!/bin/sh",
        'case "$*" in',
        '  "api repos/example/repo/actions/runs/1") cat "$CI_FIXTURE_DIR/run.json" ;;',
        '  "api --paginate --slurp repos/example/repo/actions/runs/1/jobs?filter=all&per_page=100") cat "$CI_FIXTURE_DIR/jobs.json" ;;',
        '  "api -X POST repos/example/repo/actions/jobs/11/rerun") echo "$*" >> "$CI_FIXTURE_DIR/posts" ;;',
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const args = [script, "--repo", "example/repo", "--event", join(dir, "event.json")];
    if (rerun) args.push("--rerun");
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, PATH: [dir, process.env.PATH].join(":"), CI_FIXTURE_DIR: dir },
    });
    const postsFile = join(dir, "posts");
    const posts = result.status === 0 && existsSync(postsFile) ? readFileSync(postsFile, "utf8") : "";
    return { result, posts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Job = {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  status: string;
  conclusion: string | null;
  labels: string[];
  steps: unknown[];
};

function job(overrides: Partial<Job>): Job {
  return {
    id: 11,
    run_id: 1,
    run_attempt: 1,
    name: "verify (macos-latest)",
    status: "completed",
    conclusion: "cancelled",
    labels: ["macos-latest"],
    steps: [],
    ...overrides,
  };
}

function run(attempt: number, jobs: Job[]) {
  return { run: { id: 1, run_attempt: attempt }, jobs };
}

describe("macOS job rerun planner", () => {
  it("reruns a macOS job cancelled with 0 steps on a first attempt", () => {
    const result = runFixture(run(1, [job({})]));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      run_id: 1,
      run_attempt: 1,
      rerun_jobs: [{ id: 11, name: "verify (macos-latest)" }],
      skipped_jobs: [],
      retry_cancelled: 0,
    });
  });

  it("ignores cancelled Linux jobs and jobs that ran a step", () => {
    const result = runFixture(
      run(1, [
        job({ id: 12, name: "report (ubuntu-latest)", labels: ["ubuntu-latest"] }),
        job({ id: 13, steps: [{ name: "checkout" }] }),
      ]),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      run_id: 1,
      run_attempt: 1,
      rerun_jobs: [],
      skipped_jobs: [{ id: 13, name: "verify (macos-latest)", reason: "cancelled after steps ran" }],
      retry_cancelled: 0,
    });
  });

  it("never reruns a failed or rerun job, and counts a rerun cancelled again", () => {
    const result = runFixture(
      run(2, [job({ id: 14, conclusion: "failure" }), job({ id: 15 }), job({ id: 16, run_attempt: 2 })]),
    );
    expect(result.status, result.stderr).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan.rerun_jobs).toEqual([]);
    expect(plan.skipped_jobs).toEqual([
      { id: 14, name: "verify (macos-latest)", reason: "conclusion is failure" },
      { id: 15, name: "verify (macos-latest)", reason: "run already rerun once" },
      { id: 16, name: "verify (macos-latest)", reason: "run already rerun once" },
    ]);
    expect(plan.retry_cancelled).toBe(2);
  });

  it("refuses a job with an unverified identity", () => {
    const result = runFixture(run(1, [job({ run_id: 2 })]));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("No macOS rerun.");
  });

  it("plans the rerun without --rerun and posts it only with --rerun", () => {
    const jobsPages = [
      { total_count: 2, jobs: [job({}), job({ id: 12, name: "report (ubuntu-latest)", labels: ["ubuntu-latest"] })] },
    ];

    const dry = runApiFixture({ id: 1, run_attempt: 1 }, jobsPages, false);
    expect(dry.result.status, dry.result.stderr).toBe(0);
    expect(JSON.parse(dry.result.stdout).rerun_jobs).toEqual([{ id: 11, name: "verify (macos-latest)" }]);

    const live = runApiFixture({ id: 1, run_attempt: 1 }, jobsPages, true);
    expect(live.result.status, live.result.stderr).toBe(0);
    expect(JSON.parse(live.result.stdout).rerun_jobs).toEqual([{ id: 11, name: "verify (macos-latest)" }]);
    expect(live.posts.trim()).toBe("api -X POST repos/example/repo/actions/jobs/11/rerun");
  });
});

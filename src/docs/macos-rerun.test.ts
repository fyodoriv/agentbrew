import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/rerun-cancelled-macos-jobs.mjs", import.meta.url));

// The check-run annotation GitHub adds when it reaps a queued job; the same
// text hooks/lib/ci-watch-fail-fast.test.sh pins.
const NOT_ACQUIRED = "The job was not acquired by Runner of type hosted even after multiple attempts";

type Annotations = Record<string, string[] | "unreadable">;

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

function runApiFixture(options: {
  run: { id: number; run_attempt: number };
  jobsPages: unknown[];
  annotations?: Annotations;
  rerun: boolean;
  postFail?: boolean;
}) {
  const { run, jobsPages, annotations = {}, rerun } = options;
  const dir = mkdtempSync(join(tmpdir(), "agentbrew-macos-rerun-api-"));
  try {
    writeFileSync(join(dir, "run.json"), JSON.stringify(run));
    writeFileSync(join(dir, "jobs.json"), JSON.stringify(jobsPages));
    writeFileSync(join(dir, "event.json"), JSON.stringify({ workflow_run: { id: run.id } }));
    const stub = [
      "#!/bin/sh",
      'case "$*" in',
      '  "api repos/example/repo/actions/runs/1") cat "$CI_FIXTURE_DIR/run.json" ;;',
      '  "api --paginate --slurp repos/example/repo/actions/runs/1/jobs?filter=all&per_page=100") cat "$CI_FIXTURE_DIR/jobs.json" ;;',
    ];
    for (const [url, value] of Object.entries(annotations)) {
      if (value === "unreadable") {
        stub.push(`  "api ${url}/annotations") echo "gh: HTTP 502" >&2; exit 1 ;;`);
      } else {
        const file = join(dir, `ann-${stub.length}.json`);
        writeFileSync(file, JSON.stringify(value.map((message) => ({ message }))));
        stub.push(`  "api ${url}/annotations") cat "${file}" ;;`);
      }
    }
    if (options.postFail) {
      stub.push('  "api -X POST "*) echo "gh: HTTP 500 Internal Server Error" >&2; exit 1 ;;');
    } else {
      stub.push('  "api -X POST "*) echo "$*" >> "$CI_FIXTURE_DIR/posts" ;;');
    }
    stub.push('  *) echo "unexpected request: $*" >&2; exit 1 ;;', "esac", "");
    writeFileSync(join(dir, "gh"), stub.join("\n"), { mode: 0o700 });

    const args = [script, "--repo", "example/repo", "--event", join(dir, "event.json")];
    if (rerun) args.push("--rerun");
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: 5000,
      env: { ...process.env, PATH: [dir, process.env.PATH].join(":"), CI_FIXTURE_DIR: dir },
    });
    const postsFile = join(dir, "posts");
    const posted = existsSync(postsFile);
    const posts = posted ? readFileSync(postsFile, "utf8") : "";
    return { result, posted, posts };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkRunUrl(id: number) {
  return `https://api.github.com/repos/example/repo/check-runs/${id}`;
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
  check_run_url?: string;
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
    check_run_url: "check_run_url" in overrides ? overrides.check_run_url : checkRunUrl(overrides.id ?? 11),
  };
}

function run(attempt: number, jobs: Job[], extra: Record<string, unknown> = {}) {
  return { run: { id: 1, run_attempt: attempt }, jobs, ...extra };
}

function annotationsFor(...jobs: Job[]): Annotations {
  return Object.fromEntries(jobs.map((j) => [j.check_run_url ?? "", [NOT_ACQUIRED]]));
}

describe("macOS job rerun planner", () => {
  it("reruns a macOS job cancelled with 0 steps on a first attempt", () => {
    const eligible = job({});
    const result = runFixture(run(1, [eligible], { annotations: annotationsFor(eligible) }));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      run_id: 1,
      run_attempt: 1,
      rerun_jobs: [{ id: 11, name: "verify (macos-latest)" }],
      rerun_requests: ["repos/example/repo/actions/jobs/11/rerun"],
      skipped_jobs: [],
      retry_cancelled: 0,
    });
  });

  it("ignores cancelled Linux jobs and jobs that ran a step", () => {
    const stepped = job({ id: 13, steps: [{ name: "checkout" }] });
    const result = runFixture(
      run(1, [job({ id: 12, name: "report (ubuntu-latest)", labels: ["ubuntu-latest"] }), stepped], {
        annotations: annotationsFor(stepped),
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      run_id: 1,
      run_attempt: 1,
      rerun_jobs: [],
      rerun_requests: [],
      skipped_jobs: [{ id: 13, name: "verify (macos-latest)", reason: "cancelled after steps ran" }],
      retry_cancelled: 0,
    });
  });

  it("never reruns a failed or rerun job, and counts a rerun cancelled again", () => {
    const again = job({ id: 15 });
    const result = runFixture(
      run(2, [job({ id: 14, conclusion: "failure" }), again, job({ id: 16, run_attempt: 2 })], {
        annotations: annotationsFor(again),
      }),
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

  it("reruns only when the check-run annotation says no runner acquired the job", () => {
    const eligible = job({ id: 11 });
    const plain = job({ id: 12, name: "verify timeout probe (macos-latest)" });
    const unreadable = job({ id: 13, name: "revamp controls (macos-latest)", check_run_url: checkRunUrl(13) });
    const noUrl = job({ id: 14, name: "release binary (macos-latest)", check_run_url: undefined });
    const result = runFixture(
      run(1, [eligible, plain, unreadable, noUrl], {
        annotations: {
          [checkRunUrl(11)]: [NOT_ACQUIRED],
          [checkRunUrl(12)]: ["some other warning"],
          [checkRunUrl(13)]: "unreadable",
        },
      }),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      run_id: 1,
      run_attempt: 1,
      rerun_jobs: [{ id: 11, name: "verify (macos-latest)" }],
      rerun_requests: ["repos/example/repo/actions/jobs/11/rerun"],
      skipped_jobs: [
        { id: 12, name: "verify timeout probe (macos-latest)", reason: "no runner-capacity annotation" },
        { id: 13, name: "revamp controls (macos-latest)", reason: "annotations unreadable" },
        { id: 14, name: "release binary (macos-latest)", reason: "no check-run URL" },
      ],
      retry_cancelled: 0,
    });
  });

  it("refuses a job with an unverified identity", () => {
    const bad = job({ run_id: 2 });
    const result = runFixture(run(1, [bad], { annotations: annotationsFor(bad) }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("No macOS rerun.");
  });

  it("asks for one rerun-failed-jobs when several jobs qualify and nothing else failed", () => {
    const first = job({ id: 11 });
    const second = job({ id: 12, name: "revamp controls (macos-latest)" });
    const jobsPages = [{ total_count: 2, jobs: [first, second] }];

    const dry = runApiFixture({
      run: { id: 1, run_attempt: 1 },
      jobsPages,
      annotations: annotationsFor(first, second),
      rerun: false,
    });
    expect(dry.result.status, dry.result.stderr).toBe(0);
    expect(JSON.parse(dry.result.stdout).rerun_requests).toEqual([
      "repos/example/repo/actions/runs/1/rerun-failed-jobs",
    ]);
    expect(dry.posted).toBe(false);

    const live = runApiFixture({
      run: { id: 1, run_attempt: 1 },
      jobsPages,
      annotations: annotationsFor(first, second),
      rerun: true,
    });
    expect(live.result.status, live.result.stderr).toBe(0);
    expect(live.posted).toBe(true);
    expect(live.posts.trim()).toBe("api -X POST repos/example/repo/actions/runs/1/rerun-failed-jobs");
  });

  it("asks for per-job reruns when another job failed, never touching it", () => {
    const first = job({ id: 11 });
    const second = job({ id: 12, name: "revamp controls (macos-latest)" });
    const failed = job({ id: 13, name: "lint (ubuntu-latest)", labels: ["ubuntu-latest"], conclusion: "failure" });
    const live = runApiFixture({
      run: { id: 1, run_attempt: 1 },
      jobsPages: [{ total_count: 3, jobs: [first, second, failed] }],
      annotations: annotationsFor(first, second),
      rerun: true,
    });
    expect(live.result.status, live.result.stderr).toBe(0);
    expect(JSON.parse(live.result.stdout).rerun_requests).toEqual([
      "repos/example/repo/actions/jobs/11/rerun",
      "repos/example/repo/actions/jobs/12/rerun",
    ]);
    expect(live.posts.trim().split("\n")).toEqual([
      "api -X POST repos/example/repo/actions/jobs/11/rerun",
      "api -X POST repos/example/repo/actions/jobs/12/rerun",
    ]);
  });

  it("names the HTTP status when a rerun request fails", () => {
    const eligible = job({});
    const live = runApiFixture({
      run: { id: 1, run_attempt: 1 },
      jobsPages: [{ total_count: 1, jobs: [eligible] }],
      annotations: annotationsFor(eligible),
      rerun: true,
      postFail: true,
    });
    expect(live.result.status).toBe(1);
    expect(live.result.stdout).toBe("");
    expect(live.result.stderr).toContain("HTTP 500");
    expect(live.result.stderr).not.toContain("gh: HTTP");
  });

  it("plans the rerun without --rerun and posts it only with --rerun", () => {
    const eligible = job({});
    const jobsPages = [
      { total_count: 2, jobs: [eligible, job({ id: 12, name: "report (ubuntu-latest)", labels: ["ubuntu-latest"] })] },
    ];

    const dry = runApiFixture({
      run: { id: 1, run_attempt: 1 },
      jobsPages,
      annotations: annotationsFor(eligible),
      rerun: false,
    });
    expect(dry.result.status, dry.result.stderr).toBe(0);
    expect(JSON.parse(dry.result.stdout).rerun_jobs).toEqual([{ id: 11, name: "verify (macos-latest)" }]);
    expect(dry.posted).toBe(false);

    const live = runApiFixture({
      run: { id: 1, run_attempt: 1 },
      jobsPages,
      annotations: annotationsFor(eligible),
      rerun: true,
    });
    expect(live.result.status, live.result.stderr).toBe(0);
    expect(JSON.parse(live.result.stdout).rerun_jobs).toEqual([{ id: 11, name: "verify (macos-latest)" }]);
    expect(live.posted).toBe(true);
    expect(live.posts.trim()).toBe("api -X POST repos/example/repo/actions/jobs/11/rerun");
  });
});

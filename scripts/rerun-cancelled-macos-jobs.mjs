import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

// One automatic rerun for a macOS job that a hosted run cancelled before any
// step ran: the account shares 5 macOS slots across every repo, so a queued
// macOS job can wait past GitHub's queue limit and land as cancelled with no
// runner. Until now the only recovery was a manual `gh run rerun` hours
// later (#1576). A job is rerun at most once: only a run still at attempt 1
// qualifies, so a job cancelled again stops there (the #1576 pivot) and a job
// with a failed step is never rerun at all.
//
// The caller scopes which runs reach this script: macos-rerun.yml watches the
// two workflows that own macOS jobs (pinned in src/docs/ci-workflows.test.ts)
// and macos-rerun.test.ts pins this decision. The script trusts a job's
// labels, not its workflow, to say it needs a macOS runner.

const MACOS_LABEL = /^macos-/;

function githubList(endpoint, paginate = false) {
  try {
    const pagination = paginate ? ["--paginate", "--slurp"] : [];
    const output = execFileSync("gh", ["api", ...pagination, endpoint], {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(output);
    return paginate ? parsed : [parsed];
  } catch {
    throw new Error("Unable to read the GitHub Actions run.");
  }
}

function githubPost(endpoint) {
  try {
    execFileSync("gh", ["api", "-X", "POST", endpoint], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(`Unable to rerun job through ${endpoint}.`);
  }
}

function verifiedRows(pages, field) {
  const total = pages[0]?.total_count;
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !pages.every((page) => page?.total_count === total && Array.isArray(page[field]))
  ) {
    throw new Error("GitHub run pages did not agree on the job count.");
  }
  const rows = pages.flatMap((page) => page[field]);
  if (rows.length !== total) {
    throw new Error("GitHub returned an incomplete job list.");
  }
  return rows;
}

function watchedRunId(eventPath) {
  let event;
  try {
    event = JSON.parse(readFileSync(eventPath, "utf8"));
  } catch {
    throw new Error("The workflow_run event payload is unreadable.");
  }
  const id = event?.workflow_run?.id;
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new Error("The workflow_run event payload has no run id.");
  }
  return id;
}

function verifyJobIdentity(job, run, seen) {
  if (
    !Number.isSafeInteger(job?.id) ||
    job.id < 1 ||
    seen.has(job.id) ||
    job.run_id !== run.id ||
    typeof job.name !== "string" ||
    !job.name ||
    !Number.isSafeInteger(job.run_attempt) ||
    job.run_attempt < 1 ||
    job.run_attempt > run.run_attempt
  ) {
    throw new Error("The run contains a job with an unverified identity or attempt.");
  }
  seen.add(job.id);
}

function isMacosJob(job) {
  return Array.isArray(job.labels) && job.labels.some((label) => MACOS_LABEL.test(label));
}

function skipReason(job, run) {
  if (job.status !== "completed") return `status is ${String(job.status)}`;
  if (job.conclusion !== "cancelled") return `conclusion is ${String(job.conclusion)}`;
  if (!Array.isArray(job.steps)) {
    throw new Error(`The job ${job.name} is missing its step list.`);
  }
  if (job.steps.length > 0) return "cancelled after steps ran";
  if (run.run_attempt > 1) return "run already rerun once";
  return null;
}

function planReruns(run, jobs) {
  if (!Number.isSafeInteger(run?.id) || run.id < 1) {
    throw new Error("The run is missing a unique ID.");
  }
  if (!Number.isSafeInteger(run?.run_attempt) || run.run_attempt < 1) {
    throw new Error("The run is missing its attempt number.");
  }
  if (!Array.isArray(jobs)) {
    throw new Error("The run is missing its job list.");
  }

  const seen = new Set();
  const rerunJobs = [];
  const skippedJobs = [];
  for (const job of jobs) {
    verifyJobIdentity(job, run, seen);
    if (!isMacosJob(job)) continue;
    const reason = skipReason(job, run);
    if (reason) {
      skippedJobs.push({ id: job.id, name: job.name, reason });
    } else {
      rerunJobs.push({ id: job.id, name: job.name });
    }
  }

  return {
    run_id: run.id,
    run_attempt: run.run_attempt,
    rerun_jobs: rerunJobs,
    skipped_jobs: skippedJobs,
    // A macOS job cancelled with 0 steps on a run at attempt 2 or later is an
    // automatic rerun that was cancelled again: the #1576 pivot metric.
    retry_cancelled: skippedJobs.filter((job) => job.reason === "run already rerun once").length,
  };
}

function main(args) {
  const fixture = args[0] === "--fixture" && args.length === 2 ? args[1] : null;
  if (fixture) {
    const input = JSON.parse(readFileSync(fixture, "utf8"));
    return planReruns(input.run, input.jobs);
  }

  const repoIndex = args.indexOf("--repo");
  const rerun = args.includes("--rerun");
  const eventIndex = args.indexOf("--event");
  const eventPath = eventIndex > -1 ? args[eventIndex + 1] : process.env.GITHUB_EVENT_PATH;
  const repo = repoIndex > -1 ? args[repoIndex + 1] : null;
  if (repoIndex === -1 || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? "") || !eventPath) {
    throw new Error(
      "Usage: rerun-cancelled-macos-jobs.mjs --repo OWNER/REPO [--event FILE] [--rerun] or --fixture FILE",
    );
  }

  const root = `repos/${repo}/actions`;
  const runId = watchedRunId(eventPath);
  const run = githubList(`${root}/runs/${runId}`)[0];
  const jobs = verifiedRows(githubList(`${root}/runs/${runId}/jobs?filter=all&per_page=100`, true), "jobs");
  const plan = planReruns(run, jobs);
  if (rerun) {
    for (const job of plan.rerun_jobs) {
      githubPost(`${root}/jobs/${job.id}/rerun`);
    }
  }
  return plan;
}

try {
  console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(`No macOS rerun. ${error.message}`);
  process.exitCode = 1;
}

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
// A deliberate cancel must never restart work someone stopped, so a job is
// rerun only when its check-run annotation says no runner acquired it (the
// signal ci-watch-fail-fast.sh already trusts). An annotation that is absent
// or unreadable means no rerun; the reason lands in the plan JSON.
//
// The caller scopes which runs reach this script: macos-rerun.yml watches the
// two workflows that own macOS jobs (pinned in src/docs/ci-workflows.test.ts)
// and macos-rerun.test.ts pins this decision. The script trusts a job's
// labels, not its workflow, to say it needs a macOS runner.

const MACOS_LABEL = /^macos-/;
// The annotation GitHub adds when it reaps a job no hosted runner acquired
// (pinned in hooks/lib/ci-watch-fail-fast.test.sh).
const CAPACITY_ANNOTATION = /not acquired by runner/i;
// Conclusions `rerun-failed-jobs` restarts; a run with any other job in this
// set must not use that endpoint, or the rerun would touch a real failure.
const RERUNNABLE = new Set(["failure", "cancelled", "timed_out"]);

function github(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function githubList(endpoint, paginate = false) {
  try {
    const pagination = paginate ? ["--paginate", "--slurp"] : [];
    const parsed = JSON.parse(github(["api", ...pagination, endpoint]));
    return paginate ? parsed : [parsed];
  } catch {
    throw new Error("Unable to read the GitHub Actions run.");
  }
}

function githubPost(endpoint) {
  try {
    github(["api", "-X", "POST", endpoint]);
  } catch (error) {
    const status = /HTTP \d{3}/i.exec(String(error?.stderr ?? ""))?.[0];
    throw new Error(`Unable to rerun through ${endpoint}${status ? ` (${status})` : ""}.`);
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

function annotationMessages(checkRunUrl) {
  const parsed = JSON.parse(github(["api", `${checkRunUrl}/annotations`]));
  if (!Array.isArray(parsed)) {
    throw new Error("The check-run annotations are not a list.");
  }
  return parsed.map((annotation) => annotation?.message).filter((m) => typeof m === "string");
}

/** Reads annotations for a job: {messages}, {unreadable: true} or {noUrl: true}. */
function liveAnnotations(job) {
  if (typeof job.check_run_url !== "string" || !job.check_run_url.startsWith("https://api.github.com/")) {
    return { noUrl: true };
  }
  try {
    return { messages: annotationMessages(job.check_run_url) };
  } catch {
    return { unreadable: true };
  }
}

/** Fixture-mode annotations: maps a check-run URL to messages or "unreadable". */
function fixtureAnnotations(map) {
  return (job) => {
    if (typeof job.check_run_url !== "string" || !job.check_run_url) {
      return { noUrl: true };
    }
    const value = map?.[job.check_run_url];
    if (value === "unreadable") return { unreadable: true };
    if (!Array.isArray(value)) return { messages: [] };
    return { messages: value.filter((m) => typeof m === "string") };
  };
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

function skipReason(job, run, annotations) {
  if (job.status !== "completed") return `status is ${String(job.status)}`;
  if (job.conclusion !== "cancelled") return `conclusion is ${String(job.conclusion)}`;
  if (!Array.isArray(job.steps)) {
    throw new Error(`The job ${job.name} is missing its step list.`);
  }
  if (job.steps.length > 0) return "cancelled after steps ran";
  if (run.run_attempt > 1) return "run already rerun once";
  const signal = annotations(job);
  if (signal.noUrl) return "no check-run URL";
  if (signal.unreadable) return "annotations unreadable";
  if (!signal.messages.some((message) => CAPACITY_ANNOTATION.test(message))) {
    return "no runner-capacity annotation";
  }
  return null;
}

function planReruns(run, jobs, annotations) {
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
    const reason = skipReason(job, run, annotations);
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

/**
 * The rerun requests for the plan. Several eligible jobs with no other failed
 * job go through one `rerun-failed-jobs` call, so the posts cannot stale each
 * other; otherwise each eligible job is rerun by itself and a real failure is
 * never touched.
 */
function rerunRequests(repo, run, jobs, plan) {
  if (plan.rerun_jobs.length === 0) return [];
  const eligible = new Set(plan.rerun_jobs.map((job) => job.id));
  const otherFailed = jobs.some((job) => RERUNNABLE.has(job.conclusion ?? "") && !eligible.has(job.id));
  if (plan.rerun_jobs.length > 1 && !otherFailed) {
    return [`repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`];
  }
  return plan.rerun_jobs.map((job) => `repos/${repo}/actions/jobs/${job.id}/rerun`);
}

function main(args) {
  const fixture = args[0] === "--fixture" && args.length === 2 ? args[1] : null;
  if (fixture) {
    const input = JSON.parse(readFileSync(fixture, "utf8"));
    const repo = typeof input.repo === "string" ? input.repo : "example/repo";
    const plan = planReruns(input.run, input.jobs, fixtureAnnotations(input.annotations));
    plan.rerun_requests = rerunRequests(repo, input.run, input.jobs, plan);
    return plan;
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
  const plan = planReruns(run, jobs, liveAnnotations);
  plan.rerun_requests = rerunRequests(repo, run, jobs, plan);
  if (rerun) {
    for (const endpoint of plan.rerun_requests) {
      githubPost(endpoint);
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

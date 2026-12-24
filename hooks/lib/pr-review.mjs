// The S05 review rule (revamp/STORIES.md): the one place that reads and writes PR-REVIEW comments.
// `ready` guards a merge; story S05 and its gauges run `check` over merged-PR lists.
// It lives in hooks/lib so sync deploys it beside the pr-merge-review-record hook.
// People and agents run it as revamp/pr-review.mjs.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const footer = "---\n_🤖 Written by an agent, not Fyodor. Ping me if this looks off._";
const verdicts = ["approve", "changes"];
// A hosted id needs a version digit, so `claude-code` and `gpt-review` are refused. Kimi also
// uses `kimi-code/name` and `k3`; Ollama uses `[namespace/]name:tag`.
const modelId = new RegExp(
  `^(?:${[
    String.raw`(?:claude|gpt|kimi)-[a-z._-]*\d[a-z0-9._-]*(?:\[1m\])?`,
    String.raw`o\d(?:-[a-z0-9.-]+)?`,
    String.raw`k\d[a-z0-9._-]*`,
    "kimi-code/[a-z0-9][a-z0-9._-]*",
    String.raw`(?:[\w.-]+/)*[\w.-]+:[\w.-]+`,
  ].join("|")})$`,
);
const prFields =
  "number,title,author,headRefOid,headRefName,isCrossRepository,closingIssuesReferences,comments,files,changedFiles,statusCheckRollup";
const usage = `Usage: node revamp/pr-review.mjs ready OWNER/REPO NUMBER
       node revamp/pr-review.mjs record OWNER/REPO NUMBER --head SHA --verdict approve|changes
         --findings FILE [--reviewer MODEL_ID] [--review-id ID]
       node revamp/pr-review.mjs check OWNER/REPO < merged-pr-list.json`;

function gh(args, input) {
  return execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 16_000_000, timeout: 60_000 });
}

export function riskyPatterns(repo, file = join(import.meta.dirname, "risky-paths.tsv")) {
  const [header, ...rows] = readFileSync(file, "utf8").trimEnd().split("\n");
  if (header !== "repo\tpath_regex\twhy") throw new Error(`${file} has the wrong header`);
  const wanted = repo.toLowerCase();
  return rows.flatMap((row) => {
    const [name, pattern, why] = row.split("\t");
    if (!name || !pattern || !why) throw new Error(`${file} has an incomplete row: ${row}`);
    return name.toLowerCase() === wanted || name === "*" ? [new RegExp(pattern, "i")] : [];
  });
}

// `gh pr view --json files` gives only the new path of a renamed file. The REST list gives both.
function restPaths(repo, number) {
  const names = ".[] | .filename, .previous_filename // empty";
  return gh(["api", "--paginate", `repos/${repo}/pulls/${number}/files?per_page=100`, "--jq", names]).split("\n");
}

// A list cut short may hide a risky path, so it counts as risky.
export function isRisky(pr, patterns, repo) {
  if (!Array.isArray(pr.files) || !Number.isInteger(pr.changedFiles)) throw new Error("No changed files read");
  const risky = (path) => patterns.some((re) => re.test(path));
  if (pr.changedFiles > pr.files.length || pr.files.some(({ path }) => risky(path))) return true;
  return restPaths(repo, pr.number).some(risky);
}

// Only the lines before the first blank line are fields, so findings cannot set one.
function parseReview(body) {
  const lines = (body ?? "").replaceAll("\r", "").trim().split("\n");
  if (lines[0] !== "PR-REVIEW v1") return null;
  const fields = {};
  for (const line of lines.slice(1)) {
    if (!line.trim()) break;
    const match = /^([A-Za-z ]+):\s*(.*?)\s*$/.exec(line);
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

function reviewProblem(pr, risky, authors) {
  const latest = new Map();
  for (const [index, comment] of (pr.comments ?? []).entries()) {
    if (!authors.includes(comment.author?.login)) continue;
    const fields = parseReview(comment.body);
    if (!fields || fields.Head !== pr.headRefOid || !/\S.*, fresh context$/.test(fields.Reviewer ?? "")) continue;
    latest.set(fields["Review id"] || `comment ${index}`, { id: fields["Review id"], verdict: fields.Verdict });
  }
  const reviews = [...latest.values()];
  if (reviews.some((r) => r.verdict !== "approve")) return "a review of the merged head does not approve it";
  if (!risky) return reviews.length ? null : "no review of the merged head";
  const ids = new Set(reviews.map((r) => r.id).filter(Boolean));
  return ids.size >= 2
    ? null
    : `a risky change needs two reviews of the merged head with two review ids, found ${ids.size}`;
}

// The file list costs API calls, so it is read only when a second review would change the answer.
function riskAwareReview(pr, { repo, patterns, authors }) {
  const strict = reviewProblem(pr, true, authors);
  if (!strict || isRisky(pr, patterns, repo)) return strict;
  return reviewProblem(pr, false, authors);
}

// A fork or another author can copy a train's title and branch name, so both must be the owner's own.
function isTrain(pr, owner) {
  if (!pr.title.startsWith("chore: merge train ") || !pr.headRefName?.startsWith("train/")) return false;
  return pr.isCrossRepository === false && pr.author?.login === owner;
}

function taskProblem(pr, repo, owner) {
  if (isTrain(pr, owner)) return null;
  const own = `https://github.com/${repo}/issues/`.toLowerCase();
  return (pr.closingIssuesReferences ?? []).some((ref) => ref.url?.toLowerCase().startsWith(own))
    ? null
    : `closes no issue in ${repo} that GitHub resolved`;
}

const outcome = (check) => (check.conclusion || check.state || "").toUpperCase();

// A re-run leaves its old result in the rollup. For each workflow and check name, a success that
// started last sets the older runs aside. A skipped or neutral run proves nothing, so after it
// only cancelled runs are set aside. When the last run cannot be told (no name, a missing or a
// shared start time), every run counts. A run that has not started can carry the year 1.
// Pairing by workflow name is safe while no workflow runs for both push and pull_request on a PR
// branch: a push run could then hide a red pull_request run. On 22 December 2026 none did in
// agentbrew, careerbrew, dotfiles or tasks.md.
function countedRuns(rollup) {
  const pairs = new Map();
  for (const [index, check] of rollup.entries()) {
    const pair = check.workflowName && check.name ? JSON.stringify([check.workflowName, check.name]) : index;
    pairs.set(pair, [...(pairs.get(pair) ?? []), check]);
  }
  return [...pairs.values()].flatMap((runs) => {
    const starts = runs.map(({ startedAt }) => (startedAt?.startsWith("0001-") ? NaN : Date.parse(startedAt)));
    const last = Math.max(...starts); // NaN when a time is missing, so no run equals it
    const newest = runs.filter((_, i) => starts[i] === last);
    if (newest.length !== 1) return runs;
    if (outcome(newest[0]) === "SUCCESS") return newest;
    return runs.filter((run) => run === newest[0] || outcome(run) !== "CANCELLED");
  });
}

function checkProblem(pr) {
  const results = countedRuns(pr.statusCheckRollup ?? []).map(outcome);
  if (!results.length) return "no check results";
  if (!results.every((r) => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(r))) return "a check did not pass";
  return results.includes("SUCCESS") ? null : "no check succeeded (all skipped or neutral)";
}

export function judge(pr, options) {
  const bot = pr.author?.is_bot === true;
  return {
    number: pr.number,
    bot,
    task: taskProblem(pr, options.repo, options.authors[0]),
    checks: checkProblem(pr),
    // A bot PR is not counted, so `check` reads no file list for it; `ready` still guards its merge.
    review: bot ? null : riskAwareReview(pr, options),
  };
}

function rule(repo) {
  const { REVAMP_APP_GH_OWNER: owner, REVAMP_REVIEW_BOT: bot } = process.env;
  return { repo, patterns: riskyPatterns(repo), authors: [owner || "fyodoriv", bot || "github-actions"] };
}

const view = (repo, number, fields) => JSON.parse(gh(["pr", "view", number, "--repo", repo, "--json", fields]));

function ready(repo, number) {
  const pr = view(repo, number, prFields);
  const options = rule(repo);
  const result = judge(pr, options);
  let missing = [result.task, result.checks, result.review];
  if (result.bot) {
    // A bot PR (release, dependency update) is not counted and needs no written task. Its tests
    // still have to pass, and a risky path still needs its two reviews.
    console.error("bot PR: reported, not counted");
    const strict = reviewProblem(pr, true, options.authors);
    missing = [result.checks, strict && isRisky(pr, options.patterns, repo) ? strict : null];
  }
  missing = missing.filter(Boolean);
  if (missing.length) throw new Error(`#${number} is not ready: ${missing.join("; ")}`);
  console.log(pr.headRefOid);
}

// Same pattern and grep as the pre-push leak check. No pattern means no post.
function assertNoLeak(text) {
  const file = process.env.OSS_READINESS_ENV_FILE || join(homedir(), ".config/oss-readiness/oss-readiness.env");
  const script = `[ ! -r "$1" ] || . "$1"
[ -n "$OSS_READINESS_INTERNAL_PATTERN" ] || exit 3
grep -icE -f <(printf '%s\\n' "$OSS_READINESS_INTERNAL_PATTERN")
[ $? -le 1 ]`;
  let count;
  try {
    count = execFileSync("bash", ["-c", script, "leak-check", file], { encoding: "utf8", input: text, stdio: "pipe" });
  } catch {
    throw new Error("The leak check could not run, so nothing was posted");
  }
  if (count.trim() !== "0") throw new Error("The leak check matched the comment text, so nothing was posted");
}

// Planners review, so a record with no --reviewer names the planner model (docs/worker-models.md).
function plannerModel() {
  try {
    const { settings } = JSON.parse(
      execFileSync("agentbrew", ["config", "--json"], { encoding: "utf8", stdio: "pipe", timeout: 60_000 }),
    );
    return settings.find(({ key }) => key === "plannerModel").value;
  } catch {
    throw new Error(
      "No plannerModel read from `agentbrew config`; pass --reviewer, for example --reviewer claude-opus-5-6",
    );
  }
}

function record(repo, number, options) {
  const { head, verdict, findings } = options;
  const id = options["review-id"] ?? randomUUID();
  if (!/^[0-9a-f]{40}$/.test(head ?? "") || !verdicts.includes(verdict) || !findings) throw new Error(usage);
  const reviewer = options.reviewer ?? plannerModel();
  if (!modelId.test(reviewer))
    throw new Error(
      `"${reviewer}" is not a model id; pass the model that reviewed, for example --reviewer claude-opus-5-6`,
    );
  if (/[\r\n]/.test(id)) throw new Error("--review-id must be one line");
  const list = readFileSync(findings, "utf8").trim();
  if (!list) throw new Error("The findings file is empty; say what was checked");
  const pr = view(repo, number, "headRefOid,files,changedFiles");
  const moved = (current) => {
    if (current !== head) throw new Error(`The head moved to ${current}; review that commit`);
  };
  moved(pr.headRefOid);
  const risk = isRisky({ ...pr, number }, riskyPatterns(repo), repo) ? "risky" : "normal";
  const body = `PR-REVIEW v1
Head: ${head}
Reviewer: ${reviewer}, fresh context
Review id: ${id}
Verdict: ${verdict}
Risk: ${risk}

${list}

${footer}`;
  assertNoLeak(body);
  moved(view(repo, number, "headRefOid").headRefOid);
  console.log(gh(["pr", "comment", number, "--repo", repo, "--body-file", "-"], body).trim());
}

function parseOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = /^--(head|verdict|reviewer|findings|review-id)$/.exec(args[i])?.[1];
    if (!name || args[i + 1] === undefined) throw new Error(usage);
    options[name] = args[i + 1];
  }
  return options;
}

function main([mode, repo, number, ...rest]) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error(usage);
  if (mode === "check" && !number) {
    const options = rule(repo);
    return console.log(JSON.stringify(JSON.parse(readFileSync(0, "utf8")).map((pr) => judge(pr, options))));
  }
  if (!/^[1-9]\d*$/.test(number ?? "")) throw new Error(usage);
  if (mode === "ready" && !rest.length) return ready(repo, number);
  if (mode === "record") return record(repo, number, parseOptions(rest));
  throw new Error(usage);
}

export function cli(args) {
  try {
    main(args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) cli(process.argv.slice(2));

// The S05 review rule (revamp/STORIES.md): the one place that reads and writes PR-REVIEW comments.
// `ready` guards a merge; story S05 and its gauges run `check` over merged-PR lists.
// It lives in hooks/lib so sync deploys it beside the pr-merge-review-record hook.
// People and agents run it as revamp/pr-review.mjs.
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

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
  "number,title,body,author,headRefOid,headRefName,isCrossRepository,closingIssuesReferences,comments,changedFiles,statusCheckRollup";

const fileFields = "headRefOid,changedFiles";
const usage = `Usage: node revamp/pr-review.mjs ready OWNER/REPO NUMBER
       node revamp/pr-review.mjs record OWNER/REPO NUMBER --head SHA --verdict approve|changes
         --findings FILE [--reviewer MODEL_ID] [--review-id ID] [--base SHA]
       node revamp/pr-review.mjs check OWNER/REPO < merged-pr-list.json
       node revamp/pr-review.mjs check-merged OWNER/REPO YYYY-MM-DDTHH:MM:SSZ`;

const ghOptions = { encoding: "utf8", maxBuffer: 16_000_000, timeout: 60_000 };
const exec = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const riskyFile = join(import.meta.dirname, "risky-paths.tsv");

async function gh(args) {
  return (await exec("gh", args, ghOptions)).stdout;
}

export function riskyPatterns(repo, file = riskyFile) {
  const [header, ...rows] = readFileSync(file, "utf8").trimEnd().split("\n");
  if (header !== "repo\tpath_regex\twhy") throw new Error(`${file} has the wrong header`);
  const wanted = repo.toLowerCase();
  return rows.flatMap((row) => {
    const [name, pattern, why] = row.split("\t");
    if (!name || !pattern || !why) throw new Error(`${file} has an incomplete row: ${row}`);
    return name.toLowerCase() === wanted || name === "*" ? [new RegExp(pattern, "i")] : [];
  });
}

async function restFiles(repo, number) {
  const filter = ".[] | [.filename, .previous_filename] | @json";
  const rows = await gh(["api", "--paginate", `repos/${repo}/pulls/${number}/files?per_page=100`, "--jq", filter]);
  return rows
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row));
}

async function trustedBase(repo, base, owner) {
  try {
    const { default_branch: branch } = JSON.parse(await gh(["api", `repos/${repo}`]));
    if (branch) {
      const comparison = JSON.parse(
        await gh(["api", `repos/${repo}/compare/${base}...${encodeURIComponent(branch)}?per_page=1`]),
      );
      if (["ahead", "identical"].includes(comparison.status) && comparison.merge_base_commit?.sha === base) return true;
    }
  } catch {
    // The default branch did not establish provenance. Check for an owned train.
  }
  try {
    const pages = JSON.parse(
      await gh(["api", "--paginate", "--slurp", `repos/${repo}/commits/${base}/pulls?per_page=100`]),
    );
    return pages
      .flat()
      .some(
        (pr) =>
          pr.user?.login === owner &&
          pr.head?.ref?.startsWith("train/") &&
          pr.head.repo?.full_name?.toLowerCase() === repo.toLowerCase(),
      );
  } catch {
    return false;
  }
}

async function reviewedPaths(repo, base, head, owner) {
  if (!sha.test(base) || base === head) return null;
  try {
    const comparison = JSON.parse(await gh(["api", `repos/${repo}/compare/${base}...${head}?per_page=1`]));
    const { files } = comparison;
    // GitHub returns up to 300 files. Check ancestry before using this smaller diff.
    if (
      comparison.status !== "ahead" ||
      comparison.merge_base_commit?.sha !== base ||
      !Array.isArray(files) ||
      files.length >= 300 ||
      files.some((file) => typeof file.filename !== "string")
    )
      return null;
    if (!(await trustedBase(repo, base, owner))) return null;
    return files.flatMap(({ filename, previous_filename }) =>
      previous_filename ? [filename, previous_filename] : [filename],
    );
  } catch {
    // A missing or unreadable comparison cannot narrow the file list.
    return null;
  }
}

function completeFiles(files, count) {
  return (
    Array.isArray(files) &&
    files.length === count &&
    files.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        (pair[1] === null || typeof pair[1] === "string"),
    ) &&
    new Set(files.map(([name]) => name)).size === count
  );
}

export async function isRisky(pr, { repo, patterns, authors, fileCache }, base) {
  const risky = (path) => patterns.some((re) => re.test(path));
  const reviewed = await reviewedPaths(repo, base, pr.headRefOid, authors[0]);
  if (reviewed) return reviewed.some(risky);
  const { changedFiles: count, number } = pr;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`#${number}: No changed files read`);
  const cached = fileCache?.read(pr);
  const files = cached ?? (await restFiles(repo, number));
  if (!completeFiles(files, count))
    throw new Error(`#${number}: changed-file list is unreadable (expected ${count}, read ${files.length})`);
  if (!cached) fileCache?.write(pr, files);
  return files.some((pair) => pair.some((path) => path !== null && risky(path)));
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

function currentReviews(pr, authors) {
  const latest = new Map();
  for (const [index, comment] of (pr.comments ?? []).entries()) {
    if (!authors.includes(comment.author?.login)) continue;
    const fields = parseReview(comment.body);
    if (!fields || fields.Head !== pr.headRefOid || !/\S.*, fresh context$/.test(fields.Reviewer ?? "")) continue;
    latest.set(fields["Review id"] || `comment ${index}`, {
      id: fields["Review id"],
      verdict: fields.Verdict,
      base: fields.Base,
    });
  }
  return [...latest.values()];
}

function reviewProblem(reviews, risky) {
  if (reviews.some((r) => r.verdict !== "approve")) return "a review of the merged head does not approve it";
  if (!risky) return reviews.length ? null : "no review of the merged head";
  const ids = new Set(reviews.map((r) => r.id).filter(Boolean));
  return ids.size >= 2
    ? null
    : `a risky change needs two reviews of the merged head with two review ids, found ${ids.size}`;
}

// The file list costs API calls, so it is read only when a second review would change the answer.
async function riskAwareReview(pr, options) {
  const reviews = currentReviews(pr, options.authors);
  const strict = reviewProblem(reviews, true);
  if (!strict || reviews.some(({ verdict }) => verdict !== "approve")) return strict;
  const base = reviews.length === 1 ? reviews[0].base : undefined;
  return (await isRisky(pr, options, base)) ? strict : reviewProblem(reviews, false);
}

// A fork or another author can copy a train's title and branch name, so both must be the owner's own.
function ownerTrain(pr, owner) {
  return pr.headRefName?.startsWith("train/") && pr.isCrossRepository === false && pr.author?.login === owner;
}

async function taskProblem(pr, repo, owner) {
  if (ownerTrain(pr, owner) && /^[a-z][a-z0-9-]*(?:\([^)]+\))?!?: \S/.test(pr.title)) return null;
  const own = `https://github.com/${repo}/issues/`.toLowerCase();
  if ((pr.closingIssuesReferences ?? []).some((ref) => ref.url?.toLowerCase().startsWith(own))) return null;
  const declared = (pr.body ?? "").matchAll(/^[ \t]*(?:[-*] +)?(?:Part of|Refs) +#([1-9]\d*)\b/gim);
  for (const number of new Set(Array.from(declared, (match) => Number(match[1])))) {
    try {
      const issue = JSON.parse(await gh(["api", `repos/${repo}/issues/${number}`]));
      if (issue.number === number && !issue.pull_request) return null;
    } catch (error) {
      if (!error.stderr?.includes("HTTP 404")) throw error;
    }
  }
  return `closes no issue in ${repo} that GitHub resolved and has no valid Part of or Refs reference`;
}

const outcome = (check) => (check.conclusion || check.state || "").toUpperCase();
const checkKey = ({ workflowName, name }) => (workflowName && name ? JSON.stringify([workflowName, name]) : null);
const startTime = ({ startedAt }) => (startedAt?.startsWith("0001-") ? NaN : Date.parse(startedAt));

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
    const pair = checkKey(check) ?? index;
    pairs.set(pair, [...(pairs.get(pair) ?? []), check]);
  }
  return [...pairs.values()].flatMap((runs) => {
    const starts = runs.map(startTime);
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

export async function judge(pr, options) {
  const bot = pr.author?.is_bot === true;
  return {
    number: pr.number,
    bot,
    task: bot ? null : await taskProblem(pr, options.repo, options.authors[0]),
    checks: checkProblem(pr),
    // A bot PR is not counted, so `check` reads no file list for it; `ready` still guards its merge.
    review: bot ? null : await riskAwareReview(pr, options),
  };
}

function rule(repo) {
  const { REVAMP_APP_GH_OWNER: owner, REVAMP_REVIEW_BOT: bot } = process.env;
  return { repo, patterns: riskyPatterns(repo), authors: [owner || "fyodoriv", bot || "github-actions"] };
}

const view = async (repo, number, fields) =>
  JSON.parse(await gh(["pr", "view", String(number), "--repo", repo, "--json", fields]));

async function ready(repo, number) {
  const pr = await view(repo, number, prFields);
  const options = rule(repo);
  const result = await judge(pr, options);
  let missing = [result.task, result.checks, result.review];
  if (result.bot) {
    // A bot PR (release, dependency update) is not counted and needs no written task. Its tests
    // still have to pass, and a risky path still needs its two reviews.
    console.error("bot PR: reported, not counted");
    const strict = reviewProblem(currentReviews(pr, options.authors), true);
    missing = [result.checks, strict && (await isRisky(pr, options)) ? strict : null];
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

async function record(repo, number, options) {
  const { head, base, verdict, findings } = options;
  const id = options["review-id"] ?? randomUUID();
  if (
    !sha.test(head ?? "") ||
    (base !== undefined && (!sha.test(base) || base === head)) ||
    !verdicts.includes(verdict) ||
    !findings
  )
    throw new Error(usage);
  const reviewer = options.reviewer ?? plannerModel();
  if (!modelId.test(reviewer))
    throw new Error(
      `"${reviewer}" is not a model id; pass the model that reviewed, for example --reviewer claude-opus-5-6`,
    );
  if (/[\r\n]/.test(id)) throw new Error("--review-id must be one line");
  const list = readFileSync(findings, "utf8").trim();
  if (!list) throw new Error("The findings file is empty; say what was checked");
  const pr = await view(repo, number, fileFields);
  const moved = (current) => {
    if (current !== head) throw new Error(`The head moved to ${current}; review that commit`);
  };
  moved(pr.headRefOid);
  const risk = (await isRisky({ ...pr, number }, rule(repo), base)) ? "risky" : "normal";
  const body = `PR-REVIEW v1
Head: ${head}${base ? `\nBase: ${base}` : ""}
Reviewer: ${reviewer}, fresh context
Review id: ${id}
Verdict: ${verdict}
Risk: ${risk}

${list}

${footer}`;
  assertNoLeak(body);
  moved((await view(repo, number, "headRefOid")).headRefOid);
  console.log(
    execFileSync("gh", ["pr", "comment", number, "--repo", repo, "--body-file", "-"], {
      ...ghOptions,
      input: body,
    }).trim(),
  );
}

function parseOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = /^--(head|base|verdict|reviewer|findings|review-id)$/.exec(args[i])?.[1];
    if (!name || args[i + 1] === undefined) throw new Error(usage);
    options[name] = args[i + 1];
  }
  return options;
}

// Keep at most six individual PR reads in flight. Each GraphQL page reads only
// merge metadata, which also identifies a cached judgment without a PR view.
async function inBatches(items, read) {
  const results = [];
  for (let start = 0; start < items.length; start += 6) {
    results.push(...(await Promise.all(items.slice(start, start + 6).map(read))));
  }
  return results;
}

const mergedSearch = `query($filter: String!, $endCursor: String) {
  search(query: $filter, type: ISSUE, first: 15, after: $endCursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number headRefOid mergedAt } }
  }
}`;

async function listMerged(repo, since) {
  const pages = JSON.parse(
    await gh([
      "api",
      "graphql",
      "--paginate",
      "--slurp",
      "-f",
      `query=${mergedSearch}`,
      "-f",
      `filter=repo:${repo} is:pr is:merged merged:>=${since}`,
    ]),
  );
  const searches = pages.map(({ data }) => data?.search);
  const prs = searches.flatMap((search) => search?.nodes ?? []);
  if (
    !searches.length ||
    searches.some((search) => !Array.isArray(search?.nodes) || search.issueCount !== prs.length) ||
    searches.at(-1).pageInfo?.hasNextPage !== false ||
    new Set(prs.map((pr) => pr?.number)).size !== prs.length ||
    prs.some((pr) => !Number.isSafeInteger(pr?.number) || !sha.test(pr.headRefOid) || !(pr.mergedAt >= since))
  ) {
    throw new Error("Some merged PRs were not read");
  }
  return prs;
}

function mergedFileCache(repo) {
  const hash = createHash("sha256")
    .update(readFileSync(import.meta.filename))
    .update(readFileSync(riskyFile))
    .digest("hex");
  const root = join(process.env.REVAMP_HOME || homedir(), ".cache", "agentbrew", "s05-review", repo.replace("/", "+"));
  const path = (pr) => join(root, `${pr.number}.json`);
  const key = (pr) => `${pr.number}:${pr.headRefOid}:${hash}`;
  return {
    read(pr) {
      try {
        const entry = JSON.parse(readFileSync(path(pr), "utf8"));
        if (entry.key === key(pr) && completeFiles(entry.files, pr.changedFiles)) return entry.files;
      } catch {
        // A missing or invalid entry needs a fresh file list.
      }
    },
    write(pr, files) {
      const file = path(pr);
      const temp = `${file}.${randomUUID()}`;
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        writeFileSync(temp, JSON.stringify({ key: key(pr), files }), { mode: 0o600 });
        renameSync(temp, file);
      } catch {
        // A cache write error does not change the judgment.
        try {
          rmSync(temp, { force: true });
        } catch {}
      }
    },
  };
}

// Read the commits introduced by each train once per report. Comparing immutable
// heads excludes older changes already on the base, even after the branch moves.
async function trainHeads(repo, pr) {
  const { baseRefOid: base, headRefOid: head } = pr;
  if (!sha.test(base) || !sha.test(head)) return new Set();
  const range = `repos/${repo}/compare/${base}...${head}?per_page=100`;
  const commits = await gh(["api", "--paginate", range, "--jq", ".commits[].sha"]);
  return new Set(
    commits
      .trim()
      .split("\n")
      .filter((oid) => sha.test(oid)),
  );
}

function memberChecks(runs, trains) {
  const green = trains.filter((train) => !train.result.checks);
  if (!green.length) return "a check did not pass";
  const latest = new Map();
  for (const train of green) {
    for (const run of train.runs) {
      const key = checkKey(run);
      const time = startTime(run);
      if (key && outcome(run) === "SUCCESS" && time > (latest.get(key) ?? -Infinity)) latest.set(key, time);
    }
  }
  for (const run of runs) {
    if (["SUCCESS", "SKIPPED", "NEUTRAL", "CANCELLED"].includes(outcome(run))) continue;
    // Unknown times and ties cannot establish a newer success.
    if (!(latest.get(checkKey(run)) > startTime(run))) return "a check did not pass";
  }
  return null;
}

// Only merged reports share checks. Keep each PR's own review and task, and
// release comments and file lists after judging each batch.
async function judgeMerged(items, options, read = (pr) => pr) {
  const rows = await inBatches(items, async (item) => {
    const pr = await read(item);
    const result = await judge(pr, options);
    const sameRepo = (pr.repo ?? options.repo).toLowerCase() === options.repo.toLowerCase();
    const head = pr.mergedAt && sameRepo && !result.bot ? pr.headRefOid : null;
    const runs = countedRuns(pr.statusCheckRollup ?? []);
    const owner = options.authors[0];
    if (!head || !ownerTrain(pr, owner)) return { result, head, runs };
    const members = pr.mergedBy?.login === owner ? await trainHeads(options.repo, pr) : null;
    // A train can itself be a member. Only its own checks can supply credit
    // to other PRs, so keep this result unchanged when judging the outer train.
    return { result, head, members, runs };
  });
  const trains = rows.filter((row) => row.members);
  return rows.map((pr) => {
    const { result, head, members, runs } = pr;
    if (!head || (members && !result.checks)) return result;
    const matches = trains.filter((row) => row !== pr && row.members.has(head));
    return matches.length ? { ...result, checks: memberChecks(runs, matches) } : result;
  });
}

async function checkMerged(repo, since) {
  const prs = await listMerged(repo, since);
  const options = { ...rule(repo), fileCache: mergedFileCache(repo) };
  return judgeMerged(prs, options, async ({ number, headRefOid, mergedAt }) => {
    const pr = await view(repo, number, `${prFields},baseRefOid,mergedBy`);
    if (pr.number !== number || pr.headRefOid !== headRefOid)
      throw new Error(`#${number}: merged head changed during the read`);
    return { ...pr, mergedAt };
  });
}

async function main([mode, repo, number, ...rest]) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error(usage);
  if (mode === "check" && !number) {
    return console.log(JSON.stringify(await judgeMerged(JSON.parse(readFileSync(0, "utf8")), rule(repo))));
  }
  if (mode === "check-merged" && !rest.length && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(number ?? "")) {
    return console.log(JSON.stringify(await checkMerged(repo, number)));
  }
  if (!/^[1-9]\d*$/.test(number ?? "")) throw new Error(usage);
  if (mode === "ready" && !rest.length) return ready(repo, number);
  if (mode === "record") return record(repo, number, parseOptions(rest));
  throw new Error(usage);
}

export async function cli(args) {
  try {
    await main(args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) cli(process.argv.slice(2));

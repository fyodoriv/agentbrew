// The S05 review rule (revamp/STORIES.md): the one place that reads and writes PR-REVIEW comments.
// `ready` guards a merge; story S05 and its gauges run `check-merged` over the eligible window.
// It lives in hooks/lib so sync deploys it beside the pr-merge-review-record hook.
// People and agents run it as revamp/pr-review.mjs.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

const fileFields = "headRefOid,changedFiles,body";
const usage = `Usage: node revamp/pr-review.mjs ready OWNER/REPO NUMBER
       node revamp/pr-review.mjs session
       node revamp/pr-review.mjs record OWNER/REPO NUMBER --head SHA --verdict approve|changes
         --findings FILE [--reviewer MODEL_ID] [--review-id ID] [--base SHA]
       node revamp/pr-review.mjs check OWNER/REPO < merged-pr-list.json
       node revamp/pr-review.mjs check-merged OWNER/REPO YYYY-MM-DDTHH:MM:SSZ [UNTIL_UTC]`;

const ghOptions = { encoding: "utf8", maxBuffer: 16_000_000, timeout: 60_000 };
const exec = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const riskyFile = join(import.meta.dirname, "risky-paths.tsv");

const auditTimeoutMs = 300_000;

async function gh(args, options = ghOptions) {
  return (await exec("gh", args, options)).stdout;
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

async function restFiles(repo, number, commit = false) {
  const filter = (commit ? ".files[]" : ".[]") + " | [.filename, .previous_filename] | @json";
  const endpoint = commit ? `commits/${number}` : `pulls/${number}/files`;
  const rows = await gh(["api", "--paginate", `repos/${repo}/${endpoint}?per_page=100`, "--jq", filter]);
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

async function fullFiles(pr, { repo, fileCache }) {
  const { changedFiles: count, number } = pr;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`#${number}: No changed files read`);
  const cached = fileCache?.read(pr);
  const files = cached ?? (await restFiles(repo, number));
  if (!completeFiles(files, count))
    throw new Error(`#${number}: changed-file list is unreadable (expected ${count}, read ${files.length})`);
  if (!cached) fileCache?.write(pr, files);
  return files;
}

export async function isRisky(pr, options, base) {
  const risky = (path) => options.patterns.some((re) => re.test(path));
  const reviewed = await reviewedPaths(options.repo, base, pr.headRefOid, options.authors[0]);
  if (reviewed) return reviewed.some(risky);
  const files = await fullFiles(pr, options);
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

// One short id for each agent session. It joins every id the environment holds: a Codex reviewer
// that a Claude author started inherits the author's id beside its own.
const sessionVariables = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"];
const validSession = (id) => /^[0-9a-f]{12}$/.test(id ?? "");
function sessionId() {
  const ids = sessionVariables.map((name) => process.env[name] ?? "");
  return ids.some(Boolean) ? createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 12) : null;
}

// With an `Author session:` line in the PR body, an approval counts only from another session.
// The line stops a mistake, not a forgery. A `changes` verdict always counts.
// A line that does not hold exactly one id is unreadable, and then no approval counts.
const unreadable = "unreadable";
function authorSession(pr) {
  const lines = (pr.body ?? "").split(/\r?\n/).filter((line) => /^[\s>*_-]*author session[\s*_]*:/i.test(line));
  if (!lines.length) return null;
  const ids = new Set(lines.map((line) => /^Author session:[ \t]*([0-9a-f]{12})[ \t]*$/.exec(line)?.[1]));
  return (ids.size === 1 && [...ids][0]) || unreadable;
}
const ownApproval = (author, fields) =>
  Boolean(author) &&
  fields.Verdict === "approve" &&
  (author === unreadable || !validSession(fields.Session) || fields.Session === author);

// The fields of a saved review of this head by a counted author with fresh context, or null.
function headReview(pr, comment, authors) {
  const fields = authors.includes(comment.author?.login) ? parseReview(comment.body) : null;
  return fields?.Head === pr.headRefOid && /\S.*, fresh context$/.test(fields.Reviewer ?? "") ? fields : null;
}

function currentReviews(pr, authors) {
  const latest = new Map();
  const author = authorSession(pr);
  for (const [index, comment] of (pr.comments ?? []).entries()) {
    const fields = headReview(pr, comment, authors);
    if (!fields || ownApproval(author, fields)) continue;
    latest.set(fields["Review id"] || `comment ${index}`, {
      id: fields["Review id"],
      verdict: fields.Verdict,
      approvedAt: Date.parse(comment.createdAt),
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
  const problem = await reviewsProblem(pr, options);
  if (!problem) return null;
  const author = authorSession(pr);
  if (author === unreadable)
    return `${problem} (no approval counts: the PR body needs one line "Author session: ID" with the ID from \`pr-review.mjs session\` and nothing else)`;
  const ignored = (pr.comments ?? []).filter((comment) => {
    const fields = headReview(pr, comment, options.authors);
    return fields && ownApproval(author, fields);
  }).length;
  if (!ignored) return problem;
  return `${problem} (ignored ${ignored} approval${ignored === 1 ? "" : "s"} from the author's own session or with no session or an invalid ID)`;
}

async function reviewsProblem(pr, options) {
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
  const runs = countedRuns(pr.statusCheckRollup ?? []);
  // A draft job can have a different name from every job in the full run on this head.
  const gates = runs.filter((run) => run.name === "local-gate" && outcome(run) === "SUCCESS");
  const results = runs
    .filter((run) => {
      if (outcome(run) !== "CANCELLED" || !checkKey(run)) return true;
      return !gates.some((gate) => gate.workflowName === run.workflowName && startTime(run) < startTime(gate));
    })
    .map(outcome);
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

function checkRecordSession(pr, verdict, session) {
  if (session !== null && !validSession(session))
    throw new Error("Expected 12 lowercase hex digits for the session ID");
  const author = authorSession(pr);
  if (verdict === "approve" && author === unreadable)
    throw new Error("Fix Author session: use one ID from `pr-review.mjs session` (12 lowercase hex digits)");
  if (verdict === "approve" && author && !session)
    throw new Error("No reviewer session ID. Run record in the agent session that reviewed the change.");
}

async function record(repo, number, options) {
  const { head, base, verdict, findings } = options;
  const id = options["review-id"] ?? randomUUID();
  const session = sessionId();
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
  checkRecordSession(pr, verdict, session);
  const moved = (current) => {
    if (current !== head) throw new Error(`The head moved to ${current}; review that commit`);
  };
  moved(pr.headRefOid);
  const risk = (await isRisky({ ...pr, number }, rule(repo), base)) ? "risky" : "normal";
  const body = `PR-REVIEW v1
Head: ${head}${base ? `\nBase: ${base}` : ""}
Reviewer: ${reviewer}, fresh context
Review id: ${id}${session ? `\nSession: ${session}` : ""}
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

// Keep at most six individual PR reads in flight.
async function inBatches(items, read) {
  const results = [];
  for (let start = 0; start < items.length; start += 6) {
    results.push(...(await Promise.all(items.slice(start, start + 6).map(read))));
  }
  return results;
}

const searchPageSize = 100;
const searchCap = 1_000;
const maxSearchRequests = 256;
const maxMergedPrs = 5_000;
const searchOptions = { ...ghOptions, maxBuffer: 128_000 };
const mergedSearch = `query($filter: String!, $endCursor: String) {
  search(query: $filter, type: ISSUE, first: ${searchPageSize}, after: $endCursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number headRefOid mergedAt } }
  }
}`;

const utcSecond = (epoch) => new Date(epoch * 1000).toISOString().replace(".000Z", "Z");

function epochSecond(value) {
  if (typeof value !== "string") return NaN;
  const epoch = Date.parse(value) / 1000;
  return Number.isFinite(epoch) && utcSecond(epoch) === value ? epoch : NaN;
}

const unreadableSearch = (why) => new Error(`Some merged PRs were not read: ${why}`);

function validMergeRow(pr, first, last) {
  const at = epochSecond(pr?.mergedAt);
  return (
    Number.isSafeInteger(pr?.number) &&
    pr.number > 0 &&
    typeof pr.headRefOid === "string" &&
    sha.test(pr.headRefOid) &&
    at >= first &&
    at <= last
  );
}

function safeNextCursor(pageInfo, more, cursors) {
  if (pageInfo?.hasNextPage !== more) throw unreadableSearch("inconsistent pagination");
  const cursor = pageInfo.endCursor;
  // Remember every cursor in this range and validate it before passing it to gh.
  if (
    cursor != null &&
    (typeof cursor !== "string" ||
      !cursor.length ||
      cursor.length > 512 ||
      /[\p{Cc}\p{Z}\s]/u.test(cursor) ||
      cursors.has(cursor))
  )
    throw unreadableSearch("invalid or repeated search cursor");
  if (!more) return null;
  if (!cursor) throw unreadableSearch("missing search cursor");
  cursors.add(cursor);
  return cursor;
}

async function mergedPage(filter, cursor, expected, readCount) {
  const args = ["api", "graphql", "-f", `query=${mergedSearch}`, "-f", `filter=${filter}`];
  if (cursor) args.push("-f", `endCursor=${cursor}`);
  const response = JSON.parse(await gh(args, searchOptions));
  if (response?.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length))
    throw unreadableSearch("GraphQL returned errors");

  const { nodes, issueCount, pageInfo } = response?.data?.search ?? {};
  if (!Number.isSafeInteger(issueCount) || issueCount < 0 || (expected !== undefined && expected !== issueCount))
    throw unreadableSearch("invalid or changing search count");
  if (issueCount > maxMergedPrs) throw unreadableSearch("PR detail budget exceeded");
  if (!Array.isArray(nodes) || nodes.length !== Math.min(searchPageSize, issueCount - readCount))
    throw unreadableSearch("missing search rows");
  return { nodes, issueCount, pageInfo };
}

async function listMerged(repo, since, until) {
  const start = epochSecond(since);
  const end = epochSecond(until);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw unreadableSearch("invalid UTC range");
  if (start > end) return [];

  let requests = 0;
  const prs = new Map();

  async function readPages(first, last) {
    const filter = `repo:${repo} is:pr is:merged merged:${utcSecond(first)}..${utcSecond(last)}`;
    const cursors = new Set();
    const rows = new Map();
    let expected;
    let cursor;
    do {
      if (++requests > maxSearchRequests) throw unreadableSearch("search request budget exceeded");
      const { nodes, issueCount, pageInfo } = await mergedPage(filter, cursor, expected, rows.size);
      expected = issueCount;
      for (const pr of nodes) {
        if (!validMergeRow(pr, first, last) || rows.has(pr.number))
          throw unreadableSearch("invalid or duplicate search row");
        rows.set(pr.number, pr);
      }
      cursor = safeNextCursor(pageInfo, rows.size < expected, cursors);
    } while (cursor && expected < searchCap);
    return { expected, rows };
  }

  async function readSplit(first, last, expected, sample) {
    if (first === last) throw unreadableSearch("search cap reached in one second");
    const middle = first + Math.floor((last - first) / 2);
    const count = (await readRange(first, middle)) + (await readRange(middle + 1, last));
    if (count < expected || (expected > searchCap && count !== expected))
      throw unreadableSearch("split ranges disagree with the search count");
    for (const [number, pr] of sample) {
      const found = prs.get(number);
      if (!found || found.headRefOid !== pr.headRefOid || found.mergedAt !== pr.mergedAt)
        throw unreadableSearch("split ranges lost or changed a search row");
    }
    return count;
  }

  async function readRange(first, last) {
    const { expected, rows } = await readPages(first, last);
    // A total of exactly 1,000 might be capped. Split into disjoint inclusive seconds.
    if (expected >= searchCap) return readSplit(first, last, expected, rows);
    for (const [number, pr] of rows) {
      if (prs.has(number)) throw unreadableSearch("duplicate PR across search ranges");
      if (prs.size >= maxMergedPrs) throw unreadableSearch("PR detail budget exceeded");
      prs.set(number, pr);
    }
    return rows.size;
  }

  await readRange(start, end);
  return [...prs.values()];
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
async function trainHistory(repo, pr) {
  const { baseRefOid: base, headRefOid: head } = pr;
  const incomplete = (reason) => new Error(`#${pr.number}: incomplete train comparison (${reason})`);
  if (!sha.test(base) || !sha.test(head)) throw incomplete("invalid head or base");
  const range = `repos/${repo}/compare/${base}...${head}?per_page=100`;
  const filter =
    '(["range",.merge_base_commit.sha,.total_commits] | @tsv), ' +
    '(.commits[] | [.sha,.parents[0].sha,(.parents|length),(.commit.message|split("\\n")[0]),.commit.committer.date,.parents[1].sha] | @tsv)';
  const commits = await gh(["api", "--paginate", range, "--jq", filter]);
  const members = new Map();
  let mergeBase;
  let total;
  for (const line of commits.trimEnd().split("\n")) {
    const [oid, parent, count, subject, date, merged] = line.split("\t");
    if (oid === "range") {
      const size = Number(count);
      if (!sha.test(parent) || !/^\d+$/.test(count) || !Number.isSafeInteger(size))
        throw incomplete("invalid range metadata");
      if (mergeBase && (mergeBase !== parent || total !== size)) throw incomplete("range changed between pages");
      mergeBase = parent;
      total = size;
      continue;
    }
    if (
      !mergeBase || !sha.test(oid) || !sha.test(parent) || !/^[1-9]\d*$/.test(count) ||
      oid === base || oid === mergeBase || members.has(oid)
    )
      throw incomplete("invalid or duplicate commit");
    members.set(oid, { oid, parent, count, subject, at: Date.parse(date), merged });
  }
  if (members.size !== total || (members.size === 0 ? head !== mergeBase : !members.has(head)))
    throw incomplete("missing commits or tip");
  // Only the train's first-parent history can name a take or repair a member.
  const taken = new Set();
  const mainline = [];
  const visited = new Set();
  let boundary = head;
  for (let commit = members.get(head); commit; commit = members.get(commit.parent)) {
    if (visited.has(commit.oid)) throw new Error(`#${pr.number}: train history contains a first-parent cycle`);
    visited.add(commit.oid);
    mainline.push(commit);
    boundary = commit.parent;
    if (commit.count !== "1") continue;
    const match = /^Take pull request #([1-9]\d*) as one commit(?: into train .+)?$/.exec(commit.subject);
    if (match && Number.isSafeInteger(Number(match[1]))) taken.add(Number(match[1]));
  }
  if (boundary !== base && boundary !== mergeBase) {
    // A merge can make the reported merge base newer than the first-parent fork.
    const comparison = JSON.parse(
      await gh(["api", `repos/${repo}/compare/${boundary}...${base}?per_page=1`]),
    );
    if (!["ahead", "identical"].includes(comparison.status) || comparison.merge_base_commit?.sha !== boundary)
      throw incomplete("first-parent boundary is outside the base");
  }
  return { members, mainline, taken, base };
}

// The train's first-parent history runs newest first. A scoped review
// covers an edit only when its base is provably before that edit.
function coversRepair(train, commit) {
  const older = train.mainline.slice(train.mainline.indexOf(commit) + 1);
  const covering = train.reviews.filter(
    (review) =>
      review.approvedAt > commit.at &&
      (!review.base || review.base === train.base || older.some(({ oid }) => oid === review.base)),
  );
  return !reviewProblem(covering, true);
}

// A later edit on the train must touch a member file after its approval.
// Cache file reads on the commit object for this report only.
async function repaired(pr, trains, options) {
  let paths;
  for (const train of trains) {
    if (train.result.review || train.result.checks) continue;
    const merge = train.mainline.findIndex((commit) => commit.merged === pr.head);
    if (merge < 1) continue;
    for (const commit of train.mainline.slice(0, merge)) {
      if (commit.count !== "1" || !(commit.at > pr.approvedAt) || !coversRepair(train, commit)) continue;
      commit.files ??= restFiles(options.repo, commit.oid, true);
      const files = await commit.files;
      paths ??= new Set((await fullFiles(pr.fileInfo, options)).flat().filter(Boolean));
      if (files.some((pair) => pair.some((path) => paths.has(path)))) return true;
    }
  }
  return false;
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

const closureFields = "state,mergedAt";

async function closedMembers(rows, options) {
  const candidates = new Set(rows.flatMap((row) => [...(row.taken ?? [])]));
  for (const row of rows) candidates.delete(row.result.number);
  return inBatches([...candidates], async (number) => {
    const skipped = { number, notCounted: true, task: null, review: null, checks: null };
    const candidate = await view(options.repo, number, `number,headRefOid,${closureFields}`);
    if (
      candidate?.number !== number ||
      typeof candidate.headRefOid !== "string" ||
      !sha.test(candidate.headRefOid) ||
      !["OPEN", "CLOSED", "MERGED"].includes(candidate.state) ||
      (candidate.state === "MERGED" ? !Number.isFinite(epochSecond(candidate.mergedAt)) : candidate.mergedAt !== null)
    )
      throw new Error(`#${number}: unreadable train candidate metadata`);
    if (candidate.state !== "CLOSED") return skipped;
    const pr = await view(options.repo, number, `${prFields},${closureFields}`);
    if (
      pr?.number !== number ||
      pr.headRefOid !== candidate.headRefOid ||
      pr.state !== candidate.state ||
      pr.mergedAt !== candidate.mergedAt
    )
      throw new Error(`#${number}: train candidate changed during the read`);
    if (pr.author?.is_bot || checkProblem(pr) || (await riskAwareReview(pr, options))) return skipped;
    return {
      number,
      bot: false,
      checks: null,
      review: null,
      task: await taskProblem(pr, options.repo, options.authors[0]),
    };
  });
}

// Only reports share checks. Reuse the gauge's file reads within this report.
async function judgeMerged(items, options, read = (pr) => pr) {
  if (!options.fileCache) {
    const files = new Map();
    const key = (pr) => `${pr.number}:${pr.headRefOid}`;
    options = {
      ...options,
      fileCache: { read: (pr) => files.get(key(pr)), write: (pr, paths) => files.set(key(pr), paths) },
    };
  }
  const rows = await inBatches(items, async (item) => {
    const pr = await read(item);
    const result = await judge(pr, options);
    const sameRepo = (pr.repo ?? options.repo).toLowerCase() === options.repo.toLowerCase();
    const head = pr.mergedAt && sameRepo && !result.bot ? pr.headRefOid : null;
    const runs = countedRuns(pr.statusCheckRollup ?? []);
    const owner = options.authors[0];
    const reviews = currentReviews(pr, options.authors);
    const approvedAt = reviewProblem(reviews, false) ? NaN : Math.max(...reviews.map((review) => review.approvedAt));
    const fileInfo = { number: pr.number, headRefOid: head, changedFiles: pr.changedFiles };
    const row = { result, head, runs, approvedAt, fileInfo };
    if (!head || !ownerTrain(pr, owner) || pr.mergedBy?.login !== owner) return row;
    // A train can itself be a member. Only its own checks can supply credit
    // to other PRs, so keep this result unchanged when judging the outer train.
    return { ...row, reviews, ...(await trainHistory(options.repo, pr)) };
  });
  const trains = rows.filter((row) => row.members);
  const results = await inBatches(rows, async (pr) => {
    const { result, head, members, runs } = pr;
    if (!head) return result;
    const matches = trains.filter((row) => row !== pr && row.members.has(head));
    if (!matches.length) return result;
    const checks = result.checks && memberChecks(runs, matches);
    const covered =
      !members && result.review && Number.isFinite(pr.approvedAt) && (await repaired(pr, matches, options));
    return { ...result, checks, review: covered ? null : result.review };
  });
  return results.concat(await closedMembers(rows, options));
}

export async function checkMerged(repo, since, until = utcSecond(Math.floor(Date.now() / 1000))) {
  const prs = await listMerged(repo, since, until);
  const options = { ...rule(repo), fileCache: mergedFileCache(repo) };
  return judgeMerged(
    prs,
    options,
    async ({ number, headRefOid, mergedAt }) => {
      const pr = await view(repo, number, `${prFields},baseRefOid,mergedBy`);
      if (pr.number !== number || pr.headRefOid !== headRefOid)
        throw new Error(`#${number}: merged head changed during the read`);
      return { ...pr, mergedAt };
    },
  );
}

async function auditOutput(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > ghOptions.maxBuffer) throw new Error("check-merged exceeded its output limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Supervise one audit outside its process so synchronous cache I/O cannot stall
// the watchdog. On POSIX the process group includes the audit's GitHub reads.
async function printMergedAudit(args) {
  const deadline = performance.now() + auditTimeoutMs;
  const signal = AbortSignal.timeout(auditTimeoutMs);
  const timeout = new Error("check-merged exceeded its five-minute limit");
  const group = process.platform !== "win32";
  const worker = `
    const { checkMerged } = await import(process.argv[1]);
    try { console.log(JSON.stringify(await checkMerged(...process.argv.slice(2)))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", worker, "--", import.meta.url, ...args], {
    detached: group,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const expired = new Promise((_, reject) => signal.addEventListener("abort", () => reject(timeout), { once: true }));
  let closed = false;
  try {
    const [[status], stdout, stderr] = await Promise.race([
      Promise.all([once(child, "close"), auditOutput(child.stdout), auditOutput(child.stderr)]),
      expired,
    ]);
    closed = true;
    if (signal.aborted || performance.now() >= deadline) throw timeout;
    if (status !== 0) throw new Error(stderr.trimEnd() || "check-merged worker failed");
    process.stdout.write(stdout);
  } finally {
    if (!closed && child.pid) {
      try {
        if (group) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      } finally {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
    }
  }
}

function printSession() {
  const id = sessionId();
  if (!id) throw new Error(`No agent session id: none of ${sessionVariables.join(", ")} is set`);
  console.log(id);
}

async function main([mode, repo, number, ...rest]) {
  if (mode === "session" && !repo) return printSession();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error(usage);
  if (mode === "check" && !number) {
    return console.log(JSON.stringify(await judgeMerged(JSON.parse(readFileSync(0, "utf8")), rule(repo))));
  }
  if (mode === "check-merged" && number && rest.length <= 1) return printMergedAudit([repo, number, ...rest]);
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

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.filename === realpathSync(process.argv[1])) {
  cli(process.argv.slice(2));
}

// Agent-applied labels for current work. The S05 review rule runs separately.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const repos = new Set(["fyodoriv/agentbrew", "fyodoriv/dotfiles", "fyodoriv/careerbrew", "tasksmd/tasks.md"]);
const policyDate = Date.parse("2027-01-01T00:00:00Z");
const number = /^[1-9]\d*$/;
// The body fallback reads a simple preamble, without interpreting Markdown containers.
const preambleLine = /^(?:#{1,6} |- )?(?=[\p{L}\p{N}`])(?:[\p{L}\p{M}\p{N} #.,:;!?/'"()_*-]|`[\p{L}\p{M}\p{N} ._/-]+`)+$/u;
const usage = `Usage:
  node revamp/task-labels.mjs triaged OWNER/REPO PR --head SHA --checked-issue ISSUE [--apply]
  node revamp/task-labels.mjs owner-ask OWNER/REPO PR --head SHA --explicit-session-request [--apply]`;

function gh(args, failure) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error(failure);
  }
}

function hasIssueLink(pr, issue, url) {
  if (pr.closingIssuesReferences?.some((ref) => ref.url?.toLowerCase() === url)) return true;
  const lines = (pr.body ?? "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    if (!preambleLine.test(line)) return false;
    const task = /^(?:Part of|Refs) #([1-9]\d*)$/i.exec(line)?.[1];
    if (task === issue && !lines[index - 1]?.trim() && !lines[index + 1]?.trim()) return true;
  }
  return false;
}

function label(args) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      head: { type: "string" },
      "checked-issue": { type: "string" },
      "explicit-session-request": { type: "boolean" },
      apply: { type: "boolean" },
    },
  });
  const [name, repo, prNumber] = positionals;
  if (positionals.length !== 3 || !["owner-ask", "triaged"].includes(name) || !number.test(prNumber)) {
    throw new Error(usage);
  }
  if (!repos.has(repo)) throw new Error("Repository is outside the four tooling repos.");
  if (!/^[0-9a-f]{40}$/.test(values.head)) throw new Error("Pass the current PR head SHA with --head.");

  const triage = name === "triaged";
  const issueNumber = values["checked-issue"];
  const explicit = values["explicit-session-request"];
  if (triage && (!number.test(issueNumber) || explicit)) {
    throw new Error("Triage requires --checked-issue and the number of the issue you reviewed.");
  }
  if (!triage && (!explicit || issueNumber !== undefined)) {
    throw new Error("Use --explicit-session-request only when the owner specified this work in the current session.");
  }

  const githubRepo = `github.com/${repo}`;
  const pr = JSON.parse(
    gh(
      ["pr", "view", prNumber, "-R", githubRepo, "--json", "url,state,createdAt,headRefOid,body,closingIssuesReferences"],
      "Could not read the pull request.",
    ),
  );
  if (
    pr.url?.toLowerCase() !== `https://${githubRepo}/pull/${prNumber}` ||
    pr.state !== "OPEN" ||
    !(Date.parse(pr.createdAt) >= policyDate) ||
    pr.headRefOid !== values.head
  ) {
    throw new Error("Label requires an open PR from the agent-label policy period with the specified head.");
  }

  if (triage) {
    const url = `https://${githubRepo}/issues/${issueNumber}`;
    if (!hasIssueLink(pr, issueNumber, url)) {
      throw new Error("Use a GitHub closing link or a standalone task line in the plain opening of the PR description.");
    }
    const issue = JSON.parse(
      gh(["api", "--hostname", "github.com", `repos/${repo}/issues/${issueNumber}`], "Could not read the checked issue."),
    );
    if (
      String(issue.number) !== issueNumber ||
      issue.html_url?.toLowerCase() !== url ||
      issue.state !== "open" ||
      issue.pull_request
    ) {
      throw new Error("Triage requires an open issue in the PR's own repo.");
    }
  }

  const kind = triage ? "issue" : "pr";
  const target = triage ? issueNumber : prNumber;
  if (values.apply) {
    gh([kind, "edit", target, "-R", githubRepo, "--add-label", name], `Could not add ${name} to ${kind} ${repo}#${target}.`);
  }
  console.log(`${values.apply ? "Added" : "Would add"} ${name} to ${kind} ${repo}#${target}.`);
}

try {
  label(process.argv.slice(2));
} catch (error) {
  console.error(`task-labels: ${error.message}`);
  process.exitCode = 1;
}

# Task backend

Read this before you add, claim, or close a task. A repo has one task source.

## Detect it first

Read the declaration at the git root, in this order. The first one wins:

1. `Agentfile.yaml` top-level `task_backend:` (with optional `repo:`, `jira_project:`).
2. `.agents/tasks.config.yaml` (same keys).
3. `.tasksmd.json` `backend` key (the tasks CLI file).
4. None: `tasks-md`, the `TASKS.md` file.

The `detect-task-backend` skill does steps 1, 2 and 4 for you.
If two files declare different backends, stop and report it. Do not guess.

## tasks-md (the default)

Use `TASKS.md` as the rest of the skill says.

## github-issues

The open issues with the `tasks.md` label are the queue.
Never create or edit `TASKS.md`, even if a stale copy exists.
`repo:` is optional; without it, `gh` uses the current repo.

- List: `gh issue list --label tasks.md --state open`.
- Add: search first (`gh issue list --search "<words>"`), then
  `gh issue create --title "<outcome>" --body "<template>" --label tasks.md --label priority/P2`.
- Template body: the task's field lines, one per line:
  `- **ID**: <id>`, `- **Hypothesis**: …`, `- **Measurement**: …`,
  `- **Success**: …`, `- **Pivot**: …`, `- **Anchor**: …`.
- Priority: one label, `priority/P0` to `priority/P3`.
- Claim: run `node ~/.agents/skills/task-claim/scripts/task-claim.mjs claim <N>`
  (skill `task-claim`) from the repo's checkout, with the issue number.
  Exit 3: another session has the task, so pick another. Any other non-zero
  exit is an error (exit 1: install it with `agentbrew install task-claim`):
  stop and report it.
- After you win, list the open PRs that close the issue:
  `gh pr list --state open --limit 200 --json number,url,closingIssuesReferences --jq '.[] | (.url | sub("/pull/[0-9]+$"; "/issues/<N>")) as $issue | select(any(.closingIssuesReferences[]; .url == $issue)) | .number'`.
  If the list command fails, run `release <N>`, stop and report it. A failed read is not an empty list.
  If there is one that you were not asked to resume, run `release <N>` and pick
  another task. Else run `gh issue edit <N> --add-assignee @me`.
- Run `renew <N>` at each milestone and before you open the PR (exit 3: stop).
  Run `release <N>` when you give the task up, and after its PR merges.
- Update (next step, blocker, PR link): `gh issue comment <N> --body "…"`.
- Close: put `Closes #N` in the PR body. The merge closes the issue.
  When the queue is another repo (`repo:` names it), write
  `Closes owner/queue#N`, for example `Closes owner/queue#12`: a bare `#12`
  closes issue 12 of the code repo. GitHub closes it only when your account may
  write to the queue repo, so look at the issue after the merge.
  With no PR: `gh issue close <N> --comment "<evidence>"`.

## jira

The Jira project (`jira_project:`) is the queue. Never create or edit `TASKS.md`.
Use the repo's Jira tool. If you have none, report the task text and stop.

## Invalid config

Stop and report the error. Do not fall back to `TASKS.md`.

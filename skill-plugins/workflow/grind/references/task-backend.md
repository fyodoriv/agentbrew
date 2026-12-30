# Task backend for grind

Read this when `detect-task-backend` reports `github-issues`.

Do this before you read or write any task. Use the `detect-task-backend` skill.
The order is `Agentfile.yaml`, then `.agents/tasks.config.yaml`, then `.tasksmd.json`, else `TASKS.md`.
The skill does not read `.tasksmd.json`: check it yourself. If two files differ, stop.

- `tasks-md` (the default): use `TASKS.md` as written below.
- `github-issues`: the open issues with the `tasks.md` label are the queue.
  `repo` is optional; without it, `gh` uses the current repo.
  Never create or edit `TASKS.md` or `TASKS-AUDIT.md`, even if a stale copy exists.
  - List: `gh issue list --repo <repo> --label tasks.md --state open`.
  - Order: open `work-blocker` issues first, then `from-work-machine` issues
    that the repo's owner filed and nobody is assigned to (both with or without
    the `tasks.md` label), then P0. Skip one with a `blocked…` label.
  - Claim: run `node ~/.agents/skills/task-claim/scripts/task-claim.mjs claim <N>`
    (skill `task-claim`) from the repo's checkout, with the issue number.
    Exit 3: another session has the task, so pick another. Any other non-zero
    exit is an error (exit 1: install it with `agentbrew install task-claim`):
    stop and report it.
  - After you win, list the open PRs that close the issue:
    `gh pr list --repo <repo> --state open --limit 200 --json number,url,closingIssuesReferences --jq '.[] | (.url | sub("/pull/[0-9]+$"; "/issues/<N>")) as $issue | select(any(.closingIssuesReferences[]; .url == $issue)) | .number'`.
    If the list command fails, run `release <N>`, stop and report it. A failed read is not an empty list.
    If there is one that you were not asked to resume, run `release <N>` and pick
    another task. Else run `gh issue edit <N> --repo <repo> --add-assignee @me`.
  - Run `renew <N>` at each milestone and before you open the PR (exit 3: stop).
    Run `release <N>` when you give the task up, and after its PR merges.
  - File a finding: search first (`gh issue list --repo <repo> --search "<words>"`),
    then `gh issue create --repo <repo> --title "<outcome>" --body "<template>" --label tasks.md --label priority/P2`.
    The template body is the task's field lines (`- **ID**:`, Hypothesis,
    Measurement, Success, Pivot, Anchor). Pick one `priority/P0`..`priority/P3` label.
  - Complete: put `Closes #N` in the PR body. The merge closes the issue.
    When the queue is another repo (`repo:` names it), write
    `Closes owner/queue#N`, for example `Closes owner/queue#12`: a bare `#12`
    closes issue 12 of the code repo. GitHub closes it only when your account may
    write to the queue repo, so look at the issue after the merge.
- Invalid backend config: stop and report the error. Do not fall back to `TASKS.md`.

For an issues-backed repo, read "TASKS.md" in the rest of this skill as "the
issue queue", and "remove the task block" as "close the issue as the
**Complete** line above says".

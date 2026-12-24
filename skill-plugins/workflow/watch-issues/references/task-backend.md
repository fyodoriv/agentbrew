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
  (skill `task-claim`) from the repo's checkout. Exit 1: another session has the
  task, so pick another. Then `gh issue edit <N> --add-assignee @me`.
- Update (next step, blocker, PR link): `gh issue comment <N> --body "…"`.
- Close: put `Closes #N` in the PR body. The merge closes the issue.
  With no PR: `gh issue close <N> --comment "<evidence>"`.

## jira

The Jira project (`jira_project:`) is the queue. Never create or edit `TASKS.md`.
Use the repo's Jira tool. If you have none, report the task text and stop.

## Invalid config

Stop and report the error. Do not fall back to `TASKS.md`.

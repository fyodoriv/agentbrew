# Task backend for sweep

Read this when `detect-task-backend` reports `github-issues`.

Do this before you stage any finding. Use the `detect-task-backend` skill.
It reads `task_backend` from `Agentfile.yaml`, then `.agents/tasks.config.yaml`.

- `tasks-md` (the default): use `TASKS.md` as written below.
- `github-issues`: the open issues with the `tasks.md` label are the queue.
  `repo` is optional; without it, `gh` uses the current repo.
  Never create or edit `TASKS.md` or `TASKS-AUDIT.md`, even if a stale copy exists.
  - List: `gh issue list --repo <repo> --label tasks.md --state open`.
  - Claim: first run `node ~/.agents/skills/task-claim/scripts/task-claim.mjs claim <N>`
    (skill `task-claim`) from the repo's checkout. Exit 1: another session has the
    task, so pick another. Then `gh issue edit <N> --repo <repo> --add-assignee @me`.
  - File a finding: search first (`gh issue list --repo <repo> --search "<words>"`),
    then `gh issue create --repo <repo> --title "<outcome>" --body "<template>" --label tasks.md --label priority/P2`.
    The template body is the task's field lines (`- **ID**:`, Hypothesis,
    Measurement, Success, Pivot, Anchor). Pick one `priority/P0`..`priority/P3` label.
  - Complete: put `Closes #N` in the PR body. The merge closes the issue.
- Invalid backend config: stop and report the error. Do not fall back to `TASKS.md`.

For an issues-backed repo, skip `TASKS-AUDIT.md` and the Step 6 drain branch.
At the end of the sweep, file each finding as one issue. Report the issue URLs.

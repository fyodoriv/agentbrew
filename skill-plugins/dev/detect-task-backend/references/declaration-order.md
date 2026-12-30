# Declaration order

This is the one order that skills use to find a repo's task backend.
Read the declaration at the git root. The first one wins:

1. `Agentfile.yaml` (or `Agentfile.yml`, `Agentfile`) top-level `task_backend:`.
2. `.agents/tasks.config.yaml`, the same key.
3. `.tasksmd.json`, the `backend` key (the tasks CLI file).
4. None: `tasks-md`.

`resolveTaskBackend` does steps 1, 2 and 4. It does not read `.tasksmd.json`.
So when it reports `tasks-md`, check step 3 yourself.

If any two files differ, or a value is invalid, stop and report it.
Do not guess, and do not fall back to `TASKS.md`.

## What each backend means

When the declaration has `repo:`, add `--repo <repo>` to each `gh` command.
Without it, you can file in the wrong repository, which can be public.

- `tasks-md`: the queue is `TASKS.md`.
- `github-issues`: the queue is the open issues with the `tasks.md` label.
  Never create or edit `TASKS.md`, even if a stale copy exists.
  List them with `gh issue list --label tasks.md --state open`.
  Before you file one, search with `gh issue list --search "<words>"`.
  File it with `gh issue create --label tasks.md --label priority/P2`
  (use the priority the calling skill names). The body carries `ID`,
  `Hypothesis`, `Measurement`, `Success`, `Pivot` and `Anchor` lines.
  `Closes #N` in the PR body closes it.
  For a queue in another repo, use [`Closes owner/queue#N`](https://github.com/fyodoriv/agentbrew/blob/main/skill-plugins/workflow/grind/references/task-backend.md) in the PR body.
- `jira`: the queue is the Jira project in `jira_project:`. Never create or edit `TASKS.md`.
  With no Jira tool, report the task text.

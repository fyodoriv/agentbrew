# Task Backend Contract

After `agentbrew sync`, the project-context helper reports the same backend
as the shared resolver. It uses the bundled resolver from the Agentbrew
installation. If that installation or its Node executable moves, run
`agentbrew sync` to refresh the helper. When the backend line is absent,
check the descriptor before adding or updating a task.

The setup check of the `new-project` skill asks the same helper
(`load-project-context.sh --declared-task-backend <dir>`). It passes a declared
backend or a `TASKS.md`. It fails when the two files declare different backends.
Without the helper, it looks only for `TASKS.md` or `.agents/tasks.config.yaml`.

## Overview

The task backend contract allows agentbrew-managed repositories to declare where their work items live: either in `TASKS.md` (the default), in GitHub Issues/Projects, or in Jira. This enables skills and agents to branch on the backend without each one reinventing detection logic.

A repo has one task source. Parallel agent sessions conflict when two places hold tasks.

## Configuration

### Agentfile.yaml

The preferred location is in the repo's `Agentfile.yaml`:

```yaml
# Default: tasks-md (no config needed)
# mcp:
#   - context7

# GitHub Issues backend (repo and project are optional)
task_backend: github-issues
repo: owner/repo
project: 123
```

```yaml
# Jira backend (jira_project is optional)
task_backend: jira
jira_project: PROJ
```

### .agents/tasks.config.yaml (fallback)

If an Agentfile is not present, or it declares no backend, the resolver falls back to `.agents/tasks.config.yaml`:

```yaml
task_backend: github-issues
repo: owner/repo
```

### Field Definitions

- `task_backend`: `"tasks-md"`, `"github-issues"`, or `"jira"`. Default is `"tasks-md"`.
- `repo`: GitHub owner/repo string (e.g., `"acme/my-service"`). Optional for `"github-issues"`. Without it, `gh` uses the current repo.
- `project`: GitHub Project number (integer). Optional for `"github-issues"`. No GitHub Project is needed.
- `jira_project`: Jira project key (e.g., `"PROJ"`). Optional for `"jira"`.

## Resolution Logic

The resolver (`resolveTaskBackend(repoPath)` follows this priority:

1. **Agentfile.yaml** - if present, read `task_backend`, `repo`, `project`, and `jira_project` fields.
2. **.agents/tasks.config.yaml** - fallback if the Agentfile is missing or declares no backend.
3. **Default** - if neither file exists or the field is not set, return `"tasks-md"`.

When both files declare a backend and the values differ, the resolver throws. Fix or remove one declaration.

### Legacy `.tasksmd.json`

Some repositories declare their backend only in the tasks CLI file:

```json
{ "backend": "github-issues" }
```

`resolveTaskBackend` does not read `.tasksmd.json`, so it returns `tasks-md` for
such a repository. The project-context helper reports the same.

The `tasks-md-backend-guard` hook and the workflow skills that handle tasks do
read its `backend` key. The skills share one
[declaration order](../skill-plugins/dev/detect-task-backend/references/declaration-order.md).
The first declaration wins:

1. `Agentfile.yaml`
2. `.agents/tasks.config.yaml`
3. `.tasksmd.json`
4. `tasks-md`

Follow their order: when only `.tasksmd.json` names a backend, do not edit
`TASKS.md`. To make the resolver agree, declare the same `task_backend` in
`Agentfile.yaml`.

## Validation

The resolver validates all inputs and throws actionable errors:

- `task_backend` must be exactly `"tasks-md"`, `"github-issues"`, or `"jira"`.
- `repo` must be a string in `"owner/repo"` format when present.
- `project` must be a positive integer when present.
- `jira_project` must be an uppercase Jira key when present.
- Agentfile and `.agents/tasks.config.yaml` must not declare different backends.

## Issue template (github-issues)

One issue is one task:

- Title: the task title.
- Body: the task's field lines (`- **ID**: …`, `- **Hypothesis**: …`, `- **Measurement**: …`, `- **Success**: …`, `- **Pivot**: …`, `- **Anchor**: …`).
- Labels: `tasks.md` and one of `priority/P0` … `priority/P3`.
- List: `gh issue list --label tasks.md --state open`.
- Add: use `scripts/add-task.sh`. For direct `gh issue create --label tasks.md`, include all five measurement fields in `--body` or `--body-file`.
- Claim: see [Claim a task](#claim-a-task).
- Close: the PR body says `Closes #N`, or `gh issue close N`.

Under `github-issues` or `jira`, the repo keeps no tasks in `TASKS.md`. `tasks-lint` fails when declarations disagree or when such a repo still has `TASKS.md` tasks. The `tasks-md-backend-guard` hook blocks agent edits to `TASKS.md` in those repos and stops direct GitHub task creation when a measurement field is missing or blank.

## Claim a task

Agents can share one GitHub login, so an assignee does not say which agent has
a task. The [`task-claim`](../skill-plugins/workflow/task-claim/SKILL.md) skill
claims with the git ref `refs/claims/<task>` on `origin`:

- The claim names the session. The push is never forced, so only one of many
  concurrent claims wins.
- A claim expires after 240 minutes without `renew`. Then another session can
  take it over.
- A person can list claims with `status` and end one with `release <task> --force`.

The assignee (`gh issue edit N --add-assignee @me`) stays as a hint for people.
The `next-task` and `task-ops` skills come from `tasksmd/tasks.md` and claim
with that assignee command. The hook `issue-assignee-claim` runs the claim
first ([details](hook-protocol.md#claim-before-an-assignee-claim)). The hook is
off by default and works in Claude Code only.

## API

### `resolveTaskBackend(repoPath: string): TaskBackendDescriptor`

Returns a descriptor object:

```typescript
interface TaskBackendDescriptor {
  backend: "tasks-md" | "github-issues" | "jira";
  repo?: `${string}/${string}`;  // only for github-issues; absent = current repo
  project?: number;               // only for github-issues; optional
  jira_project?: string;          // only for jira; optional
}
```

## Examples

### Default (tasks-md)

No configuration needed:

```bash
resolveTaskBackend("/path/to/repo")
# → { backend: "tasks-md" }
```

### GitHub Issues

With configuration:

```yaml
# Agentfile.yaml
task_backend: github-issues
repo: acme/my-service
```

```bash
resolveTaskBackend("/path/to/repo")
# → { backend: "github-issues", repo: "acme/my-service" }
```

## Architecture

This contract follows the Hexagonal Architecture pattern (Ports & Adapters):

- **Port**: The `TaskBackendDescriptor` interface.
- **Adapters**: `tasks-md`, `github-issues`, and `jira` are adapters that implement the same port.

Skills and agents depend on the port (the contract), not the adapters. Adding a new backend in the future is a matter of adding a new adapter without changing consumer code.

## Skill behavior measurements

For a task that measures skill behavior, run each case from the skill's
`evals/evals.json` in fresh sessions with and without the skill. Use the same
model and case inputs in both sessions. Use the full `skill-creator` evaluation kit to grade both outputs against
the same expectations. Select an installed copy that contains
`scripts/aggregate_benchmark.py`. Some skill-creator copies include only
the authoring workflow.
Keep the reports in a private scratch directory.

After grading, set `skill_creator_dir` to the installed skill directory,
`eval_dir` to the private iteration directory, and `skill_name` to the skill
under test. Run:

```sh
python3 "$skill_creator_dir/scripts/aggregate_benchmark.py" "$eval_dir" --skill-name "$skill_name"
```

Check that both groups have a graded run for each selected case before using
the two pass rates in `benchmark.json`. If a group or case is missing, complete
the run before recording a result. The `skills coverage` command checks the
eval definitions and is appropriate for a structure-only measurement.

## Loop skills

The `grind` and `sweep` workflow skills start with a "Detect the task backend"
step. In a `github-issues` repo they list, claim, and file work with `gh issue`,
close it with `Closes #N`, and never create `TASKS.md`. A contract test pins this:
`src/skills/grind-sweep-task-backend-contract.test.ts`.

## References

- Cockburn, *Hexagonal Architecture (Ports & Adapters)*, 2005

## Check GitHub task fields

For the GitHub Issues backend, pass `--hypothesis`, `--measurement`,
`--success`, `--pivot` and `--anchor` to `scripts/add-task.sh`.
Use `--dry-run` to validate the fields without posting. Give each field
its own line when editing an issue. GitHub's `_No response_` is blank.

Run `bash revamp/list-task-gaps.sh` to list missing fields across the S06
queues. It prints the repository, issue number and field for each gap.
An empty result means the queues are complete only if the command exits 0.

---
name: task-claim
description: Claim a task so that only one agent session works on it, on top of GitHub Issues. Use before you start work on an issue or queued task in a repo where more than one agent can work (next-task, grind, sweep, watch-issues, parallel workers), when you finish or give up a task, or when a person asks who holds a task or says to release a claim. Don't use to add, list, or close tasks (use task-ops or gh issue).
---

# Task claim

All agents can share one GitHub login, so an assignee does not say which
agent has a task. A claim names the session. Only one session can win it.

The claim is the git ref `refs/claims/<task>` on `origin`. The script pushes
without force, so the remote accepts one of many concurrent claims. A claim
commit sits on the default branch and changes no file.

## Claim before you work

Run from a checkout of the repo that holds the task:

```sh
node <skill-dir>/scripts/task-claim.mjs claim <issue number>
```

For a GitHub issue, always use the number. Use a task ID only when there is
no issue: two names for one task give two claims.

| Exit | Meaning | What you do |
|---|---|---|
| 0 | You hold the task. | Start work. |
| 3 | A live claim exists. | Pick another task. Do not start this one. |
| 2 or other | The claim failed (no session id, no access, no network; 1: the script is missing or broke). | Stop and report the error. Do not treat the task as yours. |

After you win, check for an open PR that closes the issue. A claim can have
expired while its PR waits:

```sh
gh pr list --state open --limit 200 --json number,url,closingIssuesReferences \
  --jq '.[] | (.url | sub("/pull/[0-9]+$"; "/issues/<N>")) as $issue
    | select(any(.closingIssuesReferences[]; .url == $issue)) | .number'
```

If the list command fails, run `release <N>`, stop and report it. A failed read is not an empty list.

If there is one, do not start a second PR: run `release <N>` and pick another
task, unless that PR is the work you were asked to resume.

On GitHub Issues, you can also run
`gh issue edit <N> --add-assignee @me`, so people see the task is taken.
An assignee left by a dead session does not block a claim.

## Keep it, then end it

- A claim expires after 240 minutes (`--ttl-minutes`). A dead session needs
  no cleanup: the next `claim` takes the task over.
- Run `renew <task>` at each milestone and before you open the PR. Exit 3
  means another session took the task: stop, and do not open a second PR.
- Run `release <task>` when you give the task up, and after its PR merges.
  Keep the claim while your PR is open.

## Session id

The script reads `TASK_CLAIM_SESSION`, `CLAUDE_CODE_SESSION_ID`, or
`CODEX_THREAD_ID`. In other agents, pass `--session <id>` with one id that
you keep for the whole session. Parallel subagents can share a session id:
give each one its own (`--session "<id>.<label>"`), or `renew` and `release`
cannot tell them apart.

The session id is visible to anyone who can read the repo: put no private name
in it. Claims live on `origin`: in a fork checkout, pass `--remote` for the repo
that holds the issue.

## For a person

- Who holds what: `node <skill-dir>/scripts/task-claim.mjs status`
- Release any claim: `… release <task> --force`
- Without the script: `git push origin --delete refs/claims/<task>`

Release another session's live claim only when the person asks for it.

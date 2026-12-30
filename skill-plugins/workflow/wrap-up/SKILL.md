---
name: wrap-up
description: >
  "save state", "wrap up", "wrap it up". Ship ready work and draft the rest with tasks. For context use handoff.
argument-hint: "[extra repo paths]"
---

# Wrap up

Check every repo touched in the session. List pending work in the draft body and file each item
in the repo's declared task backend.

Leave nothing only in this session. Every piece of work ends in one of two
places: merged, or on a pushed branch with a draft PR and a task that say
exactly what is left.

## Step 0: Detect the task backend

Before you add, claim, or close a task, detect each repo's backend
([references/task-backend.md](references/task-backend.md)): `Agentfile.yaml`
`task_backend:`, then `.agents/tasks.config.yaml`, then `.tasksmd.json`, else
`TASKS.md`. For `github-issues`, never create or edit `TASKS.md`; use
`gh issue list/create/edit --add-assignee @me` and `Closes #N`
(`Closes owner/queue#N` when the queue is another repo). Do not fall back to `TASKS.md`.

## 1. Find the open work

1. List the repos this session touched: every repo you edited, committed in,
   or ran a branch-changing command in (read the transcript, not only the
   working directory), plus any paths the user passed.
2. Run `scripts/open-work.sh <repo> ...` from this skill's folder. It prints
   one line per item: `dirty`, `do-not-stage`, `worktree`, `stash`,
   `unpushed`, `branch`, `pr`, `reply`, or `unknown`, with paths, branch names and
   counts only. Exit 1 means something is open. A squash-merged branch is not
   `branch` open work, even after the default branch changed the same lines,
   unless the default branch reverted it; nor is a branch whose tip is a merged PR's head (needs `gh`).
   The same holds for a `worktree` of such a branch with no uncommitted files.
   A linked checkout also checks the main checkout. A `worktree` line marked
   `[detached]` can hold the only copy of a commit. Save it before cleanup.
   Clean reviews already on the base, a remote branch or a known merged PR
   need no action. Treat `unknown` as an incomplete check and verify by hand.
   Only success, neutral and skipped checks are green. An unrecognized
   result is red.
   A `branch` line that ends "likely landed (N% of its added lines are on
   main): look, then delete it" reached the default branch through other PRs
   (`OPEN_WORK_LANDED_PCT`, default 90). Check `git log main..<branch>`, then
   offer to delete it; do not tell the user to continue it.
   A `reply` line is a comment or review body by someone else on your open PR,
   posted after your last reply: answer each one. `OPEN_WORK_IGNORE_AUTHORS`
   and `OPEN_WORK_IGNORE_BODIES` (extended regexes) skip bots and noise.
   Wrap-up uses Python 3 to fetch up to 8 checkouts at once. Each fetch has
   60 seconds. A failure or timeout marks that checkout as possibly stale.
   Linked worktrees share one fetch and its result. A single-branch clone
   keeps its configured branch selection.
   Set `OPEN_WORK_NO_FETCH=1` to use local refs only.
   From the installed wrap-up skill folder, run
   `scripts/fetch-repos.sh [--timeout SECONDS] [--jobs N] PATH...` to refresh
   only origin tracking branches. Each line starts with `ok`, `timeout` or
   `fail`, then the path in input order. Exit 0 means all succeeded, 1 means
   a fetch failed or timed out, and 2 means invalid arguments.
3. Add what no script can see: promises in the transcript ("I'll add a test
   later", a step the user asked for that you skipped), failing checks you
   left, review comments you did not answer, and steps that need the owner
   (a real export, a consent grant, a password, a physical machine).

Sessions share one GitHub account, so `pr` and `branch` lines include other
sessions' work. Act only on items this session made (check the transcript);
list the rest under Dropped / asked, untouched. Stop the background watchers
this session started, and name any check still queued on the host.

Each item gets one verdict:

| Verdict | When | Do |
|---|---|---|
| `deliver` | small, finished, and the repo's gate passes | the repo's delivery steps (gate, commit, push, PR, merge when green) |
| `draft` | blocked, needs the owner, needs a decision, or too much left for now | step 3 |
| `drop` | scratch output, an experiment the user rejected | delete it; say so in the report |
| `ask` | you cannot tell whether the user wants it | ask once, in the report; leave it untouched |

Never delete, reset, or force-push something you cannot classify.

## 2. Deliver what is ready

Follow the repo's own `## Delivery` section. A red gate turns the item into
`draft`: never bypass a hook, skip a test, or merge red.

## 3. Draft everything else, safely

For each repo with `draft` items:

1. **Leak check first.** Read the whole diff you are about to push
   (`git diff origin/<default>...`, plus untracked files you will add).
   Stop on any secret, token, password, private email, personal data
   (amounts, account names, payees, real names other than the owner's
   handle), or a file from an ignored private folder. Run the repo's leak
   gate when it has one (`scripts/leak-check.sh`, a pre-push privacy hook,
   or the leak check in its AGENTS.md); on a public repo, always run the
   owner's private-reference check. Never stage a path that `open-work.sh`
   lists as `do-not-stage`. Stage files by name, never `git add -A`. A draft
   PR is still published: treat it as public.
2. **Task.** Update the task the work belongs to in the repo's backend
   (`TASKS.md`, or a `gh issue` for `github-issues`), or create one. Use the repo's task shape (for tasks.md: an outcome title, the
   why, and the pre-registered Hypothesis, Success, Pivot, Measurement, and
   Anchor). Write the exact next step and what blocks it, and add
   `**PR**: <url>` so `next-task` matches the task to this PR. Steps that need
   the owner go in as their own task with the commands to run on their machine.
3. **Commit and push** to the session branch, or `wip/<topic>` when you have
   none (conventional header, no `--no-verify`).
4. **Draft PR.** Open it as a draft, or update the existing one for that
   branch (an unfinished ready PR goes back to draft: `gh pr ready --undo`). The body follows the repo's PR shape and always has:

   ```markdown
   ## Summary
   What this branch does and why, in 2-3 sentences.

   ## Pending
   - [ ] <item>: <next step>. Blocked by <what>. Task: `<task-id>`.

   ## Done so far
   - <what works, with the commands that prove it>

   ## Docs
   <docs changed, or "Docs: none — <reason>">
   ```

   Never paste personal data, secrets, or raw command output that holds them.

Owner-only steps with no code change go straight into the backend: `TASKS.md`
on the default branch (through a PR when the repo forbids direct pushes), or a
new issue for `github-issues`.

When the user's rules forbid a push (an employer's GitHub Enterprise from a
personal machine, a pipeline branch without its token, a third-party repo with
no fork), commit on the branch, keep it local, and say where it is in the task
and the report. Never post anywhere else (Slack, Jira, email) to wrap up.

## Clean up what this session made

After a branch is merged, or pushed to its remote, remove what this session
created for it. Leave nothing that rebuilds itself or holds no unique work:

1. Its worktrees: `git worktree remove <path>` (never `rm -rf`), then
   `git worktree prune`. Only when `git status --porcelain` is empty and
   `git rev-list --count HEAD --not --remotes` prints `0`.
2. Build output it made in those worktrees or its scratchpad: Rust
   `target/` folders, `node_modules`, `.venv`. In a worktree you keep (a
   worker whose PR waits for review or merge), run
   `bash scripts/trim-build-output.sh <worktree>` before the turn ends. It
   checks that Git ignores the folder itself before deleting it. A folder
   containing only ignored files can still be kept. It keeps all folders while
   `heavy-run --status` lists a check in that worktree. Rerun the repo's
   setup if you resume there.
3. Its own scratch files (the session scratchpad, mktemp folders).

Never remove a worktree another session or process still uses (check
`lsof +D <path>`), the owner's main checkout, or anything in a `private/`
folder. Report what you removed and the space it freed. Leftover agent
worktrees and build output once filled the owner's whole disk; dotfiles
`agent-scratch-prune` is the backstop, not the plan.

## Learn and file before handoff

Finish the current step before wrapping up; do not leave a half-written edit.
Review the whole session for operator corrections, gotchas and successful
procedures. Update the closest owned rules, skill source and shared memory;
never edit an installed mirror. Respect repository publishing permissions:
an issue-only parent app gets an issue with the proposed correction, not code.
Recall new memory before claiming it was saved.

For each spotted issue still unfixed, search the owning repo for duplicates,
then leak-scan the exact proposed text and use its declared task backend.
Keep any required posting approval pending; local drafts are not filed issues.
Ship owned source updates through the repo's gate and independent review.
Write the handoff last, with links to every learning update and filed issue.
If nothing new was learned and no issue was spotted, say so in one line.

## 4. Report

End with a published Artifact (shared-rules **## Long-run reports**), not a
loose HTML file. Only without the Artifact tool or with private data, send a
self-contained HTML file or give its full path. It holds:

- **Delivered:** each PR link, merged.
- **Draft:** each draft PR link and its pending task ids.
- **Needs you:** each owner step with its task id, explained in plain words:
  what it is, why only the owner can do it, and what it changes.
- **Waiting on the owner's approval:** each PR, with a one-tap merge ask in
  chat right away (Merge / Not yet). Never leave a PR as "ready for review";
  on a yes, merge as soon as the hosted checks are green.
- **Dropped / asked:** anything you deleted, and the questions.

In chat, give the page link and one line (delivered N, drafted M), then ask
the questions from the page. Without a way to write HTML, post the same list
as one short message.

Then stop. The next session picks this up: the repo checkups and `next-task`
(its "Continue open work" step, and the hook `next-task-open-work-first`) read the same open work
(`scripts/open-work.sh`) before anything else.

## Continue open work (other skills call this)

Before starting a new task, run `scripts/open-work.sh` on the repo. When it
lists your draft PR or branch, continue it first: read the PR's `## Pending`
list and its task, then finish the first item that is not blocked. To finish
an open PR:

1. **Merge conflict:** merge the default branch into the PR branch (never
   rebase or force-push someone else's branch).
2. **Red checks:** reproduce the failure locally, fix it, push.
3. **Review comments:** fix or answer each one, then resolve it.
4. **Green, nothing pending:** mark it ready (`gh pr ready <number>`) and merge per the repo's
   delivery rules. A PR that only waits on the owner's approval gets a
   one-tap merge ask in chat now; merge on a yes once the checks are green.

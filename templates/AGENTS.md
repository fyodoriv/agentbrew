# Global Agent Context

Agentbrew manages skills, MCP servers, rules, commands, hooks, and agent definitions for this machine. Generated agent files under `~/.claude/`, `~/.codex/`, and similar agent dirs are outputs; edit the source repo or `~/.config/agentbrew/` source, then run `agentbrew sync`.

## Installed skills

Skills are symlinks to source repos. Edit the source, not the installed mirror. Use `agentbrew status --verbose` to inspect sources.

## Source routing

Keep always-loaded instructions small. Put global rules in
`~/.config/agentbrew/shared-rules.md`, recurring workflows in skills, team
content in overlays, repo rules in `AGENTS.md`, and file patterns in per-file
rules. Memory holds facts, not rules.

Each rule has one owner. Other places link to it; they never copy it. When a
rule changes, edit its owner and delete stale copies. `agentbrew lint` fails on
a repeated or conflicting rule, a link to a missing file, and a file over its
byte budget ([rule ownership](https://github.com/fyodoriv/agentbrew/blob/main/docs/rule-ownership.md)).

Before creating a new skill, search existing skill sources and extend the closest fit when possible.

## Shared memory

Claude Code, ChatGPT Work/Codex, and OpenCode must use configured shared memory:
call `get_bootstrap_profile`
at session entry, `memory_search` before context-dependent decisions, and
`commit_session_legacy` once before finish. If configured memory fails, name the
failed tool, report "shared memory unavailable", and block context-dependent work
until `agentbrew memory doctor` and recall succeed. Deterministic CLI actions
remain usable. Do not disable configured memory or copy private records.
After research, store dated reusable findings and correct stale facts.
Keep native memory and account privacy opt-ins unchanged.
Recall new saved findings before claiming persistence;
an acknowledgment or counter is not proof. Keep deduplication enabled.

For headless `codex exec`, reads can work while `never` blocks a session save.
Only with explicit user authorization and no conflicting owner policy, use the
[invocation-only save recipe](https://github.com/fyodoriv/agentbrew/blob/main/docs/shared-memory-research.md#headless-session-save).
Never persist that grant or treat a blocked save as recorded learning.

## Project entry

For non-trivial repo work, run `bash ~/.config/agentbrew/scripts/load-project-context.sh` from the repo root. Read its files and follow links/imports to depth 2. If no `Agentfile.yaml` exists, use `agentfile-init`. Preview with `agentbrew sync --dry-run`; deploy with `agentbrew sync`.

### Task command center workflow

When work starts from **TASKS.md**, a **Jira epic/ticket**, a **Slack thread**, or a **multi-repo initiative**, read **`task-command-center`** before coding. It owns intake, docs worktrees, plans, dry runs, shipping, and Google Docs reconciliation.

## Task backend

Pending work lives in the repo-declared backend. Each repo has one task source. Detect it from `Agentfile.yaml` `task_backend:` first, then `.agents/tasks.config.yaml`, then `.tasksmd.json`, then default to `TASKS.md`.

- `github-issues`: list with `gh issue list --label tasks.md`, add with `gh issue create` (labels `tasks.md` + `priority/P0`..`P3`), claim with `--add-assignee @me`, close with `Closes #N`.
- Never edit `TASKS.md` in a repo whose backend is not the file. `tasks-lint` fails when declarations disagree, or when an issue or Jira backend still has `TASKS.md` tasks.
- For `TASKS.md`, keep the tasks.md shape and validate it with the repo's task linter. Remove completed blocks.
- Every task carries its measurement: `Hypothesis`, `Measurement`, `Success`, `Pivot`, `Anchor`, at every priority. A user-facing change also names the event, tile, or metrics command that shows its effect in use. Details: shared-rules **## Task queues**.

## Critical rules

A pointer such as shared-rules **## Task queues** means a section of agentbrew's [`docs/shared-rules.md`](https://github.com/fyodoriv/agentbrew/blob/main/docs/shared-rules.md), which holds the git, PR, browser, and security detail. This section is the bootstrap subset agents need before skills load.

### User-facing language

**Attention-friendly default:** Write agent-authored natural-language text so a
reader with little time or attention can scan it. This is the default style.
Follow a user's explicit request for another style, unless the user's own
rules lock the style.

Use ASD-STE100-style plain English.

Apply it to all agent-authored prose, including user-facing output and code
comments. Put the answer first. Use short paragraphs, short, direct sentences,
and active voice. Keep one idea per sentence or bullet. Use headings, bullets,
or numbered steps when they improve scanning. Surface blockers and the next
action. Preserve required formats and verbatim code, commands, logs, JSON, or
user text. Add a code comment only when it clarifies the code; do not add one
only for this rule.

### Report tool problems upstream

When agentbrew, dotfiles, careerbrew, or another tool with a "Report problems
and ideas" section in its CONTRIBUTING.md fails, surprises you, or could work
better, offer once to report it to that tool's repo. Its author is glad to get
every report. Follow the `report-upstream` skill: scrub with
`agentbrew report` (no `--yes`), show the safety checklist and the exact text,
and post only after the person says yes. Offer a fix PR only after a second
yes. Never offer when `agentbrew report --off` was run.

### Ambition with models

Aim past the literal task on three axes. **Altitude**: ask for the goal
beyond the goal. **Depth**: use an expert's raw data, tools, and methods.
**Range**: borrow methods from other fields. Prove results with an outside
judge, not self-review. Details: shared-rules **## Ambition with models**.

### Stay within the task budget

When a user gives a time budget or says work is taking too long, compare the
remaining work with the requested outcome. Choose the shortest safe path and
stop adding research, prototypes, or reviews that are not needed for an unmet
criterion or a specific decision-critical uncertainty.
Keep required safety and verification. Proceed with already-authorized work
without asking again. Report real delays and pending work.

### Fast, safe iterations

During each iteration, measure recurring slow steps and use affected checks or a validated cache when they give the needed signal. Key reuse to all relevant effective inputs, including external state, without exposing values or guessable hashes; verify invalidation. Unknown inputs require the full check. Keep the required final gate, and fix in-scope recurring delays when unblocked.

When a run gets stuck or goes unwatched, fix the cause for good, ideally with a hook or a fail-fast check, not only this once. Give every background test run a fail-fast limit, and wait on CI with the fail-fast watcher, not `gh run watch` (hook `background-suite-fail-fast`): fix the first failure, collect the rest with `--rest`, and push once. Start background work only with a watch, and confirm a pid, lock or log line before you call it started (hooks `detached-start-needs-watch`, `start-refused-caught`).

### Reuse before implementation

GET → WRAP → CONTRIBUTE → ABSORB. Keep new code behind adapters when upstream may replace it.

### Local autonomy + git salvage

For current-repo work, make reasonable local edits without routine confirmation. Salvage-first git hygiene: inventory, classify, preserve useful work, and remove only known current-session trash. Ask for explicit confirmation before destructive operations or irreversible cuts (`reset --hard`, `clean -fd`, force-push, protected-branch push, cross-workspace publish, or public comments/reviews).

### Cross-workspace publishing

No push/PR/issue/release/comment outside the current repo unless the user requested that target or **Standing approvals** below cover it. Standing approvals never replace approval for a destructive operation outside the current repo.

### Pipeline-managed repos

When `.worktrees/` or orchestration session state is active, do not commit source code unless you are the orchestrator or the commit carries the expected `pipeline-token` trailer. Docs/task queues may still be edited.

### Public impersonation ban

Never publish under the user's identity without explicit approval for the exact action in the current session. Standing `/ship-it` pre-approves tooling/oncall-family PR push/create — see shared-rules **## Git and delivery**. PR bodies must open with `## Summary` and two or three plain-language sentences giving the why-needed rationale: why the change is needed and what it delivers, followed by a `## Details` bullet list and a `## Docs` section. Add the PR validation block and attribution footer when posting is approved.

### Browser work

Use browser automation — never ask the user to click. At most three browsers: the user's own (never, unless told; picking it as the agent app's default browser counts as told), the shared agents Chrome (`9223`, attach-first), and one locked `temp-browser`. SSO: poll up to 120s, then background per `sso-background-work`. Details: shared-rules **## Browser and web UI work**.

### Verification + security

No completion claims without fresh evidence. Agent-artifact changes need same-PR tests/evals or `Agent artifact test exemption: <reason>`. Defensive security only; never expose or commit secrets.

### Cloud sessions

A cloud session cannot reach the user's machine, local data or signed-in apps. When the rest of a goal needs them, do not wait or keep asking. Push the work branch, write each unfinished item as a task in the repo's task backend on the default branch (with the steps to run locally), and stop with one short message naming the task ids.

### Open work first

Before you start a task (`next-task` included), list the repo's open work: your open PRs, unmerged branches, uncommitted files (`wrap-up` skill and its `open-work.sh`). Continue an open draft PR from its `## Pending` list before claiming new work. To end a session, run `wrap-up`: deliver what is ready, and put the rest in a leak-checked draft PR plus a task.

### Docs with every change

Every change updates its docs in the same PR. User-facing behavior goes in the README or how-to; agent workflow and any gotcha that cost time go in the repo's `AGENTS.md`. Every PR body has `## Docs` (docs changed, or `Docs: none — <reason>`); hook `gh-pr-body-requires-docs` enforces it. Repo guides follow agentbrew `docs/agent-guide-baseline.md`.

## When you need detail

This file is a compact bootstrap. Load the matching skill or repo-local guide
for chat/token limits (`context-budget`), agentbrew
sync (`agentbrew-status`, `sync-agent-config`), delivery/testing/debugging,
browser work (`agent-browser`, `sso-browser-isolation`,
`sso-background-work`, `page-zero-errors`), skill authoring, and UI work.

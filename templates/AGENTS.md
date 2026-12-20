# Global Agent Context

Edit Agentbrew sources, including skill symlink targets. Find them with `agentbrew status --verbose`. Preview with `agentbrew sync --dry-run`. Use shared-rules.md for global rules, skills for workflows, overlays for team rules and repo guides for project rules. Extend existing skills first. Each rule has one owner; others link to it.

## Shared memory

Claude Code, ChatGPT Work/Codex and OpenCode use `get_bootstrap_profile` at entry, `memory_search` before context-dependent decisions and `commit_session_legacy` once at finish. On bootstrap or recall timeout, retry once. On failure name the tool, report "shared memory unavailable" and continue from current sources. Diagnose with `agentbrew memory doctor`. Deterministic CLI actions may proceed. Keep privacy settings and private records intact. Store dated findings and correct stale facts. Recall new saved findings before claiming persistence; an acknowledgment or counter is not proof. Keep deduplication enabled.

For headless saves follow the [invocation-only recipe](https://github.com/fyodoriv/agentbrew/blob/main/docs/shared-memory-research.md#headless-session-save) only with explicit authorization and compatible owner policy. Never persist the grant.

## Project entry

Run `bash ~/.config/agentbrew/scripts/load-project-context.sh` from the repo root for non-trivial work. Follow links to depth 2. Use `agentfile-init` if needed. Use `wrap-up` to inventory open work and resume draft PRs from `## Pending` first.

Read `task-command-center` before coding from TASKS.md, Jira, Slack or a multi-repo initiative. Use `detect-task-backend` for queue commands. Edit TASKS.md only for a file backend.

- Every task carries its measurement: `Hypothesis`, `Measurement`, `Success`, `Pivot`, `Anchor`. Name the event, tile or metrics command for a user-facing change. See shared-rules **## Task queues**.

### User-facing language

Write agent-authored natural-language text so a reader with little time or attention can scan it. This is the default style. Follow a user's explicit request for another style. Use ASD-STE100-style plain English in prose and code comments. Put the answer first. Use short paragraphs, short, direct sentences and active voice. Keep one idea per sentence or bullet. Use headings, bullets, or numbered steps when they improve scanning. Preserve verbatim text and required formats.

### Report tool problems upstream

When a tool with a “Report problems and ideas” section fails or surprises you, offer once to report it. Use `report-upstream`, show the scrubbed preview and post only after the person says yes. A fix PR needs a second yes. Honor `agentbrew report --off`.

### Fast, safe iterations

Measure slow steps. Use affected checks. Key reuse to all effective inputs including external state, without exposing values or guessable hashes. Test invalidation. Unknown inputs need the full check. Keep the required final gate. Watch background runs with a fail-fast limit and confirm they started. Use the CI fail-fast watcher. Under time pressure keep the shortest safe path to the outcome.

### Git and delivery

For current-repo work, proceed locally. Salvage-first git hygiene: inventory, classify, preserve useful work. Get explicit confirmation before destructive operations (`reset --hard`, `clean -fd`, force-push), protected-branch pushes and public comments/reviews.
No push/PR/issue/release/comment outside the current repo without a request or standing approval. Destructive actions always need approval.

Never publish under the user's identity without explicit approval for the exact action in the current session. See shared-rules **## Git and delivery** for standing approvals. PR bodies must open with `## Summary` and two or three plain-language sentences giving the rationale, then a `## Details` bullet list, `## Docs`, validation and attribution.

### Pipeline-managed repos

With `.worktrees/` or active orchestration, only the orchestrator may commit source without the expected `pipeline-token` trailer. Docs/task queues may still be edited.

### Browser work

Follow an explicit browser choice first. For ordinary browser work, pick one skill:

- In an Orca session (`ORCA_APP_VERSION` or `ORCA_USER_DATA_PATH` is set), use `orca-cli` for the embedded browser.
- Outside Orca, use `agent-browser`.

Leave the user's browser alone unless told. For shared sign-ins, use shared Chrome (9223, attach-first) or one locked `temp-browser`. Poll SSO up to 120s, then background per `sso-background-work`.

### Verification + security

Verify completion with fresh evidence. Test agent artifacts or give `Agent artifact test exemption: <reason>`. Defensive security only. Never expose secrets. Update docs in the same PR. At wrap-up deliver ready work and record unfinished steps in a leak-checked draft PR and task. For cloud work needing local access, push the branch and file local commands in the default branch's task backend.

Load `~/.config/agentbrew/shared-rules.md` for delivery and verification detail. Follow **## Ambition with models** for expert methods and independent review. Reuse before building: GET → WRAP → CONTRIBUTE → ABSORB. Use `context-budget` for chat limits and `perf-review` for slow runs.

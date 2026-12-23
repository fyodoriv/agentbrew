# Global Agent Context

Edit sources and skill symlink targets from `agentbrew status --verbose`. Preview with `agentbrew sync --dry-run`. Use shared rules for global policy, skills for workflows, overlays for teams, and repo guides for projects. Extend skills first. Link to the sole rule owner.

## Shared memory

Claude Code, ChatGPT Work/Codex and OpenCode use `get_bootstrap_profile` at entry, `memory_search` before context decisions, `commit_session_legacy` once at finish. On bootstrap or recall timeout, retry once. Name failed tools, report "shared memory unavailable", and continue from current sources. Diagnose with `agentbrew memory doctor`. Deterministic CLI actions may proceed. Keep privacy settings and private records. Date findings and correct stale facts. Recall new saved findings before claiming persistence, since an acknowledgment or counter is not proof. Keep deduplication enabled.

Headless saves need explicit authorization and compatible owner policy. Use the [invocation-only recipe](https://github.com/fyodoriv/agentbrew/blob/main/docs/shared-memory-research.md#headless-session-save). Never persist the grant.

## Project entry

For non-trivial work run `bash ~/.config/agentbrew/scripts/load-project-context.sh` at the repo root. Follow links to depth 2. Use `agentfile-init` if needed. Inventory with `wrap-up`. Resume `## Pending` drafts first.

Read `task-command-center` before coding from TASKS.md, Jira, Slack, or multi-repo work. Use `detect-task-backend` for queues. Edit TASKS.md only for file backends.

- Every task carries its measurement: `Hypothesis`, `Measurement`, `Success`, `Pivot`, `Anchor`. For user-facing changes name the event, tile or metrics command. See shared-rules **## Task queues**.

### User-facing language

Write agent-authored natural-language text so a reader with little time or attention can scan it. This is the default style. Follow a user's explicit request for another style. Use ASD-STE100-style plain English in prose and code comments. Put the answer first. Use short paragraphs, short, direct sentences and active voice. Keep one idea per sentence or bullet. Use headings, bullets, or numbered steps for scanning. Preserve verbatim text and required formats.

### Report tool problems upstream

If a tool with “Report problems and ideas” fails or surprises you, offer once to report it. Use `report-upstream`. Show the scrubbed preview and post only after the person says yes. A fix PR needs a second yes. Honor `agentbrew report --off`.

### Fast, safe iterations

Time slow steps. Run affected checks. Key reuse to all inputs and external state without exposing values or guessable hashes. Test invalidation. Unknown inputs need full checks. Keep the required final gate. Confirm background starts. Watch with fail-fast limits. Use the CI fail-fast watcher. Take the shortest safe path.

### Git and delivery

Do current-repo work locally. Salvage-first git hygiene: inventory, classify, preserve useful work. Get explicit confirmation before destructive operations (`reset --hard`, `clean -fd`, force-push), protected-branch pushes and public comments/reviews. No push/PR/issue/release/comment outside the current repo without request or standing approval.

Never publish under the user's identity without explicit approval for the exact action in the current session. For standing approvals see shared-rules **## Git and delivery**. PR bodies must open with `## Summary` and two or three plain-language sentences of rationale, then a `## Details` bullet list, `## Docs`, validation and attribution.

### Pipeline-managed repos

With `.worktrees/` or active orchestration, only the orchestrator may commit source without the expected `pipeline-token` trailer. Docs/task queues may still be edited.

### Browser work

Follow an explicit browser choice first. For ordinary browser work, pick one skill:

- In an Orca session (`ORCA_APP_VERSION` or `ORCA_USER_DATA_PATH` is set), use `orca-cli` for the embedded browser.
- Outside Orca, use `agent-browser`.

Leave the user's browser alone unless told. For shared sign-ins, use shared Chrome (9223, attach-first) or one locked `temp-browser`. Poll SSO up to 120s, then background per `sso-background-work`. Name every Chrome tab group you make.

### Verification + security

Verify with fresh proof. Test agent artifacts or give `Agent artifact test exemption: <reason>`. Defensive security only. Never expose secrets. Update docs in the PR. Deliver ready work at wrap-up. Log pending work in a leak-checked draft PR and task. For cloud work needing local access, push and file commands in the default-branch task backend.

Read `~/.config/agentbrew/shared-rules.md` for delivery, verification, and **## Ambition with models**. Reuse: GET → WRAP → CONTRIBUTE → ABSORB. Use `context-budget` and `perf-review` for budgets and speed.

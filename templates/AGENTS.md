# Global Agent Context

Skill sources: `agentbrew status --verbose`. Preview: `agentbrew sync --dry-run`. Extend skills first. Link the owning rule, skill, overlay or guide.

## Shared memory

Missing profile (OpenCode): call `memory_bootstrap_profile`. Use `memory_search` before context decisions and, once, a third fix try. Save once with `memory_commit_session`. Only on unknown-tool errors use `get_bootstrap_profile` or `commit_session_legacy` respectively. Timeout: retry once for reads only. Name failed tools, say "shared memory unavailable", continue from current sources. Run `agentbrew memory doctor`. Deterministic CLI actions OK. Keep privacy settings. Date, update findings. Recall new saved findings before claiming persistence; an acknowledgment or counter is not proof. Keep deduplication enabled.

[Headless saves](https://github.com/fyodoriv/agentbrew/blob/main/docs/shared-memory-research.md#headless-session-save). Require explicit approval and compatible owner policy. Never persist the grant.

## Project entry

Nontrivial work: `bash ~/.config/agentbrew/scripts/load-project-context.sh` at repo root. Follow links 2 deep. `agentfile-init` if needed. Inventory: `wrap-up`. Resume `## Pending` first.

Unsure of a path? Search with `fd` first.
In optional file loops use `[ -s "$f" ] || continue`. Propagate read errors.

Read `task-command-center` before TASKS.md, Jira, Slack or multi-repo work. Use `detect-task-backend`. Edit TASKS.md only for file backends.

- Every task carries its measurement: `Hypothesis`, `Measurement`, `Success`, `Pivot`, `Anchor`. Name event, tile or metrics command. See shared-rules **## Task queues**.

### User-facing language

Write agent-authored natural-language text so a reader with little time or attention can scan it. This is the default style. Follow a user's explicit request for another style. Use ASD-STE100-style plain English in prose and code comments. Put the answer first. Use short paragraphs, short, direct sentences and active voice. Keep one idea per sentence or bullet. Use headings, bullets, or numbered steps for scanning. Preserve verbatim text and required formats.

### Report tool problems upstream

If a tool with “Report problems and ideas” fails or surprises you, offer once to report it. Use `report-upstream`. Show the scrubbed preview and post only after the person says yes. A fix PR needs a second yes. Honor `agentbrew report --off`.

### Fast, safe iterations

Reuse a pass only if all inputs, including external state, are known and equal. Otherwise run uncached. Never put private inputs or guessable hashes in keys.
Time steps per `perf-review` § During each iteration. Keep required final gate. Confirm background starts. Use fail-fast limits and CI watcher.
For large results, show up to 4,000 relevant chars first. Save full logs privately. Check exit status. Read needed ranges. Never repeat side effects to recover output.

### Git and delivery

Do current-repo work locally. Salvage-first git hygiene: inventory, classify, preserve useful work. Get explicit confirmation before destructive operations (`reset --hard`, `clean -fd`, force-push), protected-branch pushes and public comments/reviews. No push/PR/issue/release/comment outside the current repo without request or standing approval.

Never publish under the user's identity without explicit approval for the exact action in the current session. Standing approvals: shared-rules **## Git and delivery**. PR bodies must open with `## Summary` and two or three plain-language sentences of rationale, then a `## Details` bullet list, `## Docs`, validation and attribution.

### Pipeline-managed repos

With `.worktrees/` or orchestration, only the orchestrator may omit the source commit `pipeline-token` trailer. Docs/task queues may still be edited.

### Browser work

Explicit choice first. Leave the user's browser alone unless told.

- In an Orca session (ORCA_* set), `orca-cli`.
- Outside Orca, or without `orca-cli`, `agent-browser`.

SSO: shared Chrome 9223 (attach-first) or one locked `temp-browser`. Poll 120 s, then `sso-background-work`. Name every Chrome tab group.

### Verification + security

Get fresh proof. Test agent artifacts or give `Agent artifact test exemption: <reason>`. Defensive security only. Never expose secrets. Update docs in the PR. Deliver ready work at wrap-up. Log the rest in a leak-checked draft PR and task. Cloud lacks local access? Push and file commands in default-branch task backend.

Read `~/.config/agentbrew/shared-rules.md` for delivery, verification and **## Ambition with models**. Reuse: GET → WRAP → CONTRIBUTE → ABSORB. Budgets: `context-budget`.

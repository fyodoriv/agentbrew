# Tooling revamp: metrics and theories

How we know the repos are going well while the revamp runs.
Each end-state story in [`STORIES.md`](STORIES.md) has a theory (why the change should help) and one or more numbers that test it.
The numbers go to PostHog, so we can compare them with the theory as the work goes on.

## How it works

1. Run the stories: `heavy-run bash revamp/run.sh`. It is a full test suite, so it waits in the Mac-wide `heavy-run` queue; start it in the background and expect a wait. It writes `revamp/last-run.tsv` and a receipt.
   A complete run can include red checks and still exit 0. If replacement fails, the runner keeps the previous results and receipt and exits 5. If the receipt write fails after replacement, it exits 6. In either case the daily report skips the send.
2. Send the numbers: `bash revamp/metrics.sh`. Use `--dry-run` to see the events without sending.
   A clean checkout has no `revamp/last-run.tsv` (git ignores it). Then `metrics.sh` sends nothing, prints `no results file … (a clean checkout has none); run heavy-run bash revamp/run.sh first` and exits 2. Do step 1 first.
3. Read the PostHog dashboard **Tooling revamp** in the owner's EU project (link in the plan page; the dashboard is private).

Nothing runs on a schedule. The owner chose this on 2026-12-07: a LaunchAgent is too implicit.
Instead, `bash revamp/metrics.sh due` prints when the numbers were last sent. It exits 1 when that was 7 days ago or more, or never.
Agents run it at the start of revamp work. When it says `due`, they suggest a new run to the owner, then a look at the dashboard.
The last send time is kept on this Mac in `~/.local/state/revamp/metrics-last-sync`.

### Repeat dry runs are fast

Most of a run is GitHub reads: merged PRs, open issues, CI runs and open PRs of every repo.
Each run keeps the reads that worked in `~/.cache/revamp/gh/` (owner-only files; they hold PR and issue text and never leave this Mac).

- A `--dry-run` reuses a kept read that is under 10 minutes old. It then prints `N GitHub reads reuse an answer under 600 s old`.
- A send (no `--dry-run`) always reads GitHub again, so the numbers in PostHog are as new as their timestamp.
  The collector reuses job seconds while the latest completed attempt stays the same (see [CI runner minutes](#ci-runner-minutes)).
- A kept read answers only the same `gh` command line, including the repo, dates, page limit, fields and cursor. A failed read is never kept.
- `REVAMP_GH_CACHE_TTL=<seconds>` changes the 10 minutes; `0` reads GitHub every time and keeps nothing. `REVAMP_GH_CACHE_DIR` moves the folder.
- Files older than a day are deleted by the next run.

Reads that do not go through `gh` (git, npm, brew) and the career-ops pin check are not kept.

### A busy minute makes a send slower, not unreadable

GitHub has a per-minute (secondary) limit as well as the hourly budget. Other agents on the same account can use it up while the hourly budget still has thousands of points (#2036).

- When GitHub refuses a merged-PR read with a rate limit, the read waits 60 s and tries again, then 120 s, then 240 s.
- It does not wait when the hourly GraphQL budget is empty (`gh api rate_limit` says 0): that refills only on the hour.
- A list still refused after the last wait is unreadable for the rest of the run, so later gauges do not wait again.
- Other failures do not wait.

### Merged-PR lists leave out commits

The merged-PR list leaves out `commits`. With it, `gh pr list` asks GitHub for 100 authors of each of 100 commits of each of 100 PRs a page. That is 1,000,000 nodes, over GitHub's 500,000-node limit, so every read failed (#1779).
The S05 task and review percentages use the story's `check-merged` command and the same UTC window. One set of judgments per metrics run supplies both percentages. Each excludes bots and closures marked “not counted”. Before activation, with an empty cohort, or when any repo's evidence is unreadable, both percentages are unreadable. The [S05 review rule](STORIES.md#the-s05-review-rule) also covers closed PRs that a merged train explicitly took as one commit.

### Agent-applied labels prediction (#1633)

- **Hypothesis:** A checked agent command can apply `triaged` after issue review and `owner-ask` for a request for the work itself in the current session. This needs zero minutes of ongoing owner label maintenance and preserves the existing review and task rules.
- **Measurement:** Run `node --test revamp/tests/task-labels.test.mjs` with a fake `gh` and `npm run verify` on hosted Linux. Compare each expected label write with the recorded call. Audit live attribution and owner maintenance only where evidence exists.
- **Success:** 0 wrong label writes across explicit, self-found, historical, and off-scope cases. 0 regressions in the existing checks. 0 minutes of ongoing owner label maintenance after label creation.
- **Pivot:** 1 wrong label write, 1 regression in an existing check, or 1 minute of ongoing owner maintenance. Stop rollout and inspect the first failing case.
- **Anchor:** [#1633](https://github.com/fyodoriv/agentbrew/issues/1633) and the owner decision on 2027-01-01 that agents apply the labels.

## What is sent

Two events, both content-free:

| Event | Properties | One per |
|---|---|---|
| `revamp.story` | `story` (S01…S29), `status` (green, red, incomplete), `green` (true/false) | story, per run |
| `revamp.gauge` | `story` (S01…S28 or `health`), `name`, `value`, `unit`, `direction` (up = higher is better), `target` (a number or a rule label), `readable`, `success_met` (true/false, numeric targets only), `pivot_met` (true/false, gauges with a documented pivot only) | gauge, per run |

Both carry `run_id` (one per run), `suite_rev` (the suite's commit) and agentbrew's random install id.
They never carry names, paths, titles or the reasons from `run.sh`. Every property must be a number, a boolean or a short token (`[A-Za-z0-9_.:$-]`, at most 64 characters). An event with any other value is dropped, nothing is sent and the run exits 5.
A gauge whose evidence cannot be read (GitHub down, a tool not built yet) is sent as `readable: false` with no value. It is never sent as 0. The dashboard shows it as "not readable yet".

Each built-in gauge uses the numeric Success and Pivot from its table row. A custom `REVAMP_GAUGES` entry can still supply a rule label. If the label does not resolve to a number, the gauge omits `success_met`.

S16 and `job_search_parity_pass` read the same tracked Markdown record in careerbrew, such as `docs/job-search-parity.md`. Each listed feature with a row like `| alerts | pass |` counts once, regardless of case. Inventory lines that start with `#` after optional whitespace are comments and never count. If the inventory is unavailable, the gauge counts distinct passes against the documented baseline target. S16 also requires a candidate revision and rejects any fail row.

`upstream_contributions_merged` counts the rows of `data/contributions.tsv` with at least one merged PR by the owner in the row's upstream repo whose title or body matches the row's feature regex. It matches the regex locally, ignoring case, as story S17 does. GitHub search has no regex, so the gauge never sends the regex as a search query. A page as long as the list limit, or a regex that `grep -E` rejects, makes the gauge unreadable.

`core_rows_old_path_left` counts the `core` rows of `replacements.tsv` whose old path still exists. It skips a row that story S18 counts as done by its fallback (its upstream PR is [declined](STORIES.md#declined-upstream), closed, or open past the deadline, and the fallback passes), because that row keeps its path on purpose. A row whose upstream state or fallback cannot be checked makes the gauge unreadable.

A pass or pivot decision never uses the rounded display value: `success_met` says whether the unrounded reading meets `target` (down: at or under; up: at or over), and each gauge with a documented pivot line sends `pivot_met` for the unrounded reading (down: strictly past the pivot; up: strictly under it). So 25.09% upkeep reads `value: 25.0` with `success_met: false`, and 5 reverts in 99 merged PRs reads `5.0` with `pivot_met: true`.

### When it sends

It sends only when all of these hold:

- agentbrew telemetry consent is `yes`;
- `DO_NOT_TRACK=1` and `AGENTBREW_TELEMETRY=0` are not set;
- there is no telemetry sink policy file. A corporate machine has one, and nothing from it reaches PostHog;
- the agentbrew project key (`phc_…`, send-only) is present.

Otherwise it prints why and exits 0.

## Theories and numbers

Every gauge has its own row, a baseline and a number on both lines.
`metrics.sh` sends the Success number as `target`, and computes `success_met` and `pivot_met` from the same two numbers (its `GAUGES` table). A test fails when a row and that table disagree.

- **Success** starts with `≥ N` (higher is better) or `≤ N` (lower is better).
- **Pivot** starts with `< N` or `> N`. It fires when the reading is strictly past N. The words after the number say when the line applies and what changes in the plan.

### Where each baseline comes from

| Key | Source | Date |
|---|---|---|
| P1 | PostHog `revamp.gauge` events, first send, run `r1796653230` (suite `ae34f559-dirty`) | 2026-12-07 14:20 UTC |
| P4 | PostHog, run `r1796683624`: the first send with the gauges added in #1669 | 2026-12-07 22:47 UTC |
| P5 | PostHog, run `r1796689109` | 2026-12-08 00:18 UTC |
| GH | GitHub history (`gh pr list`, `gh run list`, the Actions jobs API) and `git log` of the four repos, for the window that ends at P1; read on 2026-12-13 | window to 2026-12-07 14:20 UTC |
| DOC | the baseline line this file got in #1736 | 2026-12-09 |
| none | unreadable in all five sends of 2026-12-07 and 2026-12-08. The first readable send sets the baseline; record it here in a docs PR | — |

PostHog holds only those five sends (read on 2026-12-13). So the four weeks before the baseline come from GitHub history: see [Repo health history](#repo-health-history).

### How the numbers were set (2026-12-13, #1690)

- A number the owner set before stays.
- "Remove all" counts: Success `≤ 0`. Pivot: over the baseline (a new one slipped in), unless the story names another stop line.
- "Trend down" counts (S06 open issues, S13): Success is 10% under the baseline, rounded down. Pivot: over the baseline.
- "Flat or up" output (`prs_merged_7d`): Success is the lowest of the four weeks before the baseline. Pivot: under half of their median, two weekly reads in a row.
- "Down while output holds" (`commits_7d_human`, CI runner minutes): Success is at or under the baseline. Pivot: over the four-week median (commits) or 25% over the baseline (CI), two weekly reads in a row.

| Story | Theory (we believe…) | Gauge | Baseline | Success | Pivot |
|---|---|---|---|---|---|
| S01 | an undo tag in every repo makes the revamp safe to start | `undo_tags_on_origin` | 3 (P1) | ≥ 4 (of 4) | < 4 when M1 ends: M1 stays open until all four repos have the undo tag on origin. D2 rules out rewriting dotfiles history or force-pushing |
| S02 | goals that finish with no skill edits mean the skills are stable, and the churn was rule-driven | `eval_only_commits_28d` (worst skill-week) | 31 (P1) | ≤ 1 | > 3 after M3: churn is not rule-driven, so revisit the rule cut |
| S02 | | `goals_zero_skill_edits_28d` | none | ≥ 1 clean goal in 28 days | < 1 after M3: no goal finishes clean, so revisit the rule cut |
| S03 | one weekly report with history makes upkeep visible | `upkeep_baseline_weeks` | none | ≥ 8 weeks before the first rule (the M3 rule gate) | < 8 when a rule PR is ready: hold the rule |
| S03 | | `upkeep_weeks_reported` (valid weeks only: dated, distinct, ended) | none | ≥ 12 complete weeks by M15 | < 1 at the end of week 1: build the report before any other M3 work |
| S04 | most upkeep comes from our own rules, so changing the rules cuts net upkeep by 75% | `net_upkeep_pct_of_baseline` (one decimal, rounded down; the same windows as S04) | none | ≤ 25.0 | > 60 after 4 weeks of new rules: rules are not the cause, so re-plan |
| S05 | one saved review per PR is a rule that can be followed, and it stops work nobody asked for | `prs_merged_14d` (the cohort size) | 333 (P1) | ≥ 1 | < 1: no cohort, so neither S05 percentage can be read; find out why nothing merges |
| S05 | | `prs_14d_closing_issue_pct` (non-bot PRs since the locked activation time with a written task) | 13 (P1) | ≥ 100 | < 90 a week after the rule: run `ready` inside the merge script |
| S05 | | `prs_14d_reviewed_pct` (the same PRs with the saved reviews; none is unreadable) | unreadable (new) | ≥ 100 | < 90 a week after the rule: move `record` into the merge script |
| S06 | tasks in GitHub Issues with five fields are easier to act on and to measure | `tasks_md_files_in_tooling` | 0 (P1) | ≤ 0 | > 0: a `TASKS.md` came back, so remove it and find what wrote it |
| S06 | | `open_task_issues` | 404 (P1) | ≤ 363 (10% under the baseline) | > 404 at 4 weekly reads in a row: filing outpaces doing, so add a WIP cap |
| S06 | | `task_issues_missing_fields` | 10 (P1) | ≤ 0 | > 10: the filing gate lets incomplete issues in, so fix `tasks-md check-issue` first |
| S07 | one task store for every repo is simpler than a second lint to keep (owner answer Q3) | `apps_on_issues` | 0 (P4) | ≥ 4, with 0 tasks lost (S07 maps each task to its own issue) | < 4 when the app move ends: S07 names the app; if it lost a task, stop, restore its TASKS.md from git and fix the import |
| S07 | | `apps_with_npm_tasks_md` | 1 (P1) | ≤ 0 | > 1: another app took up the npm package, so move it in the same batch |
| S08 | one brew command is the simplest install | `agentbrew_hook_brew_installed` (1 = yes) | 0 (P1) | ≥ 1 | < 1 because brew tap fails on a clean Mac: ship a release binary instead |
| S09 | old npm users find the new home only when the notice names it | `npm_packages_deprecated` | 0 (P1) | ≥ 5 (of 5) | < 5 four weeks after S08 reads 1: the notices are stuck, so deprecate the rest by hand with the brew notice |
| S10 | a native binary speeds up eligible Claude hooks | `claude_hook_commands` ([eligible commands](STORIES.md#s10-hook-ownership)) | 69 (P1, all commands) | ≤ 69: no new hook command before the port | > 75 (the baseline + 10%): hooks grow faster than the port, so port or drop the new ones first |
| S10 | | `claude_hook_commands_native` (S10 also needs native = total and a median under 10 ms) | 0 (P1) | ≥ hook_total (all eligible commands) | < 35 (half the original baseline) when M6 ends: the port stalled, so profile one hook before porting more |
| S11 | every skill in every agent removes "works in Claude only" surprises | `skills_missing_outside_claude` | 50 (P1) | ≤ 0 | > 10 after the sync change: the sync model is wrong, so fix it upstream |
| S12 | writing rules and commands ourselves lets the wrappers go. The count keeps `mcp-delegate.ts`: it holds our own logic, and row X07 does not cover it (proposal D13) | `sync_delegates_left` | 3 (P1) | ≤ 0 | > 3: more wrappers than at the start, so remove the new one |
| S13 | stock macOS and Homebrew tools can replace our LaunchAgents | `launchagents_installed` | 46 (P1) | ≤ 41 (10% under the baseline) | > 46: a new job slipped in, so find its owner |
| S14 | one Ollama owner ends port fights | `ollama_launchagents_ours` | 2 (P1) | ≤ 0 | > 1 after the Ollama app takes over, or the app fails to start models: keep one of ours, never two |
| S15 | careerbrew without Python is easier to keep | `careerbrew_py_files` | 541 (P1) | ≤ 0 | > 540 (no drop) 4 weeks after the port starts: the port stalled, so keep Python for the stalled part |
| S16 | a parity record keeps job search from losing features | `job_search_parity_pass` | 0 (P1) | ≥ 25: every feature in `data/job-search-features.txt` | < 25 when the switch is due, or any fail row: do not replace |
| S17 | fixes upstream cost less than keeping them ourselves | `upstream_contributions_merged` | 0 (P1) | ≥ 2 (of 2: X08 and X14 are declined, decision D12) | < 2 with a PR open 6 weeks and no review: fall back and keep ours |
| S18 | the replace list is real only when the old code is gone | `core_rows_old_path_left` | 13 (P1) | ≤ 0 | > 13: a done row went back to its old path, so reopen it in the story that owns it (S13–S17) |
| S19 | plans in issues stay current; plan files go stale | `plan_files_in_repos` | 518 (P1) | ≤ 0 | > 518: new plan files still land in repos, so add a check that refuses them |
| S19 | | `plan_issues` | 0 (P1) | ≥ 2 (1 per repo) | < 2 when the plan move ends: file the missing plan issue before deleting that repo's plan files |
| S20 | the owner steers by one page at 9 am and 6 pm (R3), so a missed report means a missed pivot | `daily_report_age_h` (one decimal) | none | ≤ 16 h at every check (night gap: 15 h) | > 24: a whole day without a report, so no revamp PR merges until a new one is out |
| S20 | | `daily_report_late_7d` | none | ≤ 0 missed slots in the past 7 days | > 1: the reporter is not reliable, so schedule it, also with no merge. No first report by day 1 evening: no revamp PR merges until it exists |
| S21 | less upkeep saves owner time (baseline: mean minutes in the last four complete weeks ending by the locked change) | `owner_minutes_week_4w` (mean of the latest 4 weeks, all on or after the locked first rule change, not rounded; an early signal) | none | ≤ 230 across 8 post-change weeks, and both 4-week means under the baseline | > 270 after 4 weeks of new rules: stop cutting tooling and ask where the time goes |
| S22 | checking each tool in every required agent catches "works in Claude only" before a deletion | `agent_envs_passing` (newest row decides; evidence names the agent, commit and each tool in `data/agent-tools.txt`) | 0 (P4) | ≥ 6 (of 6) within 30 days | < 6 when an M8 batch is ready: hold the batch; an agent cannot run a check for 2 milestones: name it unsupported in the plan instead of counting it |
| S23 | a rehearsed restore makes the deletions in M6, M7 and M8 safe | `restore_rehearsal_age_days` (newest row per target decides, and the LaunchAgent restore rehearsal counts too) | none | ≤ 30 before each deletion batch | > 30, or unreadable, when a deletion PR is ready: hold it; 1 or more newest rows not identical: no deletion until a full rerun passes |
| S24 | a careerbrew job search on a pinned career-ops commit with the US-only location fix does not drift with upstream releases (E1, E2) | `career_ops_pin_ok` (1 when the S24 check passes, 0 when red, unreadable when GitHub cannot be read) | 1 (DOC: pin `cd3a80d7`, green) | ≥ 1 at every check | < 1 when job search prep starts (January 2027): hold the search and re-pin to a full SHA with the fix |
| S25 | one worker per host (Claude, Codex, Kimi) keeps plan tasks moving without the owner starting each one (decisions H1, H2) | `worker_hosts_active` (hosts whose newest `workers.tsv` row is working or done within 2 days; no receipt reads 0) | 3 (DOC: all three hosts have a working row) | ≥ 3 (of 3) | < 2: the worker setup is not paying off, so drop to the hosts that work, record it in `decisions.tsv`, and fix the launch before adding hosts back |
| S26 | numbers from real sessions move the plan faster than pull-request counts | `dashboard_gauges` (lines of `metrics.sh` that read the viewer, the Mac dashboard or the board) | 0 (2026-12-24) | ≥ 5 | < 3 on 22 January 2027: read the dashboards by hand on the daily page and drop the gauges |
| S26 | | `refused_calls_pct` (gap G15: tool calls a hook refused, 7 days) | none | ≤ 1 | > 2: fix the hook with the most avoidable refusals before any new hook |
| S26 | | `queue_wait_p95_s` (gap G01: first sorted `heavy-run` wait covering at least 95% of runs over 14 days; unreadable when the Mac dashboard does not answer) | none | ≤ 300 | > 600: move more checks to hosted CI |
| S26 | | `overload_samples_pct` (gap G06: load samples over the limit, 14 days; unreadable when the Mac dashboard does not answer) | none | ≤ 15 | > 30: lower the `heavy-run` slot count |
| S26 | | `board_uses` (gap G24: real uses in the board trial; reads the day-14 receipt after posts expire; unreadable before day 14 or when the board does not answer) | none | ≥ 10 | < 3: remove the board |
| S27 | a written limit for each gap turns a dashboard into work | `usage_gaps_open` (`usage-gaps.sh`; a gap that cannot be read counts as open; unreadable when a dashboard or the board does not answer; a removed board, `board-removed` in `decisions.tsv`, is not asked) | 25 of 25 (2026-12-24) | ≤ 0 | > 9 on 8 February 2027: keep the top 5 gaps and close the rest as not worth it |
| S28 | agentbrew's skills make an agent pass more cases | `skill_gain_points` (whole cases; unreadable until a checked score has 60 cases) | none | ≥ 10 on 60 cases, low end of the 95% interval above 0, by 30 June 2027 | < 5 on 60 cases: rewrite or remove each skill that gains nothing |
| S29 | shorter chats reduce repeated input | weekly tokens per merge in the daily report, story status only in telemetry | about 17 million | ≤ 13 million by 8 February 2027 with both review and gate guards intact | under 10% saved on 18 January 2027 means one short chat per PR |

## Repo health

These answer "are our repos going well?" outside any one story.

| Gauge | Theory | Baseline | Success | Pivot |
|---|---|---|---|---|
| `stories_green` | the revamp lands story by story | 0 (P1) | ≥ 29 (every story in `STORIES.md`) | < 1 when M3 ends: no story is green, so re-plan before M4 |
| `prs_merged_7d` | output stays steady while upkeep drops | 154 (P1); 135 (GH) | ≥ 135 (the lowest of the 4 weeks before the baseline) | < 111 (half the 4-week median of 222) at 2 weekly reads in a row: output halved, so find what blocks merges |
| `pr_lead_time_median_h` | smaller PRs merge faster (median over 14 days; the mean of the two middle PRs for an even count) | 1.0 (P1) | ≤ 24 h | > 48 at 2 weekly reads in a row: PRs wait two days, so find what holds them |
| `main_ci_success_pct` | each repo's default branch stays green; timed-out and failed runs count, skipped, cancelled and neutral do not; a repo with no counted run makes the gauge unreadable; readings before #2741 leave dotfiles out, so do not compare them with later ones | 96.0 (P1) | ≥ 95 over the last 20 runs per repo | < 90 at 2 weekly reads in a row: stop merging features and fix main first |
| `commits_7d_human` | gross change volume falls as upkeep falls | 133 (P1) | ≤ 133 while `prs_merged_7d` holds | > 223 (the 4-week median) at 2 weekly reads in a row: churn is back, so look for upkeep commits |
| `open_prs_older_7d` | work in progress stays small, so nothing rots (Little's law: fewer open items, shorter waits) | 16 (P4) | ≤ 0 | > 16 at 2 weekly reads in a row: stop starting and finish open PRs |
| `change_fail_rate_7d_pct` | judge-gated merges stay safe without owner review (DORA change fail rate; a merge to the default branch stands for a deployment; [how it counts](#change-fail-rate)) | 12.8 (first read, #2699: agentbrew and careerbrew) | ≤ 5 over 7 days, two weekly reads in a row | > 10 at 2 weekly reads in a row: stop feature merges and fix main first |
| `main_breaks_7d` | the rate has a few causes, not many: one break also marks each later commit until the fix lands | 16 (first read, #2699) | ≤ 6 separate breaks in 7 days | > 12 at 2 weekly reads in a row: main breaks most days, so find which check lets the breaks in |
| `ci_runner_min_per_merge_7d` | the revamp does not buy speed with CI time ([runner minutes](#ci-runner-minutes) per merged PR) | 738.6 (GH: 99,709 runner minutes, 135 PRs) | ≤ 739 (flat or down) | > 923 (25% over the baseline) at 2 weekly reads in a row: find the slow job first |
| `agent_hours_per_merge_7d` | agent tool time per merged PR stays flat or falls as upkeep falls ([agent effort](#agent-effort-per-merge)) | 8-week ratio from `upkeep-report --json` | ≤ baseline | ≥ 125% of baseline for 2 consecutive weeks. Pause new automation in the stream and find the slow step. |
| `owner_decisions_open` | execution never waits on the owner by surprise; every wait has a due date (`decisions.tsv`) | 3 (P4) | ≤ 3, and each pending row closes by its due date | > 6 (double the baseline): put the waits in one owner session, first in the daily report |
| `owner_decisions_overdue` | the same, past the due date | 0 (P5) | ≤ 0 | > 0: the daily report puts it first and the blocked stream stops |
| `hook_false_blocks_7d` | false blocks guide the M6 port order ([below](#hook-false-blocks)) | none | ≤ 0 marked wrong in 7 days | > 0: review the hooks with false blocks before porting them |

### Change fail rate

`change_fail_rate_7d_pct` follows the [DORA change fail rate](https://dora.dev/guides/dora-metrics/). These repos have no other deployment, so **a merge to the default branch stands for a deployment**.

- **Commits:** every commit pushed to a repo's default branch in the last 7 days with a finished push run. Skipped, cancelled and neutral runs say nothing.
- **Failed:** a run on the commit did not succeed, or a later commit reverts it. The revert is matched by title. When no earlier commit of the window has that title, the revert counts instead. Each commit counts once.
- **Rate:** failed commits divided by all commits, over all repos.
- **Breaks:** `main_breaks_7d` counts failed commits in a row, in one repo, as one break. A reverted commit with green checks is not a break.
- **Unreadable:** a repo that cannot be read, or has no finished push run in the window, makes both gauges unreadable. They are never sent as 0 then.

It replaced `reverted_merges_14d_pct` (#2699). That gauge counted only reverts. The tooling repos fix forward, so it read 0 after more than 1,500 merges. Its old PostHog values are kept under the old name.

### Agent effort per merge

`agent_hours_per_merge_7d` divides main-thread tool hours by GitHub PRs merged in the same rolling 7-day UTC window and repo set. The gauge emits only the ratio. The gauge is unreadable when there are no measured foreground tool calls, merge evidence is missing, or zero PRs merged. Background Bash commands and background agents are excluded. The dashboard check fails if its run contains an unreadable value for this gauge. Tool hours measure elapsed tool calls. The log has no model-time or spend data.

The rolling window includes the exact start instant and excludes the report instant.
The lead-time median instead starts at midnight UTC on the date 14 days earlier.

Both gauges read PR numbers and creation and merge timestamps through GitHub GraphQL.
The collector checks every page against the result count, validates timestamps
and cursors, and rejects repeated cursors within a search or duplicate PR
numbers within a repo. It splits windows at UTC midnight when
they reach GitHub's 1,000-result search cap. An incomplete page or a single day
at the cap makes that window unreadable.

Use `revamp/bin/upkeep-report --json` to compare complete ISO weeks with `.baseline.agent_hours_per_merge`. The baseline divides total tool hours by total merges across the 8 baseline weeks. Compare each weekly ratio with that baseline to check the 2-week pivot. A week with no ratio cannot establish the pivot.

### Daily merge counts

The two count gauges use the configured revamp repos. Their windows start at
midnight UTC on the dates 7 and 14 days before the run. A complete reading
requires a result from every repo.

`prs_merged_7d` and `prs_merged_14d` read GitHub Search's `total_count` once per
repo and window. A complete count can exceed GitHub's 1,000-row search limit.
The count request keeps only the total and the completeness flag in the GitHub
read cache. A failed, incomplete, or malformed response makes its gauge
unreadable. The CI runner minutes gauge reuses the 7-day count within the run.
The S05 task and review gauges still read the PR evidence they need. GitHub
reports distinct rate budgets for REST Search and GraphQL. Count retries check
the Search budget. If Search still refuses the read, both windows skip further
Search attempts for the rest of the run. A complete count from earlier in the
run stays available. GraphQL evidence reads use their own budget.

Each `check-merged` invocation has a five-minute limit for one repo, shared by
search, PR evidence, train reads and local cache I/O. The supervising process
stops the audit and emits no report if the deadline expires.
It looks up closed members by the PR numbers in verified train history. Other
closures do not need to be read. A missing train tip, an unverified first-parent
boundary or a candidate that cannot be read makes the report unreadable.

### Repo health history

Weekly reads of the same gauges from GitHub history (key GH), each window ending at 14:20 UTC. They give the four weeks before the baseline and the latest week.
PostHog windows start at a UTC midnight (`merged:>=date`), so their counts differ a little from these: 154 merged PRs at P1, against 135 here.

`reverted_merges_14d_pct` is retired ([change fail rate](#change-fail-rate)); its column stays as history.

| Week ending | `prs_merged_7d` | `pr_lead_time_median_h` | `main_ci_success_pct` | `commits_7d_human` | `open_prs_older_7d` | `reverted_merges_14d_pct` | `ci_runner_min_per_merge_7d` |
|---|---|---|---|---|---|---|---|
| 2026-11-16 | 267 | 0.0 | 100.0 | 269 | 5 | 0.0 | not read |
| 2026-11-23 | 402 | 0.6 | 94.6 | 406 | 5 | 0.0 | not read |
| 2026-11-30 | 177 | 1.3 | 97.8 | 177 | 8 | 0.0 | not read |
| 2026-12-07 (baseline) | 135 | 2.0 | 96.0 | 133 | 16 | 0.0 | 738.6 |
| 2026-12-13 (21:46 UTC) | 204 | 2.6 | 100.0 | 202 | 35 | 0.0 | 1,378.8 (from `metrics.sh --dry-run` at 23:54 UTC: 293,689 runner minutes in 2,938 runs, 213 PRs, 8 UTC days) |

`owner_decisions_open` in `decisions.tsv` history: 3 (2026-12-07 17:46), 4 (19:17), then 3 from 2026-12-09 to 2026-12-13. `owner_decisions_overdue` was 0 at every read.

### CI runner minutes

Prediction for [#3341](https://github.com/fyodoriv/agentbrew/issues/3341):

- **Hypothesis:** Verify smaller UTC ranges when a run list reaches GitHub's cap. Reuse completed job reads across explicitly bounded passes so a busy week can produce an exact total.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats` on synthetic data. Use a known sum for a 2,500-run day and count job API calls across passes. The owner will verify live counts separately.
- **Success:** Account for all 2,500 unique runs, report zero partial totals, make zero extra job reads for unchanged attempts, and cross the API reserve zero times.
- **Pivot:** Any missed run, wrong total or reserve breach blocks a readable result. Split enumeration and preparation into separate changes if needed.
- **Anchor:** The 1,000-run cap and attempt cache described below, and the January 2 dry run in [#3341](https://github.com/fyodoriv/agentbrew/issues/3341).

Follow-up prediction for the REST count ceiling in [#3341](https://github.com/fyodoriv/agentbrew/issues/3341):

- **Hypothesis:** Treat a reported count of 2,500 as a lower bound when complete, disjoint child ranges prove a higher total.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats`. Compare a capped day with 3,407 unique runs against its known total, and check short and inconsistent counts.
- **Success:** Account for all 3,407 runs across nested splits, accept 0 inconsistent totals, and make 0 job requests for unchanged cached attempts.
- **Pivot:** 1 missed run or 1 false readable result blocks the change.
- **Anchor:** The owner's count-only checks for December 28 and December 26 in [#3341](https://github.com/fyodoriv/agentbrew/issues/3341).

Review prediction for [#3341](https://github.com/fyodoriv/agentbrew/issues/3341):

- **Hypothesis:** Require every known parent ID and complete job data for each attempt. Stopping the command will also stop its collector.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats` on fixtures with a dropped parent ID, unfinished retry, server error and TERM sent to the command PID.
- **Success:** Zero readable totals for incomplete evidence, zero calls after cancellation, zero store changes on cancellation and zero reserve breaches. The parallel and retry fixture still reads 6 minutes per merge.
- **Pivot:** A single false readable result, post-stop request or changed exact control sum blocks delivery.
- **Anchor:** The independent review of [PR #3343](https://github.com/fyodoriv/agentbrew/pull/3343#issuecomment-8301739240).

Threshold precision prediction for [#3341](https://github.com/fyodoriv/agentbrew/issues/3341):

- **Hypothesis:** Store integer job seconds and compare the aggregate before formatting minutes per merge. Rounding each run can hide one second over the threshold.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats`. Check one second below, at, and above the target and pivot, with cold and warm stores and one or several merges.
- **Success:** Zero wrong threshold decisions, zero warm job requests for verified rows, and zero reserve breaches.
- **Pivot:** Block delivery if one threshold decision differs from the exact sum or one rounded legacy row is reused.
- **Anchor:** The 44,341-second reproduction in the [independent review](https://github.com/fyodoriv/agentbrew/pull/3343#issuecomment-8302002744).

Cancellation prediction for [#3345](https://github.com/fyodoriv/agentbrew/issues/3345):

- **Hypothesis:** A completed single-attempt cancellation with matching empty job lists and a matching empty GitHub Actions check suite proves zero job seconds. Bounded preparation can verify more runs in the window once it can pass those cancellations.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats` with synthetic records. Count evidence requests, replay the warm store, then change the attempt and interrupt an evidence read.
- **Success:** The cancellation contributes exactly 0 seconds, the 1,080-second control keeps its exact total, and unchanged attempts spend 0 more evidence requests. At least 8 damaged cases produce 0 false zeroes, 0 partial totals and 0 calls past either request limit. An interrupted proof leaves 0 changed cache rows and 0 locks.
- **Pivot:** A single false zero, partial total, request past a limit or changed control sum blocks delivery. Leave unresolved runs unreadable.
- **Anchor:** The empty attempt, all-attempt jobs and check suite in [#3345](https://github.com/fyodoriv/agentbrew/issues/3345), and the completeness and stop controls from [#3343](https://github.com/fyodoriv/agentbrew/pull/3343).

Startup failure prediction for [#3348](https://github.com/fyodoriv/agentbrew/issues/3348):

- **Hypothesis:** Matching an empty failed push to its listed workflow path and verifying the same single attempt against the exact run, jobs and check suite will let preparation continue past both startup failures.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats`. Replay two startup failures, a skipped job and four timed jobs. Count evidence requests, repeat with a warm store, change the listed commit, suite and workflow path separately, damage the evidence and test both request limits.
- **Success:** The four runs yield 0, 0, 0 and 117 seconds in 12 evidence reads. An unchanged warm replay spends 0 evidence reads. All 3 changed listings trigger 2 reads and report the conflict as unreadable. At least 10 negative controls yield 0 false zeroes, 0 lost verified rows and 0 leftover locks.
- **Pivot:** Block delivery on 1 false zero, changed normal total or request past either limit. Leave unresolved runs unreadable.
- **Anchor:** The historical startup failures in [#3348](https://github.com/fyodoriv/agentbrew/issues/3348) and the empty cancellation proof in [#3346](https://github.com/fyodoriv/agentbrew/pull/3346).

#### Cancelled final retry prediction (#3351)

- **Hypothesis:** The two complete history lists can confirm that a cancelled final retry added no work and preserve the seconds from earlier attempts.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats` on the synthetic replay and its controls. The owner will measure the live window separately.
- **Success:** Save one row with 970 seconds. Accept zero damaged cases, repeat zero evidence requests on a warm read, and exceed neither request limit. Keep the existing cancellation, startup failure and ordinary retry controls green.
- **Pivot:** Keep the result unreadable if a damaged case passes or the result loses even one verified second.
- **Anchor:** The two attempts and four timed jobs in [#3351](https://github.com/fyodoriv/agentbrew/issues/3351), and the empty-attempt proof from [#3345](https://github.com/fyodoriv/agentbrew/issues/3345) and [#3348](https://github.com/fyodoriv/agentbrew/issues/3348).

#### Explicit startup failure prediction (#3354)

- **Hypothesis:** A separate proof for a named workflow with an explicit `startup_failure` verdict will recover both single-attempt pushes that stopped the weekly scan. The existing proof only recognized empty cancellations and failed pushes named after their workflow file.
- **Measurement:** Run `bats -f 'CI runner minutes' revamp/tests/acceptance-integrity.bats` on synthetic fixtures. Count cold and warm evidence requests, change the listed identity, and test incomplete evidence and both budgets. The owner will replay the live cases separately.
- **Success:** Both synthetic pushes contribute exactly 0 job seconds in 5 evidence requests each. An unchanged warm pass uses 0 evidence requests. At least 10 damaged cases produce 0 false zeroes, 0 altered control totals, 0 requests past either limit and 0 leftover locks.
- **Pivot:** Keep the result unreadable if one damaged case passes, one job second is lost, or one request exceeds either limit.
- **Anchor:** The two named workflows and failed scan in [#3354](https://github.com/fyodoriv/agentbrew/issues/3354) and the existing proof in [#3348](https://github.com/fyodoriv/agentbrew/issues/3348).

`ci_runner_min_per_merge_7d` is the run time of every job (its `completed_at` minus `started_at`, every attempt) of every completed workflow run created in 7 days, divided by the PRs merged in 7 days. Parallel jobs each count. It replaced `ci_minutes_per_merge_7d` on 2026-12-13 (#1690): that gauge summed each run's wall time, which hides parallel jobs and counts queue waits. Its old PostHog values (415 and 424) are kept under the old name.

The gauge lists the same eight UTC calendar dates for each repository. It verifies each page against the REST count. At 1,000 runs or more it splits the inclusive range into two ranges with no shared second, then checks the combined count and confirms that the children contain every ID from the parent page. The verified count may exceed the parent count only at the observed ceilings of 1,000 and 2,500. A capped second, a missing page, a changed count or a repeated run ID within a repo makes the gauge unreadable. Each scan may issue up to 512 run-list requests and stops at the configured API reserve.

- `metrics.sh` saves the repo, run ID, latest attempt number, total job seconds as an integer, and an evidence marker in the owner-only file `~/.cache/revamp/runner-minutes.tsv`. Rows backed by job records use `jobs-v2`. Older rows, including rounded `jobs-v1` rows, get a fresh read within the existing request limits. Unchanged verified attempts need no evidence requests. Store updates are atomic and keep rows for the verified window. `REVAMP_RUNNER_STORE` moves the store. Its adjacent `.lock` directory belongs to one collection pass. TERM stops the in-flight collection and releases the lock before the command exits. If a force-kill leaves the lock behind, confirm that no collector is running before removing it.
- The gauge compares total seconds with each threshold scaled by 60 seconds and the merge count. The display stays in minutes per merge, rounded down to one decimal.
- The gauge reads every page of [GitHub's attempt-specific job list](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt) for each attempt and checks job IDs, run IDs, completion and timestamps. A completed job marked skipped contributes zero. Missing, incomplete or conflicting evidence makes the gauge unreadable. A failed request also makes it unreadable. Parallel jobs can overlap, so workflow wall time cannot prove the sum of job durations. The store can keep verified sums from other runs.
- An empty attempt can prove zero for a completed single-attempt cancellation or a failed push that never reached a job. The run list and exact run record must agree on the run, attempt and verdict. For a failed push, both records must also report the workflow file path as the run name, with matching paths, commit SHAs and check suite IDs. The run must link to a completed GitHub Actions check suite for the same commit and verdict. The suite must report zero latest checks. The attempt job list, all-attempt job list and the suite's full check-run list must each report a zero count and an empty list.
- The store marks these zeroes `cancelled-v1` and `failed-v2`. A warm row needs a fresh listing for the same run, single attempt and qualifying verdict. The failure marker also records the verified commit SHA, suite ID and workflow path. All three must match the fresh listing, where the path must still be the run name. Older failure rows without these fields need a fresh proof. A later attempt invalidates the row and requires complete job data for every attempt.
- A completed single-attempt push with the explicit `startup_failure` verdict uses its own proof. The fresh listing and exact run must match on the ID, attempt, verdict, push event, workflow name and path, head SHA and suite ID. The matching GitHub Actions suite must also report `startup_failure` and zero latest checks. The attempt jobs, all jobs and all checks must each report a zero count and an empty list. The `startup-failure-v1` row saves the workflow name and path, head SHA and suite ID. Reuse requires the same fresh listing, including the verdict and push event.
- A cancelled final retry can preserve verified earlier job seconds when at least one earlier job has a positive duration. The fresh listing and exact run must agree on the run ID, latest completed attempt, cancellation, commit SHA, workflow path and check suite ID. The latest attempt's job list must explicitly report zero jobs. The same completed GitHub Actions suite must report zero latest checks. The full job and check histories must each fit on one page and match all verified earlier job IDs, statuses, conclusions and timestamps exactly. Missing data, duplicates and inconsistent counts make the run unreadable.
- Each check in the retry history must identify the same suite, commit SHA and GitHub Actions app. It must have a known completed conclusion. A skipped job contributes zero. Its timestamps can be absent or null. Each supplied timestamp must be valid, and the start may come after completion for a skipped job.
- A verified retry row uses `cancelled-retry-v2` with its commit SHA, suite ID and workflow path. A fresh completed listing must match those fields, the run ID, the cancelled verdict and the attempt number before the collector can reuse the row. Older retry rows need a fresh proof with the stricter checks.
- The ordinary gauge needs budget for at least one request per attempt of every missing run, plus the reserve (1,000 calls by default, set by `REVAMP_RUNNER_RESERVE`). Below that minimum, it makes zero job requests. Each page and each empty-attempt evidence read uses one call. Requests run one at a time and a refusal stops the pass. Other readers on the same GitHub account can use the shared budget between checks.
- To prepare a cold store by hand, run `bash revamp/metrics.sh prepare-runner-minutes 100`. Choose a limit from 1 to 200 evidence requests per pass. The command checks the current run window within the separate run-list limit and shared reserve. It prints how many rows it prepared and how many remain. A single run needs enough room for every attempt page. An empty cancellation or startup failure needs room for five requests in the same pass, including the first attempt page. An empty final retry needs one page per attempt plus the four proof reads, so the two-attempt case needs six requests. The command sends no metrics and is off by default.
- Sampling was tried and rejected: 10 runs per workflow missed the exact dotfiles total by up to 60%, because a few runs carry most minutes (one dotfiles CI run had 581 of the week's 2,306).
- The three weeks before the baseline were not read: one jobs read per run would cost about 5,000 API calls a week of history.

### Viewer sync delays

`python3 -I revamp/viewer-sync.py [data-directory]` reads only `debug.log.1` and
`debug.log` in the supplied directory or the default AgentsView data directory.
Each log date shows full reads for subagent title changes, cost records, late
hooks, identity changes, new PR links and other reasons. It shows the longest
recorded sync in seconds, database lock waits and completed sync lock totals
over five seconds, failed sync operations, lines reporting a nonzero exit or
an unreachable server, and the subset with an explicit exit 69.
The same wait can count twice if both a database line and a finished sync
report it. A sync that never finishes is missing from the longest sync time.
Heartbeats repeat cumulative waits and are skipped. Rotation can leave a partial
day. The CLI reports failures to its caller, so check caller exit codes before
concluding that no calls failed.

### G13 tool failures

`python3 -I revamp/tool-failures.py` prints the failed percentage and call count
for Claude sessions started in the last 14 days. The denominator includes every
call. The script rounds a half up to one decimal place with whole numbers before
the limit check, so every SQLite version gives the same rate.
The viewer must be current within one day. No message text is queried.

For shell errors, match the tool and result together. Three answers count only
for a call with one real step: pending checks (status 8 with a pending row from
`gh pr checks`), a `git merge-tree --write-tree` conflict and a
`check-preregistration.mjs` finding (both status 1). Before that step, only `cd`
to a literal folder, variable assignments and `timeout N` are allowed. A loop, a
pipe, `||`, `sh -c`, `eval` or another command keeps the call a failure. Every
line of the check output must be a finding, a warning or an exempt block.

Also exclude simple searches or predicates with an empty status-1 result,
and status-1 comparisons. A quoted pipe in a pattern is literal. For a zero
count with status 1, accept only a standalone search or one preceded by simple
directory changes, echoes or variable assignments. The entire cleaned output
must equal `0`. Any extra output, even an echoed line, counts as a failure.
Keep pipelines, other compound searches, refusals and missing or conflicting
evidence as failures.

### Hook false blocks

A false block is a call that a hook stopped and should not have. Two kinds of week measure it:

| Week | Start | The hook | The decisions |
|---|---|---|---|
| report-only (before an M6 port) | `start <hook>` | does not block | its `would-block` rows |
| audit (#2696) | `audit <hook>` | stays on; no setting and no hook changes | its real refusals (`block` rows) |

All commands are `bash revamp/hook-false-blocks.sh …`. A week is 7 days (UTC); `--days N` changes it. A hook has one week at a time; one lock covers both week files.

1. Start the week. A report-only week ends by itself: the day after it, the hook blocks again.
2. Each week has a random sample of 60 decisions, drawn with a fixed seed. `sample <hook>` prints it. A week with fewer decisions has all of them in its sample.
3. After the week, `judge <hook>` gives one decision at a time to a second model. Its final report uses the week selected at the start, even if the sample is empty. `mark <id> right|wrong` sets a mark by hand. The last mark of a decision decides.
4. `report` prints one line per hook: its week and kind, the decisions the sample stands for, the sample's right, wrong and unmarked, the share of wrong blocks `wrong / (right + wrong)`, its 95% range (Wilson score interval) and the replaced rows. The share shows when the week has ended and the whole sample has a mark.
5. `ready <hook>` exits 0 at that same point. It exits 2 for a week that starts over 30 days ago: log rotation may have deleted its rows. Before a hook's M6 port starts, `ready <hook>` must exit 0 for a report-only week.

**Who judges, and what it gets.** Chat text goes only to the vendor that already holds the chat, on the owner's own account, over stdin. No program argument holds chat text. The text goes only to the vendor whose program ran the chat. That vendor has it already. Another vendor gets facts only.

| The chat | Judged by | Gets |
|---|---|---|
| Claude | Claude (personal Pro or Max) | the hook, its reason, the tool name, one or two tool results |
| Codex | ChatGPT through `codex` (personal plan) | the same |
| Kimi | ChatGPT through `codex` | facts only |

Facts only are: hook, tool name, exit status, "same call passed later: yes or no" and the seconds until then. A Claude or Codex chat also gets only facts when:

- The chat, the environment or the user's settings name another provider, base address or proxy. Settings that cannot be read count too.
- The chat's folder is unknown, deleted or unreadable.
- A Codex chat's folder, or a folder above it, has its own `.codex/config.toml` (your user file does not count).
- The word `private` or `data` is in the text, in any case. A folder with that name counts. The macOS system folders do not count: `/private/tmp`, `/private/var` and `/private/etc`, absolute and in lower case.
- The private-reference pattern or `gitleaks` finds anything in the full text, before any cut. If the facts themselves hit, nothing is sent.

The prompt, the assistant's text and the tool input are not sent as such, but a hook reason or a result can quote a part of them. The scans cover both. The home folder and e-mail addresses are replaced. Both scanners read a pipe, so no file holds the unscanned text. `sample` and `list` run the same check on each logged reason and print `[hidden: private text]` on a hit, or when they cannot scan. The judge needs a personal machine, `codex`, `yq`, `gitleaks` and the private-reference pattern. `judge <hook> --preview` shows the first decision, the vendor and the data, and sends nothing. When you redirect a text preview, it shows the vendor and byte and line counts. A redirected facts-only preview also prints the facts. Neither prints chat text. The verdict `unsure` leaves no mark.

**Finding the decision in the chat.** A refusal or report-only row can carry `placeId`. For a tool hook this is the host's tool call ID. For Stop it is the call ID from the last finished result of the current turn in the final 64 KiB of the transcript. The lookup saves no text, name or path. A missing file or an unreadable tail can leave the field absent.

The judge first looks for that exact call ID in the row's session, even if several hooks acted in the same second. No match gives `not-judged:id-not-found`. Multiple matches give `not-judged:id-not-unique`. A refused tool call or a Stop call without a result gives `not-judged:missing-result`. A Stop ID from a previous turn gives `not-judged:wrong-turn`. None of these uses a time guess.

For a refusal with an ID, the judge uses the hook feedback from the matching result or Stop record when available. The same privacy checks apply. It looks for a retry after the refusal, so a parallel call already in progress cannot count as a retry.

Claude calls come only from assistant records. Repeated copies with the same ID, tool name and input count once. A summary, a meta record or a task notification does not start a user turn.

For a row with `event: Stop` and no ID, only a real refusal with unique Stop feedback can be judged. Otherwise the reason is `not-judged:missing-stop-id`. Expect this often for a would-block of a Stop hook.

For legacy rows without an event or ID and other tool rows without an ID, a call counts only when it is the one match: the row's tool, the same turn (between two user messages), and at most 120 seconds before the row. Hook feedback counts only where the program writes it: a tool result or a system record. A user message that quotes a hook never counts. It never guesses:

- No chat is found, two agents hold the session, two hooks acted within the same second (would-blocks only), or none or several places fit: the decision is marked `not-judged:<reason>`.
- Nothing after the next user message is used.
- The next rows of the same seeded order replace a left-out one in the sample. The `replaced` column of `report` counts them.
- A mark by the owner always wins. The judge keeps every existing mark. One judge run works at a time, and `--limit N` allows at most N model calls.
- A week with no rows is `no data`: not ready.
- The share still needs a `right` or `wrong` mark for the whole sample. When every decision is left out, `judge` and `ready` say so and exit 1.

**The three busiest Stop and Bash hooks (#2696, done by 2027-01-22).** The owner starts the audit weeks:

```bash
bash revamp/hook-false-blocks.sh audit retry-failed-before-stop
bash revamp/hook-false-blocks.sh audit detached-start-needs-watch
```

`verify-before-completion` has a report-only week until 2026-12-30. After a week ends, look at one decision, then judge the sample:

```bash
bash revamp/hook-false-blocks.sh judge verify-before-completion --preview
RUN_GOAL_JUDGE_PERSONAL=1 RUN_GOAL_JUDGE_VENDORS=2 bash revamp/hook-false-blocks.sh judge verify-before-completion
bash revamp/hook-false-blocks.sh report
```

The owner then checks 10 of the sample with `sample <hook>` and `mark`. Act on each share: under 5% wrong, leave the hook as it is. Over 30%, make it a warning until it is fixed. Write the three shares here, with the sample size.

- The gauge `hook_false_blocks_7d` is the number of `would-block` rows marked `wrong` in the last 7 days, over all hooks. Only this number is sent.
- It is not readable before the first week starts, while a row of the last 7 days has no mark, or when a file is malformed. It is never sent as 0 then.
- Only rows from a real agent session count. The rows hold hook messages, which can quote commands and paths, so they stay on this Mac.
- A hook in its week lets every call run. Start a week for a hook that guards data or secrets only when the owner says yes.
- Files: the report-only weeks are in `~/.config/agentbrew/hook-report-only.tsv` and the audit weeks in `~/.local/state/revamp/hook-audit-weeks.tsv` (`hook`, `since`, `until`), the marks in `~/.local/state/revamp/hook-block-marks.tsv` (`id`, `hook`, `mark`, `by`, `date`; the last line per id decides).

## Daily report checks

These rule checks go in the daily report, not to PostHog.

| Rule | Theory | Check | Success | Pivot |
|---|---|---|---|---|
| N10 (#1700) | a fix within 8 hours on the same files belongs in the original PR, so a daily list of split fixes cuts them | `bash revamp/split-fixes.sh` lists each split fix of the last 7 days: a `fix` or `revert` PR, opened after an earlier PR in the same repo merged, merged at most 8 hours after it, on one of its files. It reads one UTC day per request. If the request fails with HTTP 502, HTTP 504, or `unexpected end of JSON input`, it gets the complete daily PR numbers from REST search and reads details for up to ten PRs at a time. It splits a batch once if the same kind of error recurs. Each batch must return exactly its requested PR numbers (#3324). It reads up to three long file lists at a time over REST and checks the exact count of distinct, valid paths. If a read fails, it waits for the other reads in the group before it exits (#2665, #3324). Exit 1 means it found a split fix. Exit 2 means a read failed or the results were incomplete or duplicated. The error names the affected day, batch, or PR. | 0 a week by week 2 (baseline 2026-12-12: 6 in 7 days) | more than 2 a week after week 2: make it a merge-gate check |
| #2531 | a daily forecast warns before the free Actions minutes run out, so no mail from GitHub is the first signal | `node revamp/actions-minutes.mjs` ([Actions minutes](#actions-minutes)). Exit 1 on a warning; exit 2 when GitHub cannot be read (never 0) | first warning on the December data within 24 h of the workflow change; a daily run under 60 s and 300 API calls | over 1,000 API calls or 180 s for a daily run: read only the billing summary and drop the per-job view |

### Actions minutes

`node revamp/actions-minutes.mjs` reads job times through `gh api` for repos you own. Archived private repos still count toward the monthly bill. The report skips archived public repos.

- **Private repos:** billed minutes this month and the forecast for the month end. Each job rounds up to a full minute. Windows counts twice, macOS ten times, self-hosted is free. The forecast uses the faster of the month's pace and the last three days' pace.
- **Public repos:** job minutes per day. They share 20 job slots.
- **Names:** private repos print as `private repo 1`, `private repo 2`, so the output can be shared. `--names` prints the names.
- **At least:** a run whose job list answers a server error counts its duration. The total then says `at least`, and the next run reads the job list again.
- **Warnings:** the private forecast is above 80% of the free minutes (`--free`, default 2,000), with the workflow that uses most. Or one public repo used over 14,400 job minutes in a day (half of the slots), with the job.
- **Cache:** `~/.cache/revamp/actions-jobs.json` (owner-only) keeps the job times of finished runs. The first run reads the whole month and takes the longest. The last output line gives the API calls and seconds.
- **Check on recorded data:** `node revamp/actions-minutes.mjs --replay revamp/data/actions-minutes-2026-12.json` (made-up repo names).

Limits: public jobs come from GraphQL, which has no runner labels, so a self-hosted public job counts as a slot. Repos of another organization have their own slots and minutes and are not read. A re-run of a run created before the read window is not seen.

`gh` extensions checked on 2026-12-22: [`codiform/gh-actions-usage`](https://github.com/codiform/gh-actions-usage) gives elapsed time, with no rounding, multipliers, forecast or job names. [`fchimpan/gh-workflow-stats`](https://github.com/fchimpan/gh-workflow-stats) gives run statistics of one workflow. Neither covers the counts above.

## Owner minutes (S21)

`bin/upkeep-report` gives each week `owner_minutes`, from `bin/owner-time` (#2059). No self-report. The method was fixed before any weekly result was read. Weeks and days are UTC.

Two sources, both on this Mac:

- **App time**: `/app/usage` in `~/Library/Application Support/Knowledge/knowledgeC.db`, for Orca, the Claude app, Ghostty and Terminal. It needs Full Disk Access and keeps about 28 days.
- **Typed prompts**: Claude Code (`~/.claude/projects`) and Codex (`~/.codex/sessions`), main thread only.

`owner-time snapshot` saves new rows to `~/.local/state/revamp/` (mode 600): `owner-app-time.tsv` and `owner-typed-prompts.tsv` (time, and `tooling` or `other`). No prompt text, title, file name or session id is saved. `metrics.sh` runs it first; it reads every transcript, so it takes about a minute. `owner-time weeks --json` prints the weekly minutes. `owner-time snapshot --prompts` saves only the prompt rows and needs no Full Disk Access, because it reads the chat transcripts and never the app usage database.

1. **App minutes per day**: merged time with one of the four apps in front.
2. **Typed prompts**: Claude Code prompts marked `human` or `sdk`, or unmarked, including prompts queued mid-turn. Left out: meta lines, summaries, task and CI notifications, command output, interrupt markers, agent mail, and the first prompt of a worker session (folder `sprint-`, `port-`, `revamp-` or `verify-`). Where app time exists, a prompt must also fall in an app span, or within 2 minutes of one.
3. **Tooling**: a session that changed a file in one of the four repos or their worktrees, or ran `git commit`, `git push` or `gh` on one. A file careerbrew's `.gitignore` excludes (job search data) does not count.
4. **A week**: the sum over its days of app minutes x (tooling prompts / all prompts). A day with app time and no prompt uses the week's share.
5. **9 to 22 November** have no app time. They are marked `owner_minutes_source: "estimate"`, all others `"measured"`. Tooling prompts at most 15 minutes apart are joined, and that time is multiplied by a ratio: tooling app minutes over tooling prompt minutes in the two weeks from 23 November to 6 December. If the two weeks' ratios differ by more than 30% (larger over smaller), the November weeks stay `null`. The ratio's prompts are not filtered by app span: the November weeks cannot be filtered, so filtering only the overlap weeks would raise the baseline and make S21 easier to pass.
6. **Missing app time** (a hole) is the stretch from 23 November to the first app row macOS or the saved rows still had, or rows macOS dropped before a snapshot saved them. The ratio uses covered time only. A baseline week (ended by the locked rule change) with at most 24 hours of holes is its measured part plus the prompt minutes inside the holes x the ratio, marked `estimate`. With more, and in every later week with a hole, it is `null`.
7. **Deleted chats**: chat files are deleted after about 30 days. A snapshot saves `prompts_since`, the last change of the oldest Claude Code chat file it has seen (Codex, on a machine with no Claude Code prompt). A baseline week that starts before it gets no number. The first snapshot of a store sets the date from the files still on disk. On later snapshots, each previously observed source is checked separately. When its oldest retained file and prompt are newer than the last complete snapshot, the interval between them is recorded as a prompt gap. If a source has no files left, the gap ends at the current snapshot. Any week that overlaps a prompt gap is `null`, including weeks used for the baseline ratio.
8. **Missing chat folder**: when the Claude Code or Codex folder is gone and an earlier snapshot read prompts from it, `snapshot` exits 2 and no later week gets a number until it is back. When files in a chat folder changed since the last complete snapshot and the reader could read no message, typed or not, in any of them, `snapshot` also exits 2 and keeps the mark: the tool may have changed its record format.

A week is `null`, never 0, when it cannot be read: before 9 November, older than `prompts_since`, not yet covered by a snapshot, without app rows or typed prompts, or with holes that point 6 does not fill. A transcript record of an unexpected shape is skipped and counted; it does not hold back later weeks.

Limits:

- This Mac only.
- Reading time in a browser is not counted.
- Claude Code deletes old transcripts, so run a snapshot at least every few weeks.

## Not measured yet

One guard has no data source yet. It has a task with a milestone, so it is not forgotten:

- Agent hours per merged PR: a field in the upkeep report from M3, read at M15 ([#1676](https://github.com/fyodoriv/agentbrew/issues/1676)). This is the unit of the agent-cost guard; money spent on models is not measured. CI runner minutes per merged PR is a different cost.

A gauge with no reading yet (baseline "none" above) shows "not readable yet" and its story stays red; the work it gates waits for its first reading, as the pivot lines say.

## Checking results against theories

At each milestone review:

1. Run `bash revamp/metrics.sh due`. If it says `due`, run the suite and send.
2. Open the dashboard. For each story touched by the milestone, compare the gauge with its Success and Pivot.
3. If a Pivot fires, the plan changes before the next milestone. Record the decision in `decisions.tsv`.
4. Never fix a number by changing its gauge. A gauge change needs its own PR, with the reason.

The PostHog tiles are defined in [`posthog-tiles.json`](posthog-tiles.json). `bash revamp/posthog-dashboard.sh` creates or updates them. It needs the owner's personal key in the Keychain (service `agentbrew`, account `posthog_personal_key`).
Tiles show each gauge by its plain label (the `LABELS` table in `posthog-dashboard.sh`); a test fails when a gauge has none. Each repo health tile quotes its Success and Pivot rules from the table above, so a tile never shows a target the rule does not use. `apply` deletes tiles whose name is no longer defined, and exits 3 when the API refuses a delete. `check [--run rNNN]` marks a chart with one day of data as "no trend yet", and exits 4 when a tile query fails or returns no rows; when the saved dashboard's tiles or queries differ from these definitions; or when the run (default: the last send) is missing a gauge or story, came from a dirty or unknown suite revision, has a row whose PostHog `suite_rev` differs from the sent one (dirty, missing, mixed or foreign), or holds values in PostHog that differ from `metrics.sh`'s local copy of that send. Both scripts look for `metrics-last-sent.jsonl` beside the sync receipt selected by `REVAMP_LAST_SYNC`, unless `REVAMP_LAST_SENT` gives a different path. Without either override, they use `${REVAMP_HOME:-$HOME}/.local/state/revamp/`. The copy holds only the latest send, so `check --run` also requires that run's local copy.

## Tokens per merged pull request

Run `node revamp/token-usage.mjs`, or add `--json` to get the latest week first.
Both weeks use complete UTC days. The command reads these repositories:
`fyodoriv/agentbrew`, `fyodoriv/dotfiles`, `fyodoriv/careerbrew` and
`tasksmd/tasks.md`. Set `REVAMP_TOKEN_REPOS` to a space-separated subset to
read fewer. Any other name makes both merge counts unknown. The command then
skips the merge cache and makes no GitHub requests.

A pull request counts as delivered in two cases:

- GitHub merged it.
- A commit on the default branch says `Takes #N`, and pull request N is closed
  without a merge. A merge train writes this when it takes a pull request as
  one commit. The commit's day sets the week, and each number counts once.

To identify the changes behind a total, choose an inclusive UTC range.
Use the same repository selection for historical and recent ranges.
For a seven-day range, the train search also reads the preceding seven UTC
days. A PR first taken in that earlier week stays out of the requested
week, even if you read the report later.

```sh
node revamp/token-usage.mjs --delivered 2026-11-30..2026-12-27 --json
```

This mode reads public GitHub evidence only. It skips the count cache and
the session archive. The JSON object identifies the counter (`s29`), dates
(`from`, `through`), selected `repos` and S29 total (`merged`). When
`complete` is true, each entry in `changes` gives the public `repo`, PR
number (`pr`), integration `commit` and its first `parent`. Diff the parent
against the commit for a merge, squash or closed train PR.

A joint branch can give several delivered PRs one integration commit. Each PR
keeps its own entry, and every entry of that group has `shared_commit: true`.
Other entries do not have the field. Group entries by `repo` and `commit`, and
measure the diff of that commit once. `merged` still counts every PR.

A reader that does not know `shared_commit` still counts PRs right. It must not
measure each entry, because that counts a shared diff more than once. The
careerbrew reader draft refused a repeated commit before it knew the field, and
printed `no data`.

Each export runs GitHub searches one at a time across all repositories.
When the search quota runs out, the command prints the wait in seconds to
standard error and resumes at reset. The whole export has five minutes.
Weekly counts skip the quota check.

The four-week export took 99 seconds in a live check. The careerbrew reader
stops after 90 seconds. Save the JSON for the reading you need.

- **Fixed baseline.** Set `folder` to the frozen input folder passed to `careerbrew work measure --save-baseline "$folder"`. The baseline reads only this file and ignores `REVAMP_DELIVERED_CHANGES`.
  ```sh
  node revamp/token-usage.mjs --delivered 2026-11-30..2026-12-27 --json > "${folder:?}/delivered-changes.json"
  ```
- **Current reading.** Set `since` to the reading's start date and `yesterday` to yesterday's UTC date (both `YYYY-MM-DD`). Export `REVAMP_DELIVERED_CHANGES` as the output path. If unset, use the runner receipt folder as `runner_folder`.
  ```sh
  node revamp/token-usage.mjs --delivered "$since..$yesterday" --json > "${REVAMP_DELIVERED_CHANGES:-${runner_folder:?}/delivered-changes.json}"
  ```

Check that the saved file has `"complete": true` before use. A failed export
also writes a file. The reader skips the export if the file exists.

When `complete` is false, `changes` is empty. Treat this as no data even
when `merged` is known. `merged` is `null` if any repository lacks a count,
including when a failure stops other searches. Check `reason` for a search
limit, a failed page, a changed count or an export deadline. Missing merge
evidence or conflicting first parents still give `unreadable`.

AgentsView supplies daily new input, cache writes, cache reads and output.
Accept a lone stale archive warning only if the local status read before the first report shows a current archive and a sync that finished more than three hours after the requested window ended and no later than the report started.
Add each once. The agent and model totals are separate views of that sum.
Mean context estimates input per tool call by dividing the first three kinds
by the stats report's tool count. It is a ratio, not a per-request trace.

S29 still compares all tokens per merged PR with 13 million. The daily
report adds the following figures for context. They never change the verdict.

- `planTokensPerPR` divides tokens attributed to the plan by the same
  merge count. Use the recorded launch folder or, if empty, the recorded
  working folder. No checkout needs to exist.
- Under `apps` or `apps/tooling`, use the checkout name. Under
  `orca/workspaces/<repo>/<name>`, use the repository for any workspace
  name. In `wt` and `wt.noindex`, match a plan repository name or a
  name followed by a hyphen and suffix. The prefixes `ab-`, `df-` and
  `cb-` stand for agentbrew, dotfiles and careerbrew. Unrecognized
  worktree names stay unknown.
- We assume chats launched at the apps root or its tooling root are
  coordinator work for the plan. This assumption covers those exact
  directories only. Subfolders follow the rules above.
- `otherShare` is the fraction of all tokens from other identified projects.
  The daily report shows it as a percentage.
- `notKnownTokens` includes unmatched folders and any shortfall against
  the daily total. Above 10% for a week, the plan figure is unknown.
  An excess of up to 0.1% keeps the breakdown. Cap each reported share
  at 100% and plan cost at overall cost. A larger excess or a failed
  project read makes the breakdown unavailable. The story and daily
  report explain why. The turn reader has a separate timeout.

`meanInputPerTurn` reports the mean recorded input context per assistant
turn for each agent in each week. It reads positive context counts from
the local AgentsView archive in read-only mode. Claude can split a turn
across rows. Take the maximum for that message in its session once.
Exclude deleted sessions, output and missing readings. An unreadable
archive or an incomplete usage week shows `unknown`. This line covers all
sessions. It does not change the S29 verdict.

For the [worker trial](../skill-plugins/workflow/run-goal/references/orca-workers.md#small-worker-context),
compare the same worker cohort on 27–29 December 2026 with 24–26 December.
The [starting readings](https://github.com/fyodoriv/agentbrew/issues/2848#issuecomment-8101476797)
were 205,464 input tokens per Claude turn and 208,222 per Codex turn.
Target at least 30% less input per turn. If merged PRs per 1,000 worker
turns drop by more than 10%, retry at 250,000 for three days.

Set the folder variables privately. Repeat `--worker` for each absolute
worker path in the cohort. Use the same list for both inclusive UTC ranges.

```sh
REVAMP_TOKEN_REPOS=fyodoriv/agentbrew node revamp/token-usage.mjs \
  --baseline 2026-12-24..2026-12-26 --trial 2026-12-27..2026-12-29 \
  --worker "$FIRST_WORKER" --worker "$SECOND_WORKER"
```

The trial counts assistant turns with recorded input in those folders or
their descendants. It uses the launch folder when available and falls back
to the recorded working folder. Each range shows turns and mean input by
agent, plus total turns and average input tokens per turn. The merge rate
uses all merges in the selected repositories per 1,000 matching turns.
GitHub cannot attribute merges to a local folder. Keep the repository list
fixed. The 29 December reading is provisional until 30 December UTC.

The report maps agent and model names to fixed public buckets. Custom
labels count toward `other`. The report never prints repository names.
Each complete UTC day needs at most one row. For a day without a row, the
command asks AgentsView for that day's session count. 0 sessions is a real
zero. Any other answer leaves the week unknown, and so does a repeated row.
An answer with plan-only or partly captured sessions is not a zero either.
If AgentsView reports plan-only or partly captured sessions for the full
window, both weeks are unknown because the counts have no dates.

The search and cache always use `github.com`, even when `GH_HOST` points elsewhere.
GitHub Search supplies one merge count for each repository and week. GitHub
lists at most 1,000 search rows, but the count stays exact past that, so the
command asks for no rows and splits no range. Live check on 27 December 2026
for `fyodoriv/careerbrew`: the 7 single-day counts for 20–26 December added up
to the week's count (895 = 895). The counts of the two weeks from 13 December
also added up to the 14-day count (309 + 895 = 1,204).

A run makes at most 8 searches: one for each of 4 repositories and 2 ranges.
GitHub allows 30 a minute. The commit list and the pull request states use the core
and GraphQL limits. Incomplete or failed reads are refused.
So is a `Takes #N` number that GitHub does not return as a pull request: the
report names the number, shows the count as unknown and caches nothing. Only verified
counts are cached for an hour. A failed read or a week without merges leaves
tokens per merged PR unknown.

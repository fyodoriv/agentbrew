# Tooling revamp: metrics and theories

How we know the repos are going well while the revamp runs.
Each end-state story in [`STORIES.md`](STORIES.md) has a theory (why the change should help) and one or more numbers that test it.
The numbers go to PostHog, so we can compare them with the theory as the work goes on.

## How it works

1. Run the stories: `bash revamp/run.sh`. It writes `revamp/last-run.tsv` and a receipt.
2. Send the numbers: `bash revamp/metrics.sh`. Use `--dry-run` to see the events without sending.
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
- A kept read answers only the same `gh` command line: the same repo, dates, page limit and fields. A failed read is never kept.
- `REVAMP_GH_CACHE_TTL=<seconds>` changes the 10 minutes; `0` reads GitHub every time and keeps nothing. `REVAMP_GH_CACHE_DIR` moves the folder.
- Files older than a day are deleted by the next run.

Reads that do not go through `gh` (git, npm, brew) and the career-ops pin check are not kept.

### Merged-PR commits are a second, small read

The merged-PR list leaves out `commits`. With it, `gh pr list` asks GitHub for 100 authors of each of 100 commits of each of 100 PRs a page. That is 1,000,000 nodes, over GitHub's 500,000-node limit, so every read failed (#1779).
Story S05 and `prs_14d_two_judges_pct` need the commit ids. They read them with one GraphQL search per repo (`PR_COMMITS_QUERY` in `tests/helpers.bash`): 10,100 nodes a page, the newest 100 commits of each PR.
A listed PR that this search does not return makes S05 incomplete and the gauge unreadable. It is never judged with no commits.

## What is sent

Two events, both content-free:

| Event | Properties | One per |
|---|---|---|
| `revamp.story` | `story` (S01…S25), `status` (green, red, incomplete), `green` (true/false) | story, per run |
| `revamp.gauge` | `story` (S01…S25 or `health`), `name`, `value`, `unit`, `direction` (up = higher is better), `target` (a number or a rule label), `readable`, `success_met` (true/false, numeric targets only), `pivot_met` (true/false, gauges with a documented pivot only) | gauge, per run |

Both carry `run_id` (one per run), `suite_rev` (the suite's commit) and agentbrew's random install id.
They never carry names, paths, titles or the reasons from `run.sh`. Every property must be a number, a boolean or a short token (`[A-Za-z0-9_.:$-]`, at most 64 characters). An event with any other value is dropped, nothing is sent and the run exits 5.
A gauge whose evidence cannot be read (GitHub down, a tool not built yet) is sent as `readable: false` with no value. It is never sent as 0. The dashboard shows it as "not readable yet".

`target` is the number written in the tables below, or a short label when the rule has no fixed number:

- A number: the written Success value. S10 sends the hook total of the same run for `claude_hook_commands_native`. S16 sends the number of features in `data/job-search-features.txt`.
- `trend_down`: should fall from the first run (`open_task_issues`, `launchagents_installed`, `commits_7d_human`).
- `trend_flat_or_up`: should hold or rise (`prs_merged_7d`).
- `under_25pct_rise_2w`: flat or down; the pivot is a 25% rise over the first run that lasts 2 weeks (`ci_minutes_per_merge_7d`).
- `count_only`: a count to read, with no target (`claude_hook_commands`, `owner_decisions_open`).
- `hook_total` or `features_listed`: the S10 or S16 number could not be read on this run.

S16 and `job_search_parity_pass` read the same tracked Markdown record in careerbrew, such as `docs/job-search-parity.md`. Each listed feature with a row like `| alerts | pass |` counts once, regardless of case. Inventory lines that start with `#` after optional whitespace are comments and never count. If the inventory is unavailable, the gauge counts distinct passes and leaves the target unknown. S16 also requires a candidate revision and rejects any fail row.

A gauge with a label target carries no `success_met`: one run cannot decide a trend. Read its chart against the rule. A target is never sent as 0 in place of a rule.

A pass or pivot decision never uses the rounded display value: `success_met` says whether the unrounded reading meets `target` (down: at or under; up: at or over), and each gauge with a documented pivot line sends `pivot_met` for the unrounded reading (down: strictly past the pivot; up: strictly under it). So 25.09% upkeep reads `value: 25.0` with `success_met: false`, and 5 reverts in 99 merged PRs reads `5.0` with `pivot_met: true`.

### When it sends

It sends only when all of these hold:

- agentbrew telemetry consent is `yes`;
- `DO_NOT_TRACK=1` and `AGENTBREW_TELEMETRY=0` are not set;
- there is no telemetry sink policy file. A corporate machine has one, and nothing from it reaches PostHog;
- the agentbrew project key (`phc_…`, send-only) is present.

Otherwise it prints why and exits 0.

## Theories and numbers

Targets marked "trend" have no fixed end value. They should move in the stated direction from the first run.
"Baseline" is the first run sent, on 2026-12-07.

| Story | Theory (we believe…) | Gauge | Success | Pivot |
|---|---|---|---|---|
| S01 | an undo tag in every repo makes the revamp safe to start | `undo_tags_on_origin` | 4 of 4 | dotfiles still has no tag when M1 ends: M1 stays open (owner decision 2026-12-07: repair the dotfiles root commit first, never accept 3) |
| S02 | goals that finish with no skill edits mean the skills are stable, and the churn was rule-driven | `eval_only_commits_28d` (worst skill-week), `goals_zero_skill_edits_28d` | worst week ≤ 1; ≥ 1 clean goal in 28 days | still > 3 after M3: churn is not rule-driven, so revisit the rule cut |
| S03 | one weekly report with history makes upkeep visible | `upkeep_baseline_weeks`, `upkeep_weeks_reported` (valid weeks only: dated, distinct, ended) | 8 baseline weeks before the first rule (the M3 rule gate); 12 complete weeks by M15 | baseline below 8 when a rule PR is ready: hold the rule; report not built by week 1: build it before any other M3 work |
| S04 | most upkeep comes from our own rules, so changing the rules cuts net upkeep by 75% | `net_upkeep_pct_of_baseline` (one decimal, rounded down; the same windows as S04) | ≤ 25.0 | > 60 after 4 weeks of new rules: rules are not the cause, so re-plan |
| S05 | linking each PR to a real issue and two judges stops work nobody asked for | `prs_merged_14d`, `prs_14d_closing_issue_pct`, `prs_14d_two_judges_pct` (both percentages use the S05 cohort from the locked UTC activation time and its respective request or judge rule; none is unreadable) | 100% and 100% | < 50% two weeks after the rule: the rule is too costly, so simplify it; below 100% once #1670 is on: stop merging and fix the gate |
| S06 | tasks in GitHub Issues with five fields are easier to act on and to measure | `tasks_md_files_in_tooling`, `open_task_issues`, `task_issues_missing_fields` | 0 files, 0 missing fields, open issues trend down | open issues keep rising for 4 weeks: filing outpaces doing, so add a WIP cap |
| S07 | one task store for every repo is simpler than a second lint to keep (owner answer Q3) | `apps_on_issues`, `apps_with_npm_tasks_md` | 3 apps on issues, 0 on npm, 0 tasks lost (S07 maps each task to its own issue) | an app loses a task in the move (S07 names it): stop, restore its TASKS.md from git, fix the import |
| S08 | one brew command is the simplest install | `agentbrew_hook_brew_installed` | 1 | brew tap fails on a clean Mac: ship a release binary instead |
| S09 | old npm users find the new home only when the notice names it | `npm_packages_deprecated` | 5 of 5 | — (data only) |
| S10 | a native hook binary makes every agent turn faster | `claude_hook_commands`, `claude_hook_commands_native` | native = total, median < 10 ms | median ≥ 10 ms after the port: profile before porting more |
| S11 | every skill in every agent removes "works in Claude only" surprises | `skills_missing_outside_claude` | 0 | > 10 after the sync change: the sync model is wrong, so fix it upstream |
| S12 | Rulesync can render our rules, so our delegates can go | `sync_delegates_left` | 0 | upstream declines: keep our renderer and file the gap |
| S13 | stock macOS and Homebrew tools can replace our LaunchAgents | `launchagents_installed` | trend down | count rises: a new job slipped in, so find its owner |
| S14 | one Ollama owner ends port fights | `ollama_launchagents_ours` | 0 | Ollama app fails to start models: keep one of ours, never two |
| S15 | careerbrew without Python is easier to keep | `careerbrew_py_files` | 0 | port stalls for 4 weeks: keep Python for the stalled part |
| S16 | a parity record keeps job search from losing features | `job_search_parity_pass` | every feature in `data/job-search-features.txt` | any fail row: do not replace |
| S17 | fixes upstream cost less than keeping them ourselves | `upstream_contributions_merged` | 4 of 4 | a PR open 6 weeks with no review: fall back and keep ours |
| S18 | the replace list is real only when the old code is gone | `core_rows_old_path_left` | 0 | — (data only; S13–S17 carry the pivots) |
| S19 | plans in issues stay current; plan files go stale | `plan_files_in_repos`, `plan_issues` | 0 files; ≥ 1 issue per repo | — (data only) |
| S20 | the owner steers by one page at 9 am and 6 pm (R3), so a missed report means a missed pivot | `daily_report_age_h` (one decimal), `daily_report_late_7d` | ≤ 16 h at every check (night gap: 15 h); 0 missed slots in the past 7 days | `daily_report_late_7d` ≥ 2: the reporter is not reliable, so schedule it, also with no merge. No first report by day 1 evening: no revamp PR merges until it exists |
| S21 | less upkeep saves owner time (baseline: mean minutes in the last four complete weeks ending by the locked change) | `owner_minutes_week_4w` (mean of the latest 4 weeks, all on or after the locked first rule change, not rounded; an early signal) | both 4-week means below baseline and ≤ 230 across 8 post-change weeks | > 270 after 4 weeks of new rules: stop cutting tooling and ask where the time goes |
| S22 | checking each tool in all seven agents catches "works in Claude only" before a deletion | `agent_envs_passing` (newest row decides; evidence names the agent, commit and each tool in `data/agent-tools.txt`) | 7 of 7 within 30 days | below 7 when an M8 batch is ready: hold the batch; an agent cannot run a check for 2 milestones: name it unsupported in the plan instead of counting it |
| S23 | a rehearsed restore makes the deletions in M6, M7 and M8 safe | `restore_rehearsal_age_days` (newest row per target decides, and the LaunchAgent restore rehearsal counts too) | ≤ 30 before each deletion batch | unreadable or > 30 days when a deletion PR is ready: hold it; 1 or more newest rows not identical: no deletion until a full rerun passes |
| S24 | a careerbrew job search on a pinned career-ops commit with the US-only location fix does not drift with upstream releases (E1, E2; baseline 2026-12-09: pin = cd3a80d7, green) | `career_ops_pin_ok` (1 when the S24 check passes, 0 when red, unreadable when GitHub cannot be read) | 1 at every check | 0 when job search prep starts (January 2027): hold the search and re-pin to a full SHA with the fix |
| S25 | one worker per host (Claude, Codex, Kimi) keeps plan tasks moving without the owner starting each one (decisions H1, H2; baseline 2026-12-09: all three hosts have a working row) | `worker_hosts_active` (hosts whose newest `workers.tsv` row is working or done within 2 days; no receipt reads 0) | 3 of 3 | < 2: the worker setup is not paying off, so drop to the hosts that work, record it in `decisions.tsv`, and fix the launch before adding hosts back |

## Repo health

These answer "are our repos going well?" outside any one story.

| Gauge | Theory | Healthy |
|---|---|---|
| `prs_merged_7d` | output stays steady while upkeep drops | trend: flat or up |
| `pr_lead_time_median_h` | smaller PRs merge faster (median; mean of the two middle PRs for an even count) | ≤ 24 h |
| `main_ci_success_pct` | the main branch stays green; timed-out and failed runs count, skipped and cancelled do not | ≥ 95% over the last 20 runs per repo |
| `commits_7d_human` | gross change volume falls as upkeep falls | trend: down while `prs_merged_7d` holds |
| `open_prs_older_7d` | work in progress stays small, so nothing rots (Little's law: fewer open items, shorter waits) | 0; pivot: rises 2 weeks in a row, so stop starting and finish open PRs |
| `reverted_merges_14d_pct` | judge-gated merges stay safe without owner review (DORA change failure rate; one decimal, so 1 in 19 reads 5.2) | ≤ 2%; pivot: > 5%, so add a third judge and a second passing round for that area (the owner does not review code) |
| `ci_minutes_per_merge_7d` | the revamp does not buy speed with CI time | trend: flat or down; pivot: up 25% from the first run for 2 weeks, so find the slow job first |
| `owner_decisions_open` | execution never waits on the owner by surprise; every wait has a due date (`decisions.tsv`) | a count to read, not a target: each pending row closes by its due date |
| `owner_decisions_overdue` | the same, past the due date | 0; pivot: 1 or more, so the daily report puts it first and the blocked stream stops |
| `hook_false_blocks_7d` | hooks that block wrongly cost the owner time, so the M6 port order follows the false blocks each hook logged in its report-only week ([below](#hook-false-blocks)) | a count to read, not a target: readable for each hook before its M6 port starts; pivot: no hook logs a would-block in its week, so order the ports by churn only |

### Hook false blocks

A false block is a call that a hook stopped and should not have. Each hook gets a report-only week before its M6 port:

1. Start the week: `bash revamp/hook-false-blocks.sh start <hook>`. For 7 days (UTC) the hook does not block. It logs each call it would have blocked as a `would-block` row in the hook decision log. The day after, it blocks again by itself.
2. Mark each row. `bash revamp/hook-false-blocks.sh list` prints the rows with no mark: id, time, hook, session and the hook's message. The owner or a judge runs `bash revamp/hook-false-blocks.sh mark <id> right` (the block was correct) or `mark <id> wrong` (a false block). A judge adds `--by judge:<name>`.
3. Read the result. `bash revamp/hook-false-blocks.sh report` prints one line per hook: its week, would-blocks, right, wrong, no mark, and its false-block count.
4. Before a hook's M6 port starts, `bash revamp/hook-false-blocks.sh ready <hook>` must exit 0. It does when the week has ended and every row of it has a mark.

- The gauge `hook_false_blocks_7d` is the number of rows marked `wrong` in the last 7 days, over all hooks. Only this number is sent.
- It is not readable before the first week starts, while a row of the last 7 days has no mark, or when a file is malformed. It is never sent as 0 then.
- Only rows from a real agent session count. The rows hold hook messages, which can quote commands and paths, so they stay on this Mac.
- A hook in its week lets every call run. Start a week for a hook that guards data or secrets only when the owner says yes.
- Files: the weeks are in `~/.config/agentbrew/hook-report-only.tsv` (`hook`, `since`, `until`), the marks in `~/.local/state/revamp/hook-block-marks.tsv` (`id`, `hook`, `mark`, `by`, `date`; the last line per id decides).

## Daily report checks

These rule checks go in the daily report, not to PostHog.

| Rule | Theory | Check | Success | Pivot |
|---|---|---|---|---|
| N10 (#1700) | a fix within 8 hours on the same files belongs in the original PR, so a daily list of split fixes cuts them | `bash revamp/split-fixes.sh` lists each split fix of the last 7 days: a `fix` or `revert` PR, opened after an earlier PR in the same repo merged, merged at most 8 hours after it, on one of its files. Exit 1 when it finds one; exit 2 when GitHub cannot be read (never 0) | 0 a week by week 2 (baseline 2026-12-12: 6 in 7 days) | more than 2 a week after week 2: make it a merge-gate check |

## Not measured yet

One guard has no data source yet. It has a task with a milestone, so it is not forgotten:

- Agent hours per merged PR: a field in the upkeep report from M3, read at M15 ([#1676](https://github.com/fyodoriv/agentbrew/issues/1676)). This is the unit of the agent-cost guard; money spent on models is not measured. CI minutes per merged PR is a different cost.

A gauge with no reading yet (S20, S21, S23 today) shows "not readable yet" and its story stays red; the work it gates waits for its first reading, as the pivot lines say.

## Checking results against theories

At each milestone review:

1. Run `bash revamp/metrics.sh due`. If it says `due`, run the suite and send.
2. Open the dashboard. For each story touched by the milestone, compare the gauge with its Success and Pivot.
3. If a Pivot fires, the plan changes before the next milestone. Record the decision in `decisions.tsv`.
4. Never fix a number by changing its gauge. A gauge change needs its own PR, with the reason.

The PostHog tiles are defined in [`posthog-tiles.json`](posthog-tiles.json). `bash revamp/posthog-dashboard.sh` creates or updates them. It needs the owner's personal key in the Keychain (service `agentbrew`, account `posthog_personal_key`).
Tiles show each gauge by its plain label (the `LABELS` table in `posthog-dashboard.sh`); a test fails when a gauge has none. Each repo health tile quotes its Healthy rule from the table above, so a tile never shows a target the rule does not use. `apply` deletes tiles whose name is no longer defined, and exits 3 when the API refuses a delete. `check [--run rNNN]` marks a chart with one day of data as "no trend yet", and exits 4 when a tile query fails or returns no rows; when the saved dashboard's tiles or queries differ from these definitions; or when the run (default: the last send) is missing a gauge or story, came from a dirty or unknown suite revision, has a row whose PostHog `suite_rev` differs from the sent one (dirty, missing, mixed or foreign), or holds values in PostHog that differ from `metrics.sh`'s local copy of that send (`~/.local/state/revamp/metrics-last-sent.jsonl`). A run sent before this copy existed cannot pass `check`; send again.

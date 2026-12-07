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

## What is sent

Two events, both content-free:

| Event | Properties | One per |
|---|---|---|
| `revamp.story` | `story` (S01…S23), `status` (green, red, incomplete), `green` (true/false) | story, per run |
| `revamp.gauge` | `story` (S01…S23 or `health`), `name`, `value`, `unit`, `direction` (up = higher is better), `target`, `readable` | gauge, per run |

Both carry `run_id` (one per run), `suite_rev` (the suite's commit) and agentbrew's random install id.
They never carry names, paths, titles or the reasons from `run.sh`. Every property must be a number, a boolean or a short token (`[A-Za-z0-9_.:$-]`, at most 64 characters). An event with any other value is dropped, nothing is sent and the run exits 5.
A gauge whose evidence cannot be read (GitHub down, a tool not built yet) is sent as `readable: false` with no value. It is never sent as 0. The dashboard shows it as "not readable yet".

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
| S03 | one weekly report with history makes upkeep visible | `upkeep_weeks_reported` | 12 complete weeks | report not built by M2's end: build it before any other milestone |
| S04 | most upkeep comes from our own rules, so changing the rules cuts net upkeep by 75% | `net_upkeep_pct_of_baseline` | ≤ 25 | > 60 after 4 weeks of new rules: rules are not the cause, so re-plan |
| S05 | linking each PR to a real issue and two judges stops work nobody asked for | `prs_merged_14d`, `prs_14d_closing_issue_pct`, `prs_14d_two_judges_pct` | 100% and 100% | < 50% two weeks after the rule: the rule is too costly, so simplify it |
| S06 | tasks in GitHub Issues with five fields are easier to act on and to measure | `tasks_md_files_in_tooling`, `open_task_issues`, `task_issues_missing_fields` | 0 files, 0 missing fields, open issues trend down | open issues keep rising for 4 weeks: filing outpaces doing, so add a WIP cap |
| S07 | one task store for every repo is simpler than a second lint to keep (owner answer Q3) | `apps_on_issues`, `apps_with_npm_tasks_md` | 3 apps on issues, 0 on npm, 0 tasks lost | an app loses a task in the move (`issues_made` < `tasks_before`): stop, restore its TASKS.md from git, fix the import |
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
| S20 | the owner steers by one page a day, so a missed report means a missed pivot | `daily_report_age_h` | ≤ 24 h every evening | > 36 h twice in one week: the reporter is not reliable, so make it a step of every merge instead of an evening job |
| S21 | less upkeep means less of the owner's own time (baseline 301 typed minutes a week, plan "Your time") | `owner_minutes_week_4w` | ≤ 230 | > 270 after 4 weeks of new rules: commits fall but time does not, so stop cutting tooling and ask what the time goes to |
| S22 | checking each tool in all seven agents catches "works in Claude only" before a deletion | `agent_envs_passing` | 7 of 7 within 30 days | an agent cannot run a check for 2 milestones: name it unsupported in the plan instead of counting it |
| S23 | a rehearsed restore makes the deletions in M8 safe | `restore_rehearsal_age_days` | ≤ 30 before each M8 batch | a restore is not byte-identical: no M8 deletion until it is |

## Repo health

These answer "are our repos going well?" outside any one story.

| Gauge | Theory | Healthy |
|---|---|---|
| `prs_merged_7d` | output stays steady while upkeep drops | trend: flat or up |
| `pr_lead_time_median_h` | smaller PRs merge faster | ≤ 24 h |
| `main_ci_success_pct` | the main branch stays green | ≥ 95% over the last 20 runs per repo |
| `commits_7d_human` | gross change volume falls as upkeep falls | trend: down while `prs_merged_7d` holds |
| `open_prs_older_7d` | work in progress stays small, so nothing rots (Little's law: fewer open items, shorter waits) | 0; pivot: rises 2 weeks in a row, so stop starting and finish open PRs |
| `reverted_merges_14d_pct` | judge-gated merges stay safe without owner review (DORA change failure rate) | ≤ 2%; pivot: > 5%, so add a third judge or owner review for that area |
| `ci_minutes_per_merge_7d` | the revamp does not buy speed with CI time | trend: flat or down; pivot: up 25% from the first run for 2 weeks, so find the slow job first |
| `owner_decisions_open` | execution never waits on the owner by surprise; every wait has a date (`decisions.tsv`) | 0 past its date; pivot: a milestone blocked by a pending row, so ask in that day's report |

## Checking results against theories

At each milestone review:

1. Run `bash revamp/metrics.sh due`. If it says `due`, run the suite and send.
2. Open the dashboard. For each story touched by the milestone, compare the gauge with its Success and Pivot.
3. If a Pivot fires, the plan changes before the next milestone. Record the decision in `decisions.tsv`.
4. Never fix a number by changing its gauge. A gauge change needs its own PR, with the reason.

The PostHog tiles are defined in [`posthog-tiles.json`](posthog-tiles.json). `bash revamp/posthog-dashboard.sh` creates or updates them. It needs the owner's personal key in the Keychain (service `agentbrew`, account `posthog_personal_key`).
Tiles show each gauge by its plain label (the `LABELS` table in `posthog-dashboard.sh`); a test fails when a gauge has none. `apply` deletes tiles whose name is no longer defined. `check` marks a chart with one day of data as "no trend yet".

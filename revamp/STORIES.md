# Tooling revamp: end-state stories

These stories say what the owner sees when the tooling revamp is done.
Each one has a check in [`tests/stories.bats`](tests/stories.bats) with the same id.
A check turns green only when the story is true on this Mac and in the repos.

## Run

- All stories: `bash revamp/run.sh [out.tsv]`. It writes one row per story (`story`, `status`, `reason`) and a receipt `out.tsv.receipt` with the command, suite revision, start and end time, bats exit code, TAP counts and the TSV's sha256. The plan page's start tables come from `python3 -I revamp/dashboard_prestart.py revamp/data/prestart.tsv revamp/data/streams.tsv [states.json]`. The script reads `decisions.tsv` from its own directory. It writes no `__pycache__`, so a suite run leaves the repo tree clean for a vitest run in the same worktree. The plan dashboard reads both, and refuses a TSV with no receipt, a sha256 or count that differs, or two rows for one story.
- Status is `green`, `red` (not done yet) or `incomplete` (the evidence could not be read: a tool is missing, GitHub or the network failed, a file or repo is unreadable). A skipped test is `incomplete`. Only `green` counts. A story built from several rows is `red` when any row is red (unreadable rows are listed too), and `incomplete` only when no row is red.
- `run.sh` exits non-zero and leaves the old results alone when bats is missing (2), the TAP output is truncated or empty (3), or the story ids differ from this file (4).
- Negative controls: `bats --jobs 4 --no-parallelize-across-files revamp/tests/acceptance-integrity.bats`. It runs every story check against fixtures (stub commands first on `PATH`, small git repos) and shows that broken inputs turn red or incomplete, never green. The tests run in parallel, so each one keeps its state in its own `$BATS_TEST_TMPDIR`. `--no-parallelize-across-files` keeps GNU `parallel` optional.
- The prestart bytecode check runs the renderer in a scratch directory. Keep `decisions.tsv` beside the script there because the renderer reads it relative to its own path.
- When a control forbids output, use `run grep` and require exit status 1. A match or a read error must fail the control. Bats can continue after a bare `! grep` fails.
- Metrics: `bash revamp/metrics.sh` sends each story's status and its gauges to PostHog; `bash revamp/metrics.sh due` says when they were last sent. Theories, targets and pivots per story: [`METRICS.md`](METRICS.md).
- The first run is kept as history in `baseline-2026-12-06.tsv` (0 of 19 green; S20–S23 and the new S07 were added on 2026-12-07 before execution started; S24 and S25 were added on 2026-12-09 for the career-ops move and the `/work` workers, and S20 moved from once a day to twice a day; S26, S27 and S28 were added on 2026-12-24 for the dashboards, the usage gaps and the skill score).
- The checks are read-only toward repos and this Mac. Behavior checks (our own rules and commands sync, restic round trip, chezmoi add/forget, verify and rollback) run only in scratch folders. Run `memory_maintain_survivor_ok` only at the separate retirement step. It runs the memory job and writes a backup (see [Memory maintenance survivor](#memory-maintenance-survivor)). The checks need `bats`, `jq`, `rg`, `gh` (signed in) and `npm`.

Source: the 12 research reports merged on 2026-12-06 (`SYNTHESIS.md` in the plan's scratch folder).
Main finding: no outside project replaces a whole tool. Most upkeep comes from our own rules, so most stories are about rules and measurement, not rewrites.

| Id | As the owner, I… | Green when |
|---|---|---|
| S01 | can undo the revamp in any repo with one tag | `pre-revamp-2026-12` is on origin in all four tooling repos. No bundle of the dotfiles history is needed: decision D2 (2026-12-09) is no history rewrite and no force-push, so the tag alone restores each repo |
| S02 | see a good goal end with no skill or eval edit | in the last 4 weeks, no skill gets more than one eval-only commit in a week, and the goal retro record holds at least one successful goal from those 4 weeks with `skill_edits` 0. `finished` must be a real date inside the window, both ends included. With a March 4 cutoff in 2026, February 28 counts and February 30 must be rejected |
| S03 | read one weekly upkeep report with 8 weeks of history | `upkeep-report --json` gives `first_rule_change`, equal to the date locked in `data/rollout.tsv`, and dated ISO weeks (`week`, Monday `start`, `complete: true`), with no duplicate, overlap or gap; the 8 complete weeks right before the first rule change (they end on or before it and start less than 9 weeks before it) are the baseline and the latest 4 complete weeks start on or after it and end less than 7 days ago (current); every count is a number, none negative, and self_made = gross - bot - revamp |
| S04 | see net upkeep down 75% for real | S03 holds, and over the 4 current weeks gross minus bot (revamp and adoption work count as upkeep) is at most 25% of the 8 baseline weeks per 4 weeks |
| S05 | know every merged PR has a written task, passing tests and a review | every PR merged in the last 14 days, and on or after the `judge_gate_active` UTC timestamp locked in `data/rollout.tsv` (older PRs are outside the query), passes [the review rule](#the-s05-review-rule). The first PR that breaks it is red and is named with the missing part. With no break it stays incomplete until 7 days after activation. No counted PR, no locked date or unreadable results leave the story incomplete |
| S06 | find every tooling task in GitHub Issues with its five fields filled | the four tooling repos track no `TASKS.md`, every open `tasks.md` issue has a non-blank Hypothesis, Measurement, Success, Pivot and Anchor (a full page is incomplete), and the GitHub filing path (`scripts/add-task.sh --dry-run`, plus `tasks-md check-issue` when installed) accepts a complete body and rejects each field left out or blank |
| S07 | find my app tasks in GitHub Issues too, with none lost | comic-studio, sidequest, private cashcast and public cashcast declare `task_backend: github-issues` and call no npm tasks.md package. Public cashcast may keep a `TASKS.md` pointer with zero open task lines. The other apps remove the file. The verified local record maps every open task from the first parent of the migration commit to its own issue with all five fields. Titles match unless the local record marks the public issue as neutral. (owner answer Q3, 2026-12-07) |
| S08 | install the first native tool with one brew command | `fyodoriv/tap/agentbrew-hook` is installed by Homebrew and the `agentbrew-hook` on PATH is that native executable |
| S09 | see old npm packages point to Homebrew, only after brew works | each old npm package is deprecated with a notice that names its brew formula, and that formula is installed through brew |
| S10 | get fast guard hooks from one native binary | every [eligible Claude hook command](#s10-hook-ownership), dispatcher groups included, runs `agentbrew-hook`, with a per-hook median under 10 ms on its fixtures |
| S11 | get every skill in every agent I use | every Claude skill is in `~/.agents/skills` (Kimi, Orca) and in a folder that Codex (`~/.codex/skills`, `~/.agents/skills`) and OpenCode (`~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`) read by themselves, and `~/.aider.conf.yml` lists `AGENTS.md` under `read:` |
| S12 | get my rules and commands in every agent, with no wrapper | row X07 is done: agentbrew writes rules and commands for every agent with its own code, `agentbrew sync` writes a fixture rule and command and keeps a hand edit, and the wrappers and the renderer are gone |
| S13 | let stock tools look after my Mac | rows X01, X08, X10, X13, X14, X17, X18 and X19 pass their behavior checks; X08 and X14 are [declined](#declined-upstream), so their fallbacks decide them. The personal profile checks [local-only Git maintenance](#personal-mac-schedule-policy-2026-12-20) |
| S14 | have exactly one Ollama owner | no LaunchAgent of ours for Ollama is installed or loaded, port 11434 answers as Ollama, and the Ollama app owns the listener |
| S15 | run careerbrew with no Python | careerbrew tracks no `.py` files, and row X09 passes (restic backup and restore round trip, and the careerbrew backup command itself runs `restic backup`) |
| S16 | replace job search only after a parity check | careerbrew's job-search parity record names a `candidate:` revision, has a pass row for every feature in `data/job-search-features.txt`, and no fail row |
| S17 | see upstream fixes land, not only get filed | X07 and X26 each have their own PR in the expected upstream repo that names the feature (`data/contributions.tsv`), merged with the row's behavior check passing, or closed or open for six weeks with a working fallback; one PR never counts for two rows. X08 and X14 are [declined](#declined-upstream) by their projects' rules and pass by a working fallback |
| S18 | see every core item of the replace list done | every `core` row in `replacements.tsv` passes (old path gone and check passes, or the upstream PR is closed or [declined](#declined-upstream), or open for six weeks, and the fallback passes) |
| S19 | keep plans in issues, not repo files | agentbrew and dotfiles track no files under `docs/plans/`, and each has at least one issue labelled `plan` |
| S20 | read one private progress page twice a day, pivot items first | the receipt `~/.local/state/revamp/daily-report.json` names the private report page (a claude.ai artifact link, `REVAMP_DAILY_REPORT_URL` once set), `pivots_first: true`, a `prs` list of `{repo, number}` (pivot order and PRs must match the reader), a `published` time at most 16 hours old, and a `history` of publish times with fewer than 2 missed slots in 7 days. The coordinating session publishes it at 9 am and 6 pm, also with no merge (decision R3). The night gap (6 pm to 9 am) is 15 hours, so 16 hours lets a morning report run up to 1 hour late; a missed report fails |
| S21 | spend less of my own time on tooling | `upkeep-report --json` passes the S03 week checks and the locked cutoff, its latest 8 complete weeks all start on or after the first rule change, are distinct and consecutive, and the last ended less than 7 days ago; each has `owner_minutes`, and the mean (not rounded) of each 4-week half is at most 230 minutes a week and strictly below the mean of the last four complete weeks ending by the locked change. Missing baseline minutes make S21 incomplete |
| S22 | use every tool in every agent I work with | for each of claude-code, codex, opencode, orca, kimi and openhands, the newest row in `data/agent-matrix.tsv` (latest date; on the same date the later line) is a `pass` dated within 30 days, its revision is an agentbrew commit, and its evidence file holds the line `revamp-agent-check: <agent> <revision> pass` plus a final matching `revamp-tool-check: <agent> <tool> <revision> pass` line for each tool in `data/agent-tools.txt` |
| S23 | restore all agent config from a backup rehearsed in the last 30 days | the receipt `~/.local/state/revamp/restore-rehearsal.tsv` has, as the newest row per target (latest date; on the same date the later line), `identical` = `yes` within 30 days and an archive that exists, matches the row's sha256 and holds the target, for each of `.claude`, `.claude.json`, `.codex`, `.config/opencode` and `.kiro` that exists on this Mac (a missing one, today `.kiro`, is checked on the first Mac that has it); and the last row of `~/.local/state/revamp/launchd-restore.tsv` (`date`, `snapshot_sha256`, `result`) is a `pass` within 30 days, rehearsed against the current before-M7 LaunchAgent snapshot (same sha256). The personal profile uses the new policy rehearsal receipt and checks that revoked labels are still off. Every receipt date must be a real calendar day: an impossible day such as `2026-02-30` is red ("has no valid date"), never rolled into the next month. Every M6, M7 and M8 deletion waits for it |
| S24 | start a job search from careerbrew backed by career-ops | careerbrew's `config/career-ops.yaml` on GitHub `main` (read with `gh api`) pins career-ops to a full 40-character commit SHA (`commit:`, not a tag), and GitHub's compare API says that commit is identical to or ahead of `cd3a80d7`, the US-only location fix (decisions E1, E2). A gh or network failure is incomplete |
| S25 | have one worker per host on plan tasks | careerbrew's `skills/careerbrew-work-plan/SKILL.md` on GitHub `main` names claude, codex and kimi and has a quota rule, and the receipt `~/.local/state/revamp/workers.tsv` (`date`, `host`, `task`, `state`) has, for each of claude, codex and kimi, a newest row (latest date; on the same date the later line) dated within 2 days whose state is `working` or `done` (decisions H1, H2). No receipt is red; an unreadable one, or one with another header, is incomplete |
| S26 | see the plan run on my two dashboards and the board | at least 5 lines of `revamp/metrics.sh` (comments do not count) read the agent viewer, the Mac dashboard or the board; `dotfiles-mac-dashboard check` passes; `metrics.sh due --days 8` says the last send is 7 days old or less; the daily report receipt has a `dashboards` object with a number `open_gaps` and a `read_at` time under 24 hours old; the board is on, or `decisions.tsv` holds `board-removed`. Due 22 January 2027 |
| S27 | have 0 open usage gaps | [`usage-gaps.sh`](usage-gaps.sh) reads every row of [`data/usage-gaps.tsv`](data/usage-gaps.tsv) and prints `open_gaps 0`. A row whose command fails, or whose window has too little data, is open. The limits in the table are the ones committed before the first fix, or a decision row explains each change. Due 28 February 2027 (at most 8 open on 8 February) |
| S28 | know if agentbrew makes my agents better | the newest saved skill score scores at least 3 built-in skills with and without the skill, 3 tries for each case; it shows the gain in points, a 95% interval and pass^3; the grader agrees with a person on 30 answers at 85% or more; a person wrote the labels; the record is 35 days old or less. A score with an unchecked grader is `incomplete`, never green. Due 28 February 2027. See [the score record](#the-s28-score-record) |
| S29 | spend fewer tokens per merged PR | [Weekly tokens](METRICS.md#tokens-per-merged-pull-request) must be at most 13,000,000 per merge for the week ending 8 February 2027. Missing or stale evidence is incomplete. |

S26 ends inside the plan. S27 and S28 end after the plan's end date of 8 February 2027, on 28 February 2027.

## S29 review

The story and the daily report read the [default repositories](METRICS.md#tokens-per-merged-pull-request).
Both round up to the next whole token. The baseline is about 17 million.
On 18 January 2027, if the drop is under 10%, switch to one short chat per PR.
Before accepting savings, compare first reviews requesting changes and red
gates with the baseline. Neither share may rise by more than 5 percentage points.

## The S27 gap table

Each row has an id, a comparison (`<=` or `>=`), a limit, a minimum volume, a title and one command.
The command runs from the repo root and prints `<value> <volume>`.

- A command that fails is tried once more, then the gap is open. A missing source must fail the command, so it never reads as 0.
- A window with less than the minimum volume is open. A quiet week does not close a gap.
- A stopped source does not close a gap. A row that reads the viewer database fails when its newest session is over 1 day old. G03 reads the rotated hook logs too, and fails when its oldest row is newer than the window start.
- A later change to a limit needs a row in `decisions.tsv` with the reason.
- A closed gap stays in the table. A new gap needs a number, a command and a limit in the same change.
- The viewer, the Mac dashboard and the board need localhost, so run S26 and S27 outside an agent sandbox. In hosted CI their rows are open.

## The S28 score record

The check reads the newest `*.json` by `ranAt` in `~/.cache/agentbrew/skill-eval/` (`REVAMP_SKILL_EVAL_DIR`).
It needs `summary.skills` (3 or more), `summary.repeats_per_case` (3 or more), `summary.gain_points`, `summary.interval`, `summary.pass3`,
and a `grader` object with `agreement_pct` (85 or more), `labels` (30 or more) and `labels_by: "person"`.
Today's `npm run eval:skills` record has no such fields yet (#2706, #2707), so S28 is not green.

The owner confirmed the goal lines on 26 December 2026: a gain of 10 points or more on 60 cases, stop under 5.
The stop lines in [`docs/VISION.md`](../docs/VISION.md) stay as they are.

## The S05 review rule

Owner decision, 22 December 2026: one review, two for risky changes. The owner writes nothing.

1. The PR closes an issue in its own repo or links an existing issue there with a `Part of #N` or `Refs #N` line. Open and closed issues count.
   An owner PR on a `train/` branch of the same repo can use any conventional title and needs no task. The rule checks each member PR on its own.
2. Every check passed, at least one with success.
   A successful `local-gate` on the same commit also clears earlier cancellations of other named jobs in its workflow. It never clears a failure in another job.
   For one workflow and check name, a success that started last sets the older runs aside. A newest run that is skipped or neutral sets only cancelled runs aside. Every run counts when a name or start time is missing, or two runs share the last start time.
   S05 and its gauges count a merged train's checks for a member. The owner must have opened and merged a same-repo `train/` PR whose base-to-head comparison includes the member's merged head. A claim in the PR text gives no credit.
   The train needs a successful check and no failing checks on its merged head. A cancelled member run is fine. For each workflow and check name, use the newest success across all qualifying green trains. It clears a member failure only if it started later. Missing names, missing times and ties leave the failure in place.
   Every member keeps its own passing checks, even if the train fails. A train can also be a member of a later train. It cannot pass borrowed results on to its members. A risky train still needs two reviews on its final head, even when its members have reviews.
   Each member still needs its own task. Before a merge, `ready` checks only the PR itself.
   A train may take a PR as a single commit when it cannot keep the original merge. The commit subject on the train's first-parent history must be `Take pull request #N as one commit`, optionally followed by ` into train NAME`. Count the closed, unmerged PR once if its own last head passed checks and has the required saved approvals with no outstanding changes. Risky changes require two distinct review IDs. Report other closures as “not counted”. An unmerged PR cannot borrow train checks.
   For a repair inside the train, the member must already have an approval on its head. After merging that head, a single-parent train commit must change a member file after the approval. Two distinct approvals on the green final train head must cover that repair. A scoped approval counts only if its base is the train base or an earlier commit on the train's first-parent history.
3. An agent that did not write the change saved a `PR-REVIEW v1` comment that approves the merged head. Only the owner's and the bot's comments count (`REVAMP_APP_GH_OWNER`, `REVAMP_REVIEW_BOT`).
   When the PR body has an `Author session: ID` line, an approval counts only if its `Session` is another one. An approval with no session does not count then. If the line holds anything but one ID, no approval counts. A PR without the line works as before.
   IDs use 12 lowercase hexadecimal digits. With an author line, `record` refuses an approval if the line is invalid or the reviewer has no session. `ready` ignores approvals with malformed reviewer IDs. A request for changes still counts.
   `pr-review.mjs session` prints the ID; `record` saves the reviewer's. Start the reviewer as its own agent session, such as `claude -p` or `codex exec`; that session has its own ID. A helper inside the author's chat has the author's ID. The line stops a mistake, not a forgery.
4. A PR that changes a path in [`hooks/lib/risky-paths.tsv`](../hooks/lib/risky-paths.tsv) needs two such reviews with two review ids.
   A renamed file counts under both paths. A review can record its base with `--base SHA`. The base must be an ancestor of the reviewed head and reachable from the default branch or listed on an owner PR from a same-repo `train/` branch. A train base is allowed because each train member has its own saved review. If the base cannot be verified or GitHub cuts the comparison short, the full PR file list counts. A short full list is unreadable.

Bot PRs are reported, not counted; `ready` still asks two reviews of one that changes a risky path. A `changes` verdict blocks until the same review id approves that head.
Record from a checkout of main, with the findings in a file; then check before the merge:

```sh
node revamp/pr-review.mjs record OWNER/REPO NUMBER --head SHA --verdict approve --reviewer MODEL_ID --findings FILE [--base SHA]
node revamp/pr-review.mjs ready OWNER/REPO NUMBER
```

`MODEL_ID` is the [model that reviewed](../docs/worker-models.md#review-records). For a change built on a merge train, use the commit immediately before the reviewed change as its base.

S05 starts at the later of the locked activation time and midnight UTC on the day 14 days before the story date. It includes a PR merged exactly at that start time. No search runs before activation. Each run fixes its end at the current UTC second. Search reads up to 100 metadata rows per request. If the total reaches GitHub's 1,000-result cap, S05 divides the range into disjoint UTC seconds and checks that the results reconcile. Missing rows, repeated cursors, partial errors, or a cap within one second make the evidence unreadable. Each repo has a limit of 256 search requests and 5,000 merged PRs. Only after a complete search does S05 check the eligible PRs, with up to six PR reads at a time. The cache at `~/.cache/agentbrew/s05-review/` holds only the full file list for a merged head, keyed by repository, PR number, head, and rule hash. It reads reviews, comments, checks, task references, and authors fresh each run.

`ready` prints the SHA for `gh pr merge --match-head-commit`, or the missing part.
The opt-in [`pr-merge-review-record` hook](../docs/hook-protocol.md#review-record-merge-guard) runs `ready` before an agent merges.

### Agent labels for current work (#1633)

The owner decided on 1 January 2027 that agents apply the labels. After the
one-time setup, the owner has no label maintenance. This workflow covers
`fyodoriv/agentbrew`, `fyodoriv/dotfiles`, `fyodoriv/careerbrew` and `tasksmd/tasks.md`.
Use it for work in progress. Leave historical work alone.

- **Linked issue.** Read the issue first. Check that it describes the work in
  the PR and that the outcome and acceptance check are clear. If that check
  passes, add `triaged` to the issue. A link alone gives no triage credit.
- **Explicit request.** Add `owner-ask` to the PR only when the owner explicitly
  requested the work itself in this session. Self-found fixes have no
  `owner-ask`. A shared token, assignee, author, broad goal, or `triaged` label
  gives no evidence of such a request.

Run the command from an AgentBrew checkout. Supply the current published PR head
SHA. Each command previews the edit. Add `--apply` after checking the target and
confirming that the session has permission to write the label.

```sh
node revamp/task-labels.mjs triaged OWNER/REPO PR --head SHA --checked-issue ISSUE
node revamp/task-labels.mjs owner-ask OWNER/REPO PR --head SHA --explicit-session-request
```

The command checks the open PR and, for triage, checks the same-repo link and
the open issue. Use a GitHub closing link when the description uses complex
Markdown before the task link. For the text fallback, put `Part of #N` or
`Refs #N` on a standalone line with blank lines around it, before any quotes,
HTML, or code blocks. Plain text, headings, dash bullets, and simple inline
code can precede it. The options record what the agent checked.
GitHub cannot verify the request or the issue review from those options or
from a label applied with a shared token.

S05 still uses its written task, checks and reviews. D11, its activation date
and trusted trains follow [the S05 review rule](#the-s05-review-rule). The old
owner-only label hook stays off. A label-based merge block, label-only filtering
in `watch-issues` and `grind`, and owner-job counting remain unshipped. Each
would need evidence that distinguishes a checked issue or an explicit request
from an unverified label.

## S10 hook ownership

Count the commands that sync can route through the [native entry point](../docs/hook-protocol.md#native-entry-point).
Other tools such as Orca install their own commands in the same settings file.
They control those commands and can restore them on restart. S10 fails when it
finds no eligible commands, even if other tools have installed hooks.

Count each registration, including repeated matchers. Both S10 gauges use
the same commands as the story check.

| Script folder | Native command |
|---|---|
| `~/.claude/codeassist/hooks-scripts/` | `agentbrew-hook run <id>` |
| `~/.config/dotfiles/hooks/` | `agentbrew-hook run-dotfiles <id>` |
| a [dispatcher group](../docs/hook-protocol.md#hook-dispatcher) | `agentbrew-hook run-group <id>...` |

A direct script or shell fallback in either folder counts against native
coverage. The dotfiles runner executes the original file so its shebang
selects the interpreter and it can find its helpers. A deployed hook with
the same ID stays separate.

A group that sync writes as `bash .../dispatch.sh` counts against native
coverage, and S10 reports how many there are. A `run-group` command counts as
native. It still starts `bash` for a check with no native answer. S10 is red
when such a command is registered and the binary on `PATH` does not list
`run-group`. The 10 ms
median is per hook: it does not gate the time of a group. The
[bench](../docs/hook-protocol.md#benchmark) reports each group.

A red S10 counts the direct scripts by folder and names the cause: no
`agentbrew-hook` on `PATH`, a binary from before `run-dotfiles` (upgrade it,
then sync), or a sync that has not run since the binary changed.
`src/revamp/s10-native-routing.test.ts` runs this check on what sync writes
for every manifest hook, so a hook that sync cannot route fails the PR gate.

## Replace list

`replacements.tsv` has one row per replace-list item and 8 columns:

- `id`, `verdict`, `repo` (under `~/apps`), `path` that must be untracked when done.
- `check`: a read-only command that exercises the replacement, usually a `check_*` function in `tests/helpers.bash`.
- `upstream_pr`: `-` (no upstream change needed), `pending` (needed, not filed yet), `declined` ([the project's rules refuse it](#declined-upstream)) or the PR link.
- `kind`: `core` rows count toward S18; `bet` rows are trials that may be dropped; `done-already` rows need no work.
- `fallback`: for a row that needs an upstream change, the command that must pass when the PR is closed without merging or the row is declined (we keep our own path and it still works).

The `path` and `check` columns read the local checkout under `~/apps`, never the remote. When the last fetched upstream branch no longer has the path and the checkout is behind it, the reason says to pull the checkout.

A row with an upstream PR is done only when the PR is merged and its check passes, or the PR is closed and its fallback passes. A pending PR is red. An open PR is red until its fallback deadline: six weeks after GitHub's `createdAt` for the PR (milestone M12, #1683). From the deadline on, the row's fallback decides it, as for a closed PR: a working fallback passes, a broken one stays red. An open PR with no readable `createdAt` is incomplete. The PR must be in the upstream repo `data/contributions.tsv` names for that row, mention the row's feature and change a file under the row's path regex (a docs-only PR implements nothing); a PR used by two rows is red. A row done by its fallback is reported apart ("kept our own path because upstream declined or missed the six-week deadline"; S17 lists rows past the deadline on their own), not as a finished migration.

### Declined upstream

Some projects cannot take our change. A `declined` row is decided by its `fallback` at once, as for a closed PR: a working fallback passes, a broken one stays red. It needs proof, or it is red:

- the row is X08 (`jdx/mise` takes no outside pull requests) or X14 (`topgrade` bars whole AI-written pull requests and descriptions, though it allows small AI-written snippets);
- `declined_rule` in `data/contributions.tsv` links the upstream repo's rule at a full commit SHA;
- `declined_decision` names an owner row in `decisions.tsv` whose answer starts with `declined` and names the row (D12).

### Mac fixture checks (#2373)

X01 must reach the scheduled Git command even when a commit message hook
requires conventional subjects. X10 must add and forget a regular copy even
when the shell starts with umask 077. Run both checks with
`bats -f 'Mac Git scheduler|S13 enrollment choice' revamp/tests/acceptance-integrity.bats`.

## Pilot exits

Two `bet` rows are pilots that end in a dated keep or drop: X25 (M10 workflow pilot, decision D7) and X23 (M13 Agent Plugins trial, decision D8, #1649). `data/pilots.tsv` names each pilot's milestone, its decision, the old tool's paths and the outcomes the pilot must report. `data/pilot-results.tsv` gets one row per outcome run.

- Release: the row's check, `check_pilot_release <row>`, passes only on an owner `keep` (`answer` starts with `keep`, `source` is `owner YYYY-MM-DD`) dated on or after the newest result, when every expected outcome's newest result is `pass` with evidence (an `https://` link, or a non-empty file under `/` or `~/`). Missing evidence, a placeholder, a `fail`, a pending decision or a keep dated before the evidence is red.
- Exit: `bash revamp/pilots.sh` prints one line per pilot: closed, or why it is open (exit 0 all closed, 1 one open, 2 unreadable). A keep closes the pilot when its row is done (released, its replace-list path gone) and every old path in `data/pilots.tsv` is untracked. An owner `drop` needs a result for every expected outcome. Every drop keeps each old path tracked.
- Expiry: when a pending pilot decision passes its due day, the pilot stays open until `bash revamp/pilots.sh expire` records the drop: `answer` `drop (no owner answer by DUE)`, `source` `expired DUE`. The old tool stays. The coordinating session runs it with the daily report.

## Owner decisions

`decisions.tsv` records each owner answer and each wait (columns `id`, `answer`, `source`, `due`, `trigger`). A row whose source starts with `pending` waits on the owner and has a due date; a row marked `on trigger` becomes pending, with a due date, when its trigger happens. The gauges `owner_decisions_open` and `owner_decisions_overdue` read it. A pending row whose due date is not a real calendar day (such as `2026-02-30`) makes `owner_decisions_overdue` unreadable, never 0.

- Q2 (a), copies: X10 needs `bin/dotfiles-add` and `bin/dotfiles-unmanage` untracked and a chezmoi `add`/`forget` round trip that leaves a copy, not a link.
- Q2 (b), links: X10 needs both scripts kept, executable and parsing.

## LaunchAgent snapshot

X08 and the rollback check read a snapshot of LaunchAgent state taken **before M7** (the first launcher removal) at `~/.local/state/revamp/launchd-before-M7.tsv`. Take it with `launchd_state <labels> > <file>` from `tests/helpers.bash`. Each row has 6 columns: label, plist present or absent, loaded or unloaded, disabled state, the plist's arguments and the arguments launchd really runs. Both argument columns are JSON arrays, so one argument `two words` differs from the two arguments `two`, `words`. Rollback and rehearsal require at least one complete six-column row, valid states and unique labels. An empty snapshot makes rollback and rehearsal red. The X08 forward check reports incomplete when the snapshot is missing or empty. A retired job loaded on purpose after a restore makes `launchd_rollback_ok` red.

At the same time, record which process serves Ollama's port: `ollama_owner_record > ~/.local/state/revamp/ollama-owner-before-M7.tsv`. Each line holds a listener's command and its parent's command (`lsof -nP -a -iTCP:11434 -sTCP:LISTEN`, then `ps`). The Ollama undo check `ollama_rollback_ok <snapshot> <owner record>` passes only when the LaunchAgent state equals the snapshot, the API answers, and the serving process matches the record. An HTTP answer alone passes whichever process serves, so the record decides.

## Personal Mac schedule policy (2026-12-20)

The owner revoked independent Git maintenance timers and retired eight scheduled jobs. The owner kept the repository registrations, the power-settings watcher, the shared memory service, its daily backup job, and telemetry with its recorded consent. See [#2387](https://github.com/fyodoriv/agentbrew/issues/2387).

- Set `REVAMP_MAC_PROFILE=personal` in `~/.config/revamp/settings.env` on the Mac covered by this decision. The other profiles still use the hourly scheduler check.
- Before a restore, record the eight labels from the owner's decision in a new local file, `~/.local/state/revamp/launchd-policy-2026-12-20.tsv`. The header is `date<TAB>label`. Use `2026-12-20` for each row. Keep the before-M7 snapshot and its original receipt as historical evidence. An absent or invalid personal policy blocks the LaunchAgent restore plan.
- Turn off Git scheduler creation in the dotfiles settings on this Mac. Keep all four repo registrations. X01 checks that Git's hourly, daily and weekly LaunchAgents and the old dotfiles Git maintenance job are absent and unloaded.
- Run `bash revamp/git-maintenance.sh` as a manual maintenance step. It writes a local receipt only after every registered tooling repo in X01 completes the commit-graph and pack-refs tasks. These tasks use no fetch or prefetch. The story runner only reads that receipt. It requires a pass in each of the last two seven-day windows that fall within the policy period. During the first two weeks it checks the most recent available window, including a partial first week. An empty receipt is red.
- Use `bash revamp/restore-rehearsal.sh launchd-plan` before any LaunchAgent restore. Use only its allowed rows for installation or loading. Rows marked `revoked` must stay absent and unloaded, including concrete replacement labels. A `pending` mapping keeps the old power watcher in service. Check this plan before bulk repairs or applying tagged dotfiles so file copies or bootstrap steps cannot re-create revoked jobs.
- A job that a person or a merged change retired or edited after the snapshot no longer matches the plan. Declare it in `~/.local/state/revamp/launchd-changes-since-M7.tsv` (setting `REVAMP_LAUNCHD_CHANGES`). The header is `date<TAB>label<TAB>state<TAB>source`. `state` is `removed`, `edited` or `added`, and `source` is an issue or PR such as `dotfiles#1437`. A job that was not in the snapshot and has a `com.dotfiles.` or `com.agentbrew.` label must be declared `added`. A `removed` job that exists again fails, and so does an `edited` job that is missing. The content of an edited or added job is not compared: the output lists each accepted label with the first 12 characters of the SHA-256 of its plist. A declared label with no difference prints a note and does not fail. The receipt records how many declared changes it accepted, and S23 prints that number; an older row without it counts as 0. `bash revamp/restore-rehearsal.sh launchd` then passes only when every kept job has an undo source, all revoked jobs are off, the original receipt has a `pass` for the same snapshot, and each label that differs has a row. An undeclared difference fails and names the label. A revoked label cannot be declared. A malformed file, a duplicate label or a date before the snapshot file's date is incomplete. The receipt's policy checksum covers the file, so an edit asks for a new rehearsal. A real rollback (`launchd_rollback_ok`) still has to match the plan exactly.
- Keep the [memory maintenance survivor gate](#memory-maintenance-survivor) before retiring the duplicate maintenance job. Run it only at that separate step. Keep the daily backup, shared memory service, and telemetry consent in place during the restore.

## Restore rehearsal

`bash revamp/restore-rehearsal.sh config` writes the S23 receipt `~/.local/state/revamp/restore-rehearsal.tsv`. For each agent-config target on this Mac, it:

1. clones the target (APFS clone), so the copy is frozen at one moment;
2. archives the clone to `~/.local/state/revamp/backups/agent-config-<date>/`;
3. restores the archive into a scratch home;
4. compares the restore with the clone: the same paths, types, modes, link targets and file contents (sha256).

The clone step logs all copy errors. It tolerates skipped sockets and files that vanished during the copy. Any other error in the same log stops the rehearsal before it archives that target.

The first backup of each target on a UTC day uses `<name>.tar.gz`. Later backups use `<name>_000001.tar.gz`, `<name>_000002.tar.gz` and so on. Existing archives stay intact.

It appends one row per target: `target`, `identical`, `date`, `archive`, `sha256`. A live config is never written. Sockets cannot be archived, so it leaves them out.

The archives hold login tokens. They stay on this Mac, in a folder only the owner can read. Never copy one into a commit, PR or issue.

Run `bash revamp/restore-rehearsal.sh config --prune` to reclaim space after a successful restore. Allow space for the new set first. Plain `config` keeps all sets. If any target fails, no pruning runs.

Pruning keeps the entire dated folder used by each target’s newest receipt row, even for a target absent today. The latest date wins. On the same date, the later line wins. In superseded folders, only original and numbered archives named in the receipt qualify for removal. Pruning leaves the receipt history and unrelated files in place.

`bash revamp/restore-rehearsal.sh launchd` writes `~/.local/state/revamp/launchd-restore.tsv`. If no before-M7 snapshot exists yet, it takes one first: every `com.dotfiles.` and `com.agentbrew.` plist and loaded job. It then rehearses the restore without loading or unloading a job:

- the dotfiles undo bundle (`dotfiles-bundle.tsv`) matches its checksum;
- the bundle clones into a scratch folder that holds a plist source for each `com.dotfiles.` job in the snapshot;
- `launchd_rollback_ok` passes against the snapshot and the applicable policy.

For the personal profile, supply the original snapshot before running `launchd`. The rehearsal checks the allowed plist sources and current launchd state against the policy-adjusted plan. It appends to `~/.local/state/revamp/launchd-restore-policy.tsv` and keeps the original files. S23 requires the same snapshot and policy fingerprints and checks that the revoked jobs are still off.

Rerun both modes before each M6, M7 and M8 deletion batch, because S23 allows at most 30 days.

## Required agents

`bash revamp/agent-check.sh` checks claude-code, codex, opencode, orca, kimi and openhands by default. S22 and X02 to X04 require evidence from each of them.

The owner has never used aider and made it optional on 2026-12-20 ([D10](decisions.tsv)). Run `bash revamp/agent-check.sh aider` to check it separately. Its result does not affect S22 or X02 to X04. S11 still checks that aider reads `AGENTS.md`.

The script appends one row per agent to `data/agent-matrix.tsv`, and writes the evidence file `~/.local/state/revamp/agent-matrix/<agent>-<date>.txt`. For a second run on the same day, set `REVAMP_AGENT_EVIDENCE` to a new directory under `~/.local/state/revamp/agent-matrix/` so earlier rows keep their evidence. A working `--version` only clears the startup check. Each tool in `data/agent-tools.txt` is checked where the agent itself reads it:

| Tool | Check |
|---|---|
| `skills` | the skills folder that the agent reads holds valid skills. Codex reads both `~/.codex/skills` and `~/.agents/skills` (S11); its own `codex debug prompt-input` lists both as skill roots. OpenHands must discover a named, described `SKILL.md` in `~/.agents/skills` or `~/.openhands/skills` through the SDK used by its launcher. If the probe cannot use that loader, the skills row fails with the reason. Orca lists them with `orca skills installed`. aider needs `~/.aider.conf.yml` to read `AGENTS.md`. |
| `handoff`, `analyze` | that skill is in the agent's skills. OpenHands must discover `handoff/SKILL.md` under `~/.agents/skills` or `~/.openhands/skills` through the SDK used by its launcher. The probe uses LiteLLM's local cost map and disables SDK file logging. A standalone launcher without a Python entry point, an unavailable SDK, or a loader that omits handoff produces a fail row with the reason. For `analyze`, the file must pass the strict AgentSkills front matter checks: parseable YAML front matter, a `name` of 1–64 lowercase letters, digits and single hyphens matching the folder, a non-empty string `description` (inline, quoted or a `>`/`|` block), and a list `triggers` when inline. A skill OpenHands would skip fails with the reason. aider has no skill loader: it passes when its own `aider --show-prompts` holds every line of `~/.agents/skills/<skill>/SKILL.md`, so name the skill in the Agentfile's `aiderReadSkills:` list and `agentbrew sync` lists that file under `read:` in `~/.aider.conf.yml`. |
| `mcp` | Kimi Code must report an enabled global `memory` entry through its local API (`kimi web --json --port 0`). A missing API fails the check. Other clients use `mcp list` to show the memory server enabled or connected. A fail names one of four reasons: the command failed (with its exit code), timed out, lists no `memory` row, or shows the row not connected or enabled. A `disconnected` or `not connected` row stays red. The reason never quotes the output, so server endpoints stay out of the evidence. A missing `memory` row adds the output's shape from counts only: non-blank lines, `No MCP servers configured` notices, status rows (a line with a whole status word such as `connected` or `failed`) and other lines. It names the shape `empty output`, `empty list`, `other servers only` or `unknown row shape`, so an empty list reads apart from a changed row format (agentbrew#2311). OpenCode 2.x asks its running server for the list and prints the notice with exit 0 when that server reports no servers. OpenHands must mark the exact `memory` server enabled. Orca runs Claude Code and Codex, so it needs both. aider 0.86 has no MCP client, so its `mcp` row fails with the reason (agentbrew#2155); the reason changes when `aider --help` lists an MCP option. |
| `guard-hooks` | `scripts/agent-guard-check.sh` passes for the agent |

An agent that is not installed, needs a login or lacks a feature gets a `fail` row. The evidence file names the reason on a `why:` line. Such an agent is never skipped. For example, an OpenHands build that starts but rejects `mcp list` gets an MCP `fail` row with the command's exit code. The check reads the tool list once, so a streamed list works; an empty list gives every agent a `fail` row with a `why: tool-list` line. Commit the matrix rows. The evidence files stay on this Mac.

The same run also writes the task skills line that replace-list rows X02 to X04 read: `revamp-tool-check: <agent> tasks <revision> pass`.

- The `tasks` check looks for every skill folder of the tasks.md checkout (`skills/*/SKILL.md`) in the agent's skills. It reads them as it does for `handoff` and `analyze`. It asks Orca for its list once and aider for its prompt once.
- An agent that lacks a skill gets a `fail` line and a `why: tasks` line. That line names each missing skill and the reason for the first one.
- A checkout with no skill folder fails. An agent that is not installed fails with that reason.
- The `tasks` line does not change the agent's S22 row or the exit status, because `data/agent-tools.txt` does not list it. The summary line of the run ends with `task skills pass` or `task skills fail`.
- X02 to X04 also need the agent's newest row to pass. So fix a red S22 tool first, then install the missing task skills and run the check again.

## Dotfiles rollback without scripts

The Mac rollback re-applies the tagged dotfiles with `chezmoi apply --exclude=scripts`. A plain `chezmoi apply` also runs the `run_onchange` scripts, so it would install or change things before the package check. `check_chezmoi_rollback_no_scripts` proves the flag in a scratch tree: the drifted managed file comes back and the sentinel script does not run. Its control, the same tree applied without the flag, must run the script; if it does not, the check is incomplete. The arguments come from `REVAMP_CHEZMOI_ROLLBACK_ARGS`; set it empty and the check is red.

## Memory maintenance survivor

Delete the dotfiles copy of the memory maintenance LaunchAgent (`com.dotfiles.mcp-memory-maintain`) only after `memory_maintain_survivor_ok` passes on this Mac. Doctor and recall checks are not enough: they pass while no maintenance job runs. The gate checks the surviving job `com.agentbrew.mcp-memory-maintain`:

1. `launchctl print` shows it loaded, with a calendar or interval trigger.
2. `launchctl kickstart` exits 0, and the run it starts finishes with `last exit code = 0` (it waits up to `REVAMP_MAINTAIN_WAIT` seconds, 900 by default).
3. `agentbrew memory verify-backup --json` names a backup newer than the one before the run, and it passes.

The gate writes one backup, so run it only at the deletion step. If `launchctl kickstart` cannot run in the session (no GUI session, for example), keep both maintenance plists and drop the deletion.

## gitleaks test

`bash revamp/gitleaks-repro.sh` repeats the plan's gitleaks test (row X16). It runs a made-up private-name rule alone and then with `[extend] useDefault = true`, over clean text, the made-up name and a synthetic GitHub token. On gitleaks 8.30.1 it prints `0/42/0` and `0/42/42` and exits 0. The token is the same on every machine (`bash revamp/gitleaks-repro.sh token`) and is built at run time.

## Agent Plugins bundle trial

`bash revamp/plugin-bundle-trial.sh` repeats the N7 trial (#1649) that feeds decision D8. It writes one synthetic [Agent Plugins 1.0](https://agent-plugins.org/specification) bundle: `plugin.json`, one skill under `skills/`, and one stdio MCP server in `mcp.json`. Codex and Claude Code each install it from a local marketplace into their own scratch HOME, then update it to 1.1.0 and remove it. agentbrew never runs, so its MCP writer plays no part. The script prints one row per agent and step, then a verdict. It exits 0 on success, 1 on pivot and 2 when `node`, `jq`, `codex` or `claude` is missing, or when an agent's `plugin marketplace add` fails. That last case prints the failed command and its output, so a broken CLI never reads as a pivot. `bash revamp/plugin-bundle-trial.sh bundle DIR` writes the bundle only.

The first trial on 2026-12-12 (codex-cli 0.174.0, Claude Code 2.1.336) returned **pivot**. See [the original trial report](https://github.com/fyodoriv/agentbrew/pull/1813).

| Agent | Install | Update | Remove |
|---|---|---|---|
| Codex | pass: lists the skill and starts the server | pass: only 1.1.0 is cached | pass: no file names the bundle |
| Claude Code | fail: loads the skill, ignores `mcp.json` | fail: records version `unknown`, keeps the 1.0.0 copy | fail: 11 files stay, both cached copies marked `.orphaned_at` |

A hand check: with a Claude-format `.mcp.json` added next to `mcp.json` (server path from `${CLAUDE_PLUGIN_ROOT}`), Claude Code starts the server. That is a per-agent translation, which is the job the MCP writer already does.

### January 2027 X23 trial evidence

The repeat trial ran on 1 January 2027 in Toronto (2 January UTC) at
[`218d3651b`](https://github.com/fyodoriv/agentbrew/commit/218d3651ba04ce1290fa939c4dc19ce719006d66).
`bash revamp/plugin-bundle-trial.sh` exited 1 and printed:

```text
codex codex-cli 0.180.0, claude 2.1.358 (Claude Code)
codex   install  pass  skill=1 mcp_tool=1
codex   update   pass  cached=[1.1.0]
codex   remove   pass  files_left=0
claude  install  fail  skill=1 mcp_connected=0
claude  update   fail  version=unknown cached=[1.0.0 unknown]
claude  remove   fail  files_left=11
verdict pivot: keep the MCP writer and port it as M13 planned
```

The newer clients gave the same six results as the first trial. The
[pilot ledger](data/pilot-results.tsv) records this run using its UTC date.
The script's pivot is a trial result. D8 is the separate owner decision.

To check the X23 evidence while D8 is open, pass the outcome list from
`pilot_meta X23` to `pilot_evidence` in `tests/helpers.bash`. A summary that
starts with `fail` and exits 0 means the evidence is complete and at least
one operation failed. Missing evidence exits 1 and names the missing outcomes.

## Upkeep report

`revamp/bin/upkeep-report` is the weekly upkeep table that S03, S04 and S21 read (#1627). `run.sh` and `metrics.sh` add `revamp/bin` to the end of `PATH`, so an `upkeep-report` earlier on `PATH` still wins.

- `upkeep-report` prints a table. `--json` prints the report the checks read. `--weeks N` sets how many recent complete weeks to show (default 12). The report always reaches back to the 8 baseline weeks before the `first_rule_change` locked in `data/rollout.tsv`.
- Week starts and `REVAMP_TODAY` must be real calendar dates in `YYYY-MM-DD` format. The story checks reject impossible week starts. An invalid `REVAMP_TODAY` makes `upkeep-report` exit 64 before it calculates the reporting window. Without `REVAMP_TODAY`, the report and the story checks use the current UTC day, not the local day.
- Each row is one complete ISO week (Monday to Sunday, UTC), for all four repos together and for each repo under `repos`.
- `gross` counts upkeep commits on each repo's default branch (`origin/HEAD`). An upkeep commit has a conventional `fix` or `chore` subject.
- `bot` is the part of `gross` that a `[bot]` author made. `revamp` is the part scoped `(revamp)`. `self_made` is `gross - bot - revamp`.
- `agent_hours` is main-thread tool time from the agent perf log, excluding calls of 30 min or more. A week that starts before the log is `null`, not 0.
- `merged_prs` counts PRs by GitHub merge date in UTC. `agent_hours_per_merge` divides tool hours by merged PRs before rounding. Both fields appear for all repos together and for each repo. Missing GitHub counts are `null` and listed under `gaps`. A week with no eligible tool-time rows or zero merges also leaves the ratio `null`. The text report shows `not measured`.
- `.baseline.agent_hours_per_merge` divides total tool hours by total merges across the 8 baseline weeks when those weeks have the required evidence.
- `--ci` adds `ci_wall_minutes`: the wall minutes of completed workflow runs, queue time included. This is the formula of `ci_minutes_per_merge_7d`, not billed runner minutes. It reads every run from GitHub, so it is slow (about a minute a week for agentbrew).
- `baseline` sums the 8 weeks before the locked cutoff and gives `self_made_per_4w` and `net_per_4w` (net is `gross - bot`, the S04 number). `last_4w` sums the latest 4 complete weeks. `baseline` is `null` until the cutoff is locked.
- `gaps` names each column that has no data source yet: owner minutes, owner-requested jobs, and billed runner minutes. The report never shows these as 0.
- `owner_jobs` stays a gap until there is verified evidence of explicit owner requests (#1633). Agents share the owner's GitHub token, so author, label events and issue text alone cannot verify the request. In the 12 weeks to 2026-12-16, more than 100 agent-filed issues had no agent footer (#2060).
- `ci_runner_minutes` stays a gap. All four repos are public, so standard GitHub-hosted runners bill nothing. The billing usage API also needs the `user` token scope. `ci_wall_minutes` is the cost proxy.
- `sync_engine` (#1631) answers one question: does keeping and shrinking the sync engine cost the owner less time than adopting apm? Each week has `upkeep_commits` (non-bot `fix` or `chore` commits on agentbrew that touch `src/sync`; change the paths with `REVAMP_SYNC_ENGINE_PATHS`), `owner_minutes` and `apm_watch_minutes`. The top level has a summary over the latest 8 weeks: `owner_minutes_mean`, `apm_watch_minutes_mean` and a `verdict`. `success` is a mean under 15 minutes a week. `pivot` is a mean over 45: re-run the apm adapter count and reconsider adoption. Between them is `hold`. The verdict is `incomplete` until all 8 weeks start on or after the first rule change and have owner minutes.
- The minutes come from one receipt, `~/.local/state/revamp/sync-engine-time.tsv` (`REVAMP_SYNC_ENGINE_TIME`), tab-separated with the header `date`, `kind`, `minutes`. `kind` is `sync_engine` (owner time on sync-engine files only; #2059 fills it once it can split transcript time by file) or `apm_watch` (time spent reading apm releases). A tool writes the receipt; nobody types it. No tool measures these minutes yet, so the values stay empty and the verdict stays `incomplete` until one does. Each row is a real date and a number. A bad row fails the report (exit 2). No receipt means `null` and a `sync_engine_owner_minutes` gap, never 0. A week with no row of a kind is `null`, and the verdict `reason` names it. A real zero needs a row with 0 minutes.
- A repo that was re-rooted for its public release has no git history before its root commit. The report starts at the first week that every repo fully covers, and names the short repo under `gaps`. To back-fill, list the old history in `~/.local/state/revamp/upkeep-history.tsv` (`REVAMP_UPKEEP_HISTORY`). The columns are `repo`, `git_dir` and `ref`, tab-separated, with a header. Commits there count only before the repo's own root commit, so no commit counts twice. A listed repo counts as complete back to its first commit. The file holds private paths, so keep it out of the repo.
- For the 2026-12-13 change, only careerbrew (re-rooted on 2026-11-12) is short. List the bare mirror saved at its public cutover with ref `main`; the other three repos start early enough. With it, the baseline has 8 weeks (2026-10-12 to 2026-12-06). When the baseline is short, S03 and S04 name the report's `weeks` gap.
- S03 and S04 also need the latest 4 complete weeks to start on or after the change, and S21 needs 8. Until then each red reason names the first day it can be measured: the first Monday on or after the change, plus 4 or 8 weeks. For 2026-12-13 that is 2027-01-11 (S03, S04) and 2027-02-08 (S21). Waiting is the only fix; the checks stay as strict.
- S21 needs `owner_minutes` for the 4 weeks before the change (2026-11-09 to 2026-12-06) and the 8 weeks after (2026-12-14 to 2027-02-07). Its red reason names the `owner_minutes` gap until #2059 reads them from the owner's session transcripts. The transcripts are the weekly record, so nothing needs typing each week, but they must be kept until #2059 lands (#2089).

## Data the checks read

Small checked-in files in `data/`. A check that needs an empty file reports incomplete, never green.

| File | What it holds | Who fills it, and when |
|---|---|---|
| `data/pilots.tsv` | `row`, `milestone`, `decision`, `old` (the old tool's paths, kept on a drop), `outcomes` (the outcome ids the pilot must report): one row per pilot (X25, X23) | the coordinating session, when a pilot is added or its outcomes change |
| `data/pilot-results.tsv` | `row`, `outcome`, `result` (`pass` or `fail`), `date`, `evidence` (an `https://` link or a file under `/` or `~/`): one row per outcome run, appended in order | the agent who runs the pilot, before the owner answers D7 or D8 |
| `data/contributions.tsv` | per M14 row: the upstream repo the PR must be in, a feature regex its title or body must match, a path regex one changed file must match, and for a declined row the rule link and decision id (`-` otherwise) | the M14 filer, when a PR is filed (the repo and feature are already set); the coordinating session, on an owner decision to decline |
| `data/launchd-label-map.tsv` | old LaunchAgent label → new mise label, watched paths, program arguments (split on spaces; write a JSON array when an argument holds a space). A job that was disabled before M7 still needs its new plist with these paths and arguments; it is not started | the M7/M8 implementer, when mise renders the jobs (use `pending` until a replacement exists) |
| `data/gh-pin.txt` | the lowest `gh` version (x.y.z) the task skills were checked on; X04 is incomplete while it is empty | the M9 implementer, when the task skills are adopted |
| `data/brew-profiles.tsv` | required packages for `core` and `full`, including shared packages in both sets. Exclude optional and enterprise additions | maintain with the dotfiles profile Brewfiles |
| `data/job-search-features.txt` | every job-search feature the replacement must match | the M11 owner, before each parity run. Compare `careerbrew jobs --help` and `careerbrew ops --help` with the list. Keep the search workflows in E2 and update the S16 target and pivot with the inventory. |
| `~/.local/state/agentbrew/goal-retros.jsonl` | one line per finished goal: `finished`, `outcome`, `skill_edits` | the run-goal retro: `skill-plugins/workflow/run-goal/scripts/record-goal.py` (issue #2131) |
| `data/task-migration.tsv` | `app`, `count`, `sha256` only. Keep titles and issue numbers on the owner’s machine. | M9 migration (#1674) |
| `data/agent-matrix.tsv` | `env`, `result`, `date`, `revision`, `evidence`: one row per check, appended in order | the agent who runs the S22 check (`bash revamp/agent-check.sh`), before each M8 batch (#1673) |
| `data/agent-tools.txt` | the tools every agent must run for S22, one per line | the agent who runs the S22 check, when a tool is adopted or dropped (#1680). `bash scripts/agent-guard-check.sh` prints the `guard-hooks` lines (#1702) |
| `../hooks/lib/risky-paths.tsv` | `repo` (`*` for every repo), `path_regex` (a JavaScript regular expression on a changed path), `why`: the paths that need two S05 reviews | the agent who adds such code, in the same PR |
| `data/rollout.tsv` | `change`, `date`: the locked `first_rule_change` and `judge_gate_active` dates (`-` until set) | the owner, in its own PR: `first_rule_change` before the first M3 rule PR (S03, S04 and S21 stay red while it is `-`, is not a real calendar day such as `2026-02-30`, or differs from the report, #1684); `judge_gate_active` records when the S05 review rule turned on, in YYYY-MM-DDTHH:MM:SSZ format (S05 is incomplete until 7 days after it) |
| `data/prestart.tsv` | `id`, `kind` (submission, task, decision, gate, rule, question), `what`, `owner`, `task`, `status`, `blocks` (milestones), `day1`: every pre-start blocker, rule that starts now, and question not checked yet. Submission rows hold upstream submission while other work can start. Each milestone displays its own waits and exit criteria. M2 closes on research review. M10 and M13 close on the D7 and D8 pilot outcomes. R1 gates stream 0 (prep, M1); R4 gates each implementation stream, re-judged when its entry tasks close | the coordinating session, when a blocker, rule or question is added or closed (#1681, #1715) |
| `~/.local/state/revamp/workers.tsv` | `date`, `host`, `task`, `state` (`working`, `done`, `blocked`, `stopped`): one row per worker event, appended in order (S25) | the coordinating session, each time `/work plan` starts, checks or stops a worker |
| `data/streams.tsv` | `stream`, `name`, `milestones`, `entry` (prestart ids), `stories` | the coordinating session; `dashboard_prestart.py` refuses a repeated `data/prestart.tsv` id, a blocker missing from its stream, an entry that blocks none of the stream's milestones, any row without owner, task, status or day-1 effect, an unset rollout date missing from either the start or decision register, a missing upstream report question, a METRICS.md "Not measured yet" issue with no row, and a story in 0 or 2 streams. A closed task id closes the rule or question that points at it (#1681, #1715) |

## Entry points the checks call

Each is built by its milestone; until then the row is red.

- X07: agentbrew writes rules and commands itself ([D14](decisions.tsv)). `check_own_writer` passes when the renderer and the commands wrapper are untracked, and `agentbrew sync --only rules,commands` (`REVAMP_OWN_SYNC`) writes a fixture rule and command in a scratch `HOME` and keeps a hand edit. It is also the fallback.
- X13: `dotfiles/bin/dotfiles-defaults-reapply` applies the managed defaults again only after a macOS major upgrade (`REVAMP_DEFAULTS_REAPPLY`). That run must write every managed key with its type, value and host, and leave out the keys in the owner's skip list (`DOTFILES_MACOS_DEFAULTS_SKIP`). The parity tests change one write value at a time for boolean, integer, float and string defaults. Each failure must identify the affected key. A minor update and a second run on the same version must write nothing. The Dock keeps the folder tiles `bin/setup-dock` adds today (`REVAMP_DOCK_FOLDERS`).
- X13 undo: `defaults_record` and `defaults_restore` give a key-level undo. The snapshot stops when a key cannot be read (it never records a guess of absent). The restore fails when one write fails or a key comes back with another type; arrays and dictionaries keep their type.
- X01: M8 calls `git_maintenance_record` first, then registers each repo with `git_maintenance_add <record> <repo>`, which notes the registration as its own. `git_maintenance_undo` removes only those registrations and the scheduler M8 added; a repo registered later by someone else stays. On the personal profile, keep the repo registrations and follow the [dated schedule policy](#personal-mac-schedule-policy-2026-12-20). Elsewhere, the scheduler plist needs an hourly trigger (`StartCalendarInterval` or `StartInterval`), and launchd must run the same arguments the plist holds.
- X02 to X04: every `tasks.md/skills/*/SKILL.md` has a name, a description and at least 3 lines of steps; each required agent has a `revamp-tool-check: <agent> tasks <revision> pass` line in its agent-matrix evidence file, written by `bash revamp/agent-check.sh` ([Required agents](#required-agents)); a skill runs a `gh issue` command at the start of a line; and `gh` is at least the version in `data/gh-pin.txt`.
- X09 runs `target/release/careerbrew-native backup create` from the careerbrew checkout with `CAREERBREW_HOME` set to a scratch vault. It requires one real restic snapshot and compares the saved sample file to the original. The story report omits command paths and arguments. If the native binary is missing, the check reports incomplete.
- X12: `new-project/scripts/scaffold.sh` must call `copier copy`. The check runs it with a recording `copier`.
- X17: `dotfiles-doctor --module chezmoi --json` must run `chezmoi verify` and report its failure (`REVAMP_DOCTOR_CMD`).
- X16: `gitleaks` with `dotfiles/.gitleaks.toml` (`REVAMP_GITLEAKS_CONFIG`) must pass clean text and catch a made-up token. The identity gate stays ours: `oss_readiness_scan_internal_refs` in `dotfiles/lib/oss-readiness.sh` must pass clean text and catch a made-up private name. The check never reads the real pattern file.
- X08 accepts the mapped arguments directly or after the matching tracked dotfiles launcher in `launchagents/bin`. Its only lines must be `#!/bin/sh` and `exec "$@"`. Snapshot comparisons stay exact.
- X26 uses `REVAMP_MEMORY_SERVICE_SRC` or looks under `${XDG_CACHE_HOME:-$HOME/.cache}/agentbrew/revamp-src/mcp-memory-service-<version>` for the pin in `src/memory/constants.ts`. A missing checkout gives the clone command and marks the check incomplete. The check never downloads it. The macOS installer must run `--help` and `agentbrew memory doctor` must pass.

### Publish the S20 report

At 9 am and 6 pm, the coordinating session edits the same private Claude
artifact, including on days without a merge. At session close after a revamp
merge, refresh the page with the new results. Put pending pivot decisions
first, with each decision's deadline. List each merged revamp PR with its
issue and recorded judge scores. Mark missing scores as unavailable. Include
upkeep numbers from the current metrics dry run. Include the split fixes of
the last 7 days from `bash revamp/split-fixes.sh` (rule N10; see
[`METRICS.md`](METRICS.md#daily-report-checks)). Include the output of
`node revamp/actions-minutes.mjs`, warnings first
([Actions minutes](METRICS.md#actions-minutes)). Add the output of
`revamp/read-report.py --dashboards` as it is (see below).

Under `Upkeep`, include the one line of
`python3 revamp/record-report.py --friction`: the count of new repeated tool
failure groups, and no failure text
([Daily failure count](../docs/observability.md#daily-failure-count-owner-mac)).
A `not available` line goes under `Upkeep` too; the `Dashboards` block refuses
extra lines.

Run `--dashboards` outside an agent sandbox before each save. It prints the
`Dashboards` block: a read time, whether both viewers answer
(`dotfiles-mac-dashboard check`), the open usage gaps
([`usage-gaps.sh`](usage-gaps.sh)), the count of new secret findings by rule
across all agents in the last 24 hours, resident workers marked done for over
24 hours and weekly tokens per merged PR. Unreadable values appear as
`unknown`, never 0. The open gap total is also `unknown` when a viewer
does not answer or the session archive cannot be read, because `usage-gaps.sh`
counts an unreadable gap as open. The block holds no chat text, id or path.

G11 counts abandoned chats plus finished chats with no known outcome. A chat
with no outcome and an event in the last 6 hours is open: it is in neither the
count nor the volume, and `viewer-outcomes.py G11` prints it as `open`.

G05 counts Claude worker chats started in the last 14 days with at least five
compactions, including completed chats. It measures context churn. The scope is
a proxy: only a chat that starts in a folder under `orca/workspaces` with one of
the worker prefixes of G14 counts. Not in the count: coordinator chats, chats in
project folders, and workers in a folder without a prefix. The volume is the
number of counted chats, at least 30. It cannot tell whether a process still
runs. The limit stays at three.

G14 counts workers marked done for over 24 hours with a positive process
footprint in Orca. The scope is a proxy for coordinator work. Require a
CLI-created workspace and a folder with a [worker prefix](../skill-plugins/workflow/run-goal/references/orca-workers.md)
(`sprint-`, `finish-`, `fin<N>-`, `audit-` or `review-`). A renamed worker can
fall outside this group. This label never authorizes cleanup.
The volume is the workspace census. The limit stays at zero.

`python3 -I revamp/resident-workers.py --summary` prints the count and bytes
for all resident chats past the cutoff and for the worker subset. It joins
the worktree and chat or terminal identities in memory for one read.
A sleeping terminal can stay listed as done after its process exits.
A terminal without a tab makes the count unknown only if it uses memory and a terminal agent in the same workspace finished over a day ago and has no matching memory record.
An incomplete census or unattributed terminal makes the reading unknown.

[Orca Chat UI](https://api.onorca.dev/docs/agents/native-chat) can stop idle
agents and keep the conversation. The installed CLI has no worker-only
setting for this. Closing all terminals removes resume records.
Leave sleep to Orca. The report never changes a chat or setting.

The reader and G12 check these directories in order and skip empty settings.
They try `AGENT_VIEWER_DATA_DIR` first, then `AGENTSVIEW_DATA_DIR`,
then the default archive.
G12 passes the selected directory under both names to the AgentsView command.
The reader checks the last 28 days in one read-only snapshot.
Each nonempty, undeleted session in that window needs a recognized full
or inline scan stamp. Each finding must match its session stamp.
A missing, unfamiliar or mismatched stamp, an unreadable archive
or a busy writer gives `unknown` and leaves first-seen data untouched.
A sibling lock protects the first-seen file through atomic replacement.
The first complete report treats existing findings as old and shows
`unknown` if it found any. Later reports group new definite findings
by known rule name. Unknown rules appear as `other`. Saved rows accept
only these same labels. When upgrading AgentsView, compare `SCAN_STAMPS`
and `RULES` in the reader with the [scanner definitions](https://github.com/kenn-io/agentsview/blob/dc1b0f503b5c21b840b2766154543f9da54ee247/internal/secrets/rules.go)
for the new release.

The existing daily `--dashboards` command prints an owner reminder to
standard error when any possible secrets remain in the 28-day window.
The published block still contains only its defined counts and rule kinds.
Bring the reminder to the owner during the daily check.
Use the local [secret review steps](../docs/observability.md#review-secret-findings-locally)
to replace a credential, acknowledge it, or mark a confirmed false match.

A report sends overdue plan numbers first. It does not run
the suite for that when `bash revamp/metrics.sh can-send` refuses the send, for
example without telemetry consent. It then prints the reason on stderr and still
runs `revamp/bin/owner-time snapshot`, because macOS keeps about 28 days of app
time. When new secret findings are `unknown`, check the archive and retry
`--dashboards`. Review new findings privately and revoke any exposed key.
Put only counts and rule names under `Pivots`. Keep values, masked matches
and agent names out of the report and receipt. When the last send of the
plan's numbers is over 7 days old, the command first runs
`run.sh` and `metrics.sh`, so it can wait in the heavy-run queue.

Set `REVAMP_DAILY_REPORT_URL` once in the settings file below. Before saving,
prepare a private `report.json` from the planned report. Include every merged
revamp PR in display order. Use `"prs": []` when there are no merges. The
recorder requires an explicit pivot flag and rejects a bare array.

```json
{"pivots_first": true, "prs": [{"repo": "example/project", "number": 42}]}
```

Save the page and reopen the configured link. Check the decisions and upkeep.
Copy the entire rendered report body to a private local `page.txt`. Keep
both inputs outside git. Use these exact headings on separate lines, with
`Pivots` as the first nonblank line. Under `Merged PRs`, start each line with
`owner/repo#number` followed by a space and the details. For no merges, put
`None` alone in that section.

```text
Pivots
None
Merged PRs
example/project#42 issue #41, scores unavailable
Dashboards
Read 2026-01-31T09:00:00Z
Viewers answer: yes
Open usage gaps: 12
New secret findings: 2 (github-pat 2)
Resident workers done for over 24 h: 3
Tokens per merged PR (7 days): 12500000
Upkeep
Current metrics and split fixes
```

Log the reopened text with the version id the save returned. To override
the configured link, put the page link before the version id. Record the
planned report within 30 minutes of the save. `--saved` refuses a changed
`Dashboards` block or one over an hour old. The recorder copies its numbers
from that save into the receipt's `dashboards` object. If publication fails, keep
the prior receipt.

```sh
revamp/read-report.py --saved "$version" < page.txt &&
  python3 revamp/record-report.py < report.json
```

For S20, set `REVAMP_DAILY_REPORT_START` to the fixed rollout date (YYYY-MM-DD) and `REVAMP_DAILY_REPORT_TZ` to an IANA time zone such as `Australia/Sydney` (default `UTC`). If the zone is unknown, S20 reports an incomplete schedule and `daily_report_late_7d` has no value.

The first slot starts at 18:00. Subsequent slots start at 09:00 and 18:00. Each publication covers its current slot. A slot counts as missed only after it ends (the next slot starts) with no publication; the 16 h age check catches a late report before then. Set `REVAMP_DAILY_REPORT_URL` to the stable page and `REVAMP_DAILY_REPORT_READER` to an executable that takes the page link as its argument and prints one JSON object with the page `url` and its observed save time in `published` (UTC, `YYYY-MM-DDTHH:MM:SSZ`).

The reader must also return `pivots_first` and `prs`. S20 rejects missing
fields, different pivot order or any difference in the ordered PR list.

The recorder sets `published` and appends to `history` when you finish checking
the page. S20 uses those receipt times for age and slot coverage. It checks
that the reader names the same page and that the save occurred at or before
the receipt, up to 30 minutes earlier. For example, a save at 09:00:00 UTC
and a receipt at 09:00:01 UTC pass.

Put these settings in `~/.config/revamp/settings.env` (`REVAMP_SETTINGS` names
another file). S20, `--saved` and the recorder can then use the same link in a
fresh shell. Never commit the file. The publication commands use `report-url.bash`
to read the link through S20's parser in `tests/helpers.bash`. The parser never
sources the settings file. It accepts `REVAMP_NAME=value` lines, blank lines
and `#` comments. It removes one pair of outer quotes and replaces a leading
`~/` with the home folder. An exported variable wins over the file.
A malformed line stops both publication commands before they write.
A missing file leaves S20 incomplete with the path to
create; a bad line leaves it incomplete with the line number. Example, with
placeholder values:

```sh
# ~/.config/revamp/settings.env
REVAMP_DAILY_REPORT_START=2026-01-31
REVAMP_DAILY_REPORT_TZ=America/New_York
REVAMP_DAILY_REPORT_URL=https://claude.ai/artifact/EXAMPLE123
REVAMP_DAILY_REPORT_READER=~/apps/tooling/agentbrew/revamp/read-report.py
```

The reader is `revamp/read-report.py`. Limit: a script cannot read the private
page itself. The artifact link serves only a JavaScript shell to a client with
no signed-in claude.ai session, and the content loads in a signed-in browser.
So the reader checks the publish receipt (`daily-report.json`) against the page
version log (`~/.local/state/revamp/report-versions.jsonl`, or
`REVAMP_REPORT_VERSIONS`). It returns the latest logged save time in both
`published` and `saved`. It rejects repeated version IDs and saves outside the
same 30-minute window. The log stores pivot order
and PR identifiers extracted from the supplied text. It discards the prose.
Older entries without these fields leave S20 incomplete until the next save.
S20 relies on the coordinator to copy the reopened page accurately and to
include all merges in the planned report. It cannot detect a PR omitted
from both inputs.

### S07 private migration record

S07 and its gauges read each app’s default branch from `origin` in a scratch repository.
They check the queue, backend, npm references and migration history at that commit.
Local branches and uncommitted edits stay untouched. If the default branch cannot
be read, S07 reports `incomplete` and the gauges report unreadable.

Keep `~/.local/state/revamp/task-migration.tsv` outside git with mode 600.
Keep the tab-separated header `app`, `src_rev`, `task`, `issue`.
Add a fifth field, `neutral`, to each public cashcast row with a neutral issue title.
S07 skips the title comparison for those rows and reports their count.
It still checks the original task, the distinct issue number and the five fields.
For each app, exclude the header,
sort its complete rows with `LC_ALL=C sort` and hash the bytes including each final LF
with `shasum -a 256`. Publish only the app name, row count and digest.
For `cashcast-public`, use the first parent of the commit that emptied the queue.
Include every line that starts with `- [ ] ` in that parent's `TASKS.md`.
The source must be on the default branch's first-parent history. The next commit that
changes the file must empty the queue. The current pointer also needs zero open
tasks, including indented checkboxes and checkboxes with `*` or `+` bullets.
Both gauges report unreadable if a migrated app fails the count or digest check.
The npm gauge scans tracked files, including nested packages and scripts, even without a root package manifest.
Use `REVAMP_LOCAL_TASK_MIGRATION` to select a local record and `REVAMP_CASHCAST_PRIVATE`
to point at a checkout of `fyodoriv/cashcast-private` when the usual app directory
tracks the public repository. Use `REVAMP_CASHCAST_PUBLIC` if the public checkout
is outside the usual app directory. S07 checks public issues in `fyodoriv/cashcast`.

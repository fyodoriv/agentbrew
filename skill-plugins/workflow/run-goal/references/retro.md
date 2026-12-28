# Retro and skill upkeep

Run this at the end of every goal, including a BLOCKED stop. The aim is that
the next goal goes faster, so each finding must change something.

## Screenshots in the final report

The final report often needs before/after screenshots. Get them right in one
try:

- Embed each one as a JPEG data URI of about 100 KB. A `file://` image does not
  load in Playwright `setContent` or in a published Artifact.
- Crop a phone screenshot to the device viewport (iPhone 13: 390x664). A
  full-page capture puts a fixed tab bar in the middle of the image. Open the
  PNG itself, set its width and `height: auto`, then clip to the viewport.

## 1. Collect the facts

- **Timeline**: when you started, when you finished, and the long gaps.
- **Errors**: each failed command or wrong turn, with its cause.
- **Questions asked**: how many, and whether the answers changed the plan. A
  question that did not change the plan was not needed.
- **Interruptions after intake**: the target is zero. Count each time you
  stopped and waited for the user.
- **Sign-in requests**: fail the handoff unless the record shows a running watcher
  on the same tab in the same turn. A promise to resume is insufficient.
  After sign-in, check that the agent verified the live app on the expected
  host and resumed without a user reply. See `sso-background-work`.
- **Metric**: baseline → final, against Success and Pivot.
- **Agent usage** (Orca route): the table from
  [Usage in the retro](orca-workers.md#usage-in-the-retro).

## 2. What went wrong / what to improve

Write each item as `problem → cause → change`. Examples:

- `Spent 20 min on a sandbox write failure → the hook fixture needs mktemp outside the sandbox → add a gotcha to AGENTS.md`
- `Asked which test runner to use → package.json already said vitest → add an eval where the runner is in package.json and the right answer asks nothing`

Drop an item when you cannot name a change for it.

## 3. Skills used

List every skill you loaded with the Skill tool or followed from a SKILL.md
file in this session. Include `run-goal` itself. If you are unsure, search the
session transcript (Claude Code keeps it under `~/.claude/projects/`) for
`"name":"Skill"` tool calls.

## 4. Find each skill's source

Installed skill folders are often symlinks or synced copies. Edit the source,
never the installed mirror.

- `agentbrew status --verbose` lists the source of each synced skill. Start
  here: agentbrew installs copies under `~/.config/agentbrew/installed-skills/`,
  and those copies are not git repos.
- `readlink -f ~/.claude/skills/<name>` shows a symlink target, for skills
  linked by hand or by a project.
- `git -C <source dir> remote get-url origin` shows who owns the repo.
- agentbrew installs copies, not symlinks, so find run-goal's own local
  checkout with `git -C <dir> remote get-url origin` on candidate folders
  (for example `find ~ -maxdepth 4 -type d -name agentbrew`).

## 5. Route the edit by owner

| Owner | Action |
|---|---|
| The user owns the repo (their local checkout, origin under their account) | Edit the source `SKILL.md` or reference. Add or adjust an eval that would catch the problem. Ship it through that repo's normal delivery flow: branch, gate, PR, and merge when green, if the repo's rules allow the agent to merge. |
| A third party owns it | Do not fork it silently. Add a task to the user's own task queue with the proposed change, or ask at the end before you open an upstream issue or PR. |
| You cannot find the source | Report it as a gap in the final report. |
| The host app serves it (for example `artifact-design` from the Claude app), and no `<skill>/SKILL.md` or owned `commands/<skill>.md` exists locally | Nothing to edit. Write `<skill>: host-served, no source` in the retro file. The `goal-retro-before-stop` hook rejects that line when a local `SKILL.md` or command file for the skill exists, or when the session read its `SKILL.md`. |

After the change merges, redeploy it the way that repo says (for agentbrew:
pull, `npm run build`, `agentbrew sync --pull`; plain `sync` skips a skill
that is already installed; `sync --pull` also redeploys changed hook
scripts). Then check that the installed copy shows the
change. A merged edit that never reaches the agent helps nobody.

Keep each edit small. Route each skill used by the severity of what you
learned (issue 1626: one commit per goal retro made a quarter of all
agentbrew commits):

| What you learned | Action | Retro line |
|---|---|---|
| The skill caused or missed a problem that cost time or changed the result | Edit it now and ship it in this session | `<skill>: <what changed>, PR #123` |
| A low-severity learning: a small wording fix, or an optional eval case from a run that went as written | Add one line to the weekly batch file (below); no commit now | `<skill>: weekly batch` |
| The goal is met and the skill worked as written | Nothing to edit | `<skill>: goal met, no edit` |

`goal met, no edit` counts only after the retro holds `Goal result: met`
(not `partly met`). A partly met or blocked goal still gets a real update or
a batch entry per skill.

### Weekly batch

The batch file is `<state dir>/retro-batch.md` (in Claude Code with
agentbrew, `~/.cache/agentbrew/run-goal/retro-batch.md`, next to the retro
file). It is machine-local. Add one line per learning:

`- YYYY-MM-DD <skill>: <the exact change> (<source repo and path>)`

The `goal-retro-before-stop` hook accepts `<skill>: weekly batch` only while
this file holds a line for that skill.

At the end of each retro, group lines by source repo and skill. Check
each skill separately, even when skills share a repo.

1. When that skill's oldest line is at least 7 days old, check for an open
   batch PR. Add new cases to it if you own it. Never open a second one.
2. Before opening a batch, fetch the default branch. If an eval-only change
   for this skill landed in the past 7 days, keep its lines for a later
   retro. A new calendar week does not reset the wait.
3. Otherwise, deduplicate the prompts and ship one branch and one PR per
   skill through its repo's delivery flow. In agentbrew, append with
   `node scripts/add-eval.mjs` and run `node scripts/lint-eval-history.mjs`.
   After merge, remove only the lines that landed. Keep pending lines.

Follow the target repo's rules (`AGENTS.md`): tests, docs, commit style, and
leak checks.

Check fast before the full suite. A retro edit can push SKILL.md past its
500-line cap, and only the full suite (minutes) used to catch it. Before
the full suite, run `wc -l` on each edited SKILL.md and the skill's own test
files (`npx vitest run src/skills/<skill>-*.test.ts`). Then run the full
suite once.

### Evals with skill-creator in a goal run, if installed

The third-party `skill-creator` skill (anthropics/skills, if installed) assumes a human in
the loop. In a goal run:

- Skip the review viewer wait. Its loop opens `generate_review.py` and waits
  for the user's feedback before each revision. Grade the runs yourself
  (`agents/grader.md`), read `benchmark.md`, and revise without waiting. Note
  the skipped human review in the final report.
- Use its exact layout: `<workspace>/eval-<N>-<slug>/<config>/run-<K>/grading.json`.
  The directory name must start with `eval-`. With other names,
  `python -m scripts.aggregate_benchmark` prints "No eval directories found",
  still exits 0, and writes a benchmark with 0% pass rates and "Delta +0.00".
  Treat that line or a run count of 0 as a failed benchmark, not a result.

### A repo rule limits retro writes

Two sources can disagree: the **owner's standing approval** for retro skill
updates, and the **goal repo's rules** (`AGENTS.md`). Decided in issue 1441.
Follow this and ask no question:

- The standing approval wins. Ship the update in the skill's own repo. The goal
  repo's rules still govern writes inside that repo.
- Exception: the goal repo's rules forbid work outside its folder. Then do not
  open the skill's source. Write a task with the proposed change in that repo's
  [task backend](task-backend.md), and cite it in the retro file:
  - `TASKS.md`: `<skill>: task TASKS.md#<id>, write not attempted: <rule>`
  - issues: `<skill>: task <issue URL>, write not attempted: <rule>`

The `goal-retro-before-stop` hook reads `TASKS.md` in the session folder or at
its git root, and accepts the line only when that file holds the id.

## Goal record

Every finished goal leaves one line in the goal record,
`~/.local/state/agentbrew/goal-retros.jsonl`. Revamp story S02 and the
`goals_zero_skill_edits_28d` gauge read it: a good goal ends with no skill or
eval edit. After the `Goal result:` line is in the retro file, run:

`python3 <run-goal source>/scripts/record-goal.py --retro <retro file> --skill-edits N`

- `N` counts the skills used whose retro line is a commit, a PR, a
  `weekly batch` entry or a task. `goal met, no edit` and
  `host-served, no source` lines count 0.
- The script takes the goal id (first 8 characters of the session id) from
  the file name and the outcome from `Goal result:`: `met` is `success`,
  `partly met` is `partial`, `blocked` is `blocked`. It never writes the goal
  text.
- It writes nothing and exits 1 while the result is `in progress` or
  missing. Run it again on a resumed goal: it replaces that goal's line.
- Without a retro file (another agent host), pass
  `--goal <short id> --outcome success|partial|blocked` instead of `--retro`.

Inside Orca (or when you compare routes), also log the goal's wall time and
its orphaned worktrees with `scripts/orca-ledger.py`. See the Ledger section of
[orca-workers.md](orca-workers.md).

## 6. Remember

If the agent has a memory tool, store the reusable lessons: decisions with
their reasons, errors with their fixes, and user corrections. Store no
secrets and no raw transcripts.

Keep the memory clean while you store:

- Update an existing entry before you create a new one, and delete entries
  that turned out to be wrong.
- One fact per entry. Write absolute dates, not "yesterday".
- Skip what the repo or git history already records.
- When the goal measured a number (a count, a balance, a timing), store the
  final value with its date. The next run then has a baseline.

When the user corrected how you work, or a standing rule turned out to be
missing, update the source of the user's rules too: `AGENTS.md`, or the file
that generates `CLAUDE.md`. Keep it short: each rule must change behavior.

A retro line must name a real update: a commit SHA or PR, a weekly batch
entry, or `goal met, no edit` on a met goal. The `goal-retro-before-stop`
hook rejects other lines that say "no change", "already covers", or
"skipped".
`memory_commit_session` needs `session_id`, `agent_id`, `task_summary`, and
`outcome` (`success`, `partial`, or `failure`). Load its schema first. On
older servers, use `commit_session_legacy` when that is the advertised name.

Finish the delivery in this session: run the repo's gate yourself, then
merge when it is green. "I'll merge when the gate is green" is not done,
because the session ends and nobody comes back to it. A live run (PR #136)
opened its PR and stopped there.

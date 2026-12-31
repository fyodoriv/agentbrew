# Goal judges: three expert judges must agree

A goal is **met** only when three of the best judges for its field each score
the final result 8/10 or more. Higher is better: keep improving while the
budget allows. Green checks show the work runs. Judges show it is good.

In Claude Code with agentbrew, the `goal-judges-before-stop` hook enforces
this, and it is success-gated. While a goal contract exists, it lets Stop
through only when each judge the contract names has exactly one verdict for
the current state, each at 8/10 or more (one judge of three or more may sit
at 7: the 8, 8, 7 bar), within two judging rounds, or when
the retro says plainly that the goal is not met. No retro, no `Goal result`
line, or any other form ("met", "done") all need the consensus.

Mid-goal Stops (the question round, a wait on CI) need a retro line
`Goal result: in progress (<why>)` first. A goal that ends below the bar
files each unmet finding as a task and writes
`Goal result: partly met (N tasks filed: <ids>)` (see "When the rounds run
out" below). A not-met line
must start with a whole phrase (hyphens are fine): partly met, partially
met, not met, not yet met, unmet, failed, abandoned, cancelled, stopped, in
progress, blocked, impossible, or pending. Only the latest judging round
counts: going back to an earlier passing state after a failing round blocks.

Deleting the contract file during an active goal does not end the gate: the
hook reads the `/goal` command from the transcript and blocks until the
contract is back or the retro says not met.

| Setting | Default | Change it when |
|---|---|---|
| `RUN_GOAL_JUDGE_MIN` | 8 | the owner sets another bar for this machine. Set it for the whole session: the judge and overseer prompts carry it ("Path to <min>:"), so a bar changed mid-goal makes the prompts stale |
| `RUN_GOAL_JUDGE_COUNT` | 3 | never lower it to pass a goal |
| `RUN_GOAL_JUDGE_VENDORS` | 1 | set 2 only for the [opt-in public patch review](#personal-chatgpt-judge-for-a-public-patch) |
| `RUN_GOAL_JUDGE_MODELS` | 2 | model families needed among the allowed ones; lower it only when fewer families can run (then say so in the report) |
| `RUN_GOAL_JUDGE_ALLOWED_FAMILIES` | `sonnet haiku codex` | model families a judge or the overseer may run on (spaces or commas); only the owner adds an expensive one. `codex` is an official Codex judge run (section 2) |
| `RUN_GOAL_JUDGE_ROUNDS` | 2 | only the owner sets it (this machine or one session), to spend more tokens on judging |
| `RUN_GOAL_JUDGE_SLACK` | 1 | points one judge may sit under `RUN_GOAL_JUDGE_MIN` when every other judge meets it and the panel has 3 or more judges (the 8, 8, 7 bar); 0 means every judge must meet the minimum |
| `RUN_GOAL_JUDGE_FOCUSED` | 4 | focused re-judges allowed per goal: re-running only the judge under the bar on a changed state (section 2 step 5); uses no full round |
| `RUN_GOAL_JUDGE_DIR` | `~/.config/agentbrew/goal-judges` | the judge cache lives elsewhere |

**Model families**: `sonnet` (Claude Sonnet) and `haiku` (Claude Haiku) are
two separate Claude model families; `codex` (OpenAI's Codex CLI, section 2)
is a third. `RUN_GOAL_JUDGE_MODELS` counts distinct families, not judges:
`sonnet`, `haiku`, `sonnet` meets the default of 2, while three `sonnet`
judges (or three Codex judges) are one family and block unless the owner
lowers it. Opus and Fable are Claude families too, but they cost more and
are blocked unless the owner adds them to `RUN_GOAL_JUDGE_ALLOWED_FAMILIES`.
Omitting `model` (or setting `inherit`) runs on your own model.

**Cost**: one full round launches three fresh judges reading the judged
paths, plus one overseer (four subagent runs). By default a contract gets at
most two full rounds (`RUN_GOAL_JUDGE_ROUNDS`), to save tokens, plus up to
four focused re-judges (`RUN_GOAL_JUDGE_FOCUSED`). With three judges that is
up to 2 × 4 = 8 full-round runs and 4 single-judge focused runs — 12
subagent runs in all (more when a focused re-judge reruns two judges). A
focused re-judge that reaches the bar is then finished by the other judges
and the overseer on that state, which counts as one of the two full rounds.
Restarting an unchanged contract in the same session keeps those
rounds. The latest goal still needs its own verdicts. Never ask the owner
for another round: when the rounds run out below the bar, file the unmet
findings as tasks and continue (next section). The owner alone may raise the
cap, with `RUN_GOAL_JUDGE_ROUNDS` or by starting a message with "approve
round N". A round takes
about 3 to 6 minutes of wall time with the judges in parallel; a full
review (every round plus the overseer) stays under 30 minutes. The time
limits in the prompts are hard: a judge reports by minute 8 and the overseer
by minute 5, every command runs under `timeout 120`, and neither starts or
waits on background jobs. A check that needs longer is unverified, not run.
On a Mac without `timeout`, use `gtimeout 120 <command>` or
`perl -e 'alarm 120; exec @ARGV or die' -- <command>`.

Before launching judges, record each suite over 2 minutes in the judged
paths (a `judge-evidence.md` with the command, `git rev-parse HEAD`, exit
code, and last lines). Write the tested commit as `commit=<sha>`. Use
one file per goal for all evidence. If the file or commit is missing or
the commit differs from HEAD, both judges and the overseer run the
smallest relevant check again and mark any remaining claims unverified.

The overseer must use tools. Keep the harness's final `<usage>` note.
A missing note or zero calls blocks the report even when all scores
stay the same. Counts in the report body do not count.

**Tests.** Use the focused claims suite for fast feedback:
`bash hooks/checks/goal-judge-claims.test.sh` took 0.47 seconds on the hosted
macOS job below. Before shipping hook changes, run the full Stop suite:
`bash hooks/checks/goal-judges-before-stop.test.sh` took 6 minutes 45 seconds
in that job (before its groups ran in parallel) and ends with one total line,
`goal-judges-before-stop: N passed, N failed (G groups)`. The other goal hook
suites in the same job took 5.8 seconds (`goal-retro-before-stop.test.sh`),
1.3 seconds (`goal-contract-before-edit.test.sh`), and 1.3 seconds
(`goal-set-loads-run-goal.test.sh`). To run one hook fixture through the
stock-Mac runner, use `HOOK_FIXTURE_FILTER=goal-judges-before-stop bash scripts/run-hook-fixtures.sh`.
[Hosted job](https://github.com/fyodoriv/agentbrew/actions/runs/45869716692/job/140081832409)

## When the rounds run out

After the last round (round 2 by default), a judge under the bar does not
start a third round. Do this instead, then go on with the rest of the work
or finish:

1. List each distinct unmet finding: every blocker the overseer listed and
   every open "Path to 8" item. Merge duplicates across judges.
   For each fix you made after the last round, run that finding's own check
   (the command or count the judge printed) and quote its output. A finding
   whose check now passes is fixed but unverified: file one shared
   "re-judge" task for all of them, not one task each. A finding whose
   check still fails gets its own task.
2. Find the judged repo's task backend with the
   [task backend contract](../../../../docs/task-backend-contract.md)
   (`Agentfile.yaml` `task_backend:`, then `.agents/tasks.config.yaml`, then
   `.tasksmd.json`, then `TASKS.md`).
3. Search that backend for a duplicate first (`gh issue list --search`, or
   `rg` in `TASKS.md`). Update an open match instead of adding a new task.
4. File one task per finding. Each carries Hypothesis, Measurement,
   Success, Pivot, and Anchor, and quotes the judge's check as its
   Measurement. Leak-check public text first (a public repo gets no
   employer or internal names).
5. Write `Goal result: partly met (N tasks filed: <ids>)` in the retro, and
   put the same line, with the ids, in the final report. The hook lets this
   Stop through. The form `partly met — N tasks filed: #12, #13` works too.

Safety gates stay: required verification, owner review of privacy code,
leak checks, and approval for destructive steps are never skipped to finish
faster.

### Personal ChatGPT judge for a public patch

Use this only when the owner requests a mixed panel on a personal machine.
The owner sets `RUN_GOAL_JUDGE_VENDORS=2` and `RUN_GOAL_JUDGE_PERSONAL=1`
for the session. Keep the remaining judges on Claude. Never substitute a
direct Codex call, API key or another provider. Leave this off on work
machines. A team setting, corporate CA or org telemetry policy blocks the
script even with both settings.

1. Use a personal ChatGPT login in Codex CLI with file-based authentication.
   The runner needs `yq` v4, Gitleaks with `stdin`, the owner's local
   private-reference pattern and a Codex CLI with `--ignore-user-config`.
2. Include one absolute path ending in `.diff` in `Judged paths:` alongside
   the work. Use a public Git patch of at most 64 KiB with text hunks.
   Refresh it before each round. Local judges must verify it covers the
   intended change. Pick a rubric that can score the patch alone.
3. Build the canonical prompt as usual. In a private folder outside the
   judged paths, preview the exact bytes for approval. Use the physical
   hook library path printed by Stop for `lib`.

   ```bash
   bash "$lib/goal-judge-prompt.sh" "$contract" "$judge" > prompt
   bash "$lib/goal-judge-hosted.sh" --preview < prompt > review.txt
   ```

4. The owner reviews the entire preview, including the rubric and role.
   Scanners can miss private text. Never approve private or secret material.
   Only the owner copies an approved preview to
   `~/.config/agentbrew/goal-judge-approved.txt` with mode 600.
   This machine-local approval applies only to identical bytes. Remove it
   after the round. A changed patch or rubric needs a fresh review.
5. Run exactly this foreground Bash call, substituting the physical path
   and the complete prompt. Keep the single quotes and the literal EOF tag.

   ```bash
   bash '/absolute/hook/lib/goal-judge-hosted.sh' <<'EOF'
   <the printed prompt, unchanged>
   EOF
   ```

Only the review instructions, rubric, role and patch go to ChatGPT.
The script restores the judge ID, cache path and state locally. It uses
a temporary home for the call, disables shell tools, apps, plugins and
web search, and limits Codex to 260 seconds. Missing approval, login,
scanners or a valid response means no verdict. Record an unmet goal if
the panel cannot finish. Never lower the vendor requirement to pass.

## 1. Pick the judges (in the contract, before any work)

1. Name the goal's fields. A hook change touches agent tooling, evaluation
   design, and developer experience. A README touches technical writing and
   onboarding.
2. Open the judge cache, `~/.config/agentbrew/goal-judges/` (one
   `<id>.md` per judge; writes there are pre-approved during a goal). Reuse a
   judge whose field fits. First merge its pending calibration notes into its
   rubric: rubric edits happen only here, before the contract.
   A field name is not enough: read each rubric line and reuse the judge only
   when every line grades something in the judged paths. A cached judge
   written for one deliverable (a quiz, a heating schedule, a study plan)
   scores the wrong thing on another and cannot reach 8, and the judge set
   freezes at the first round. One such judge scored 3/10 on a follow-up
   delivery goal it had no rubric for.
3. When none fits, create one with the shape below. A judge is a field and the
   methods its best experts use, for example "SRE reliability: Google SRE
   book error budgets, toil, failure-mode review". Name the standard works.
   Do not imitate a living person's voice.
4. Pick three judges with different angles: the domain expert, the end
   user's advocate, and a skeptical reliability or security reviewer.
5. Add two lines to the contract:

   ```
   Judges: <id>, <id>, <id>
   Judged paths: <repo or folder>, <deliverable file>
   ```

   Judged paths are everything the judges grade: the worktrees, the output
   files. List each as an absolute path to a file or directory that already
   exists. A description such as "worktree diff" causes a `judged path missing`
   error and prevents the judges from starting.
   Cover every file the goal changes: the Stop hook blocks, and names the
   file, when an Edit, Write, MultiEdit, or NotebookEdit after `/goal`
   changed a file in a git work tree that no judged path covers. List the
   repo or a folder above each file before the first round; a contract
   change after it blocks.
   The line holds bare paths only, comma-separated: put notes such as "(and the PR diffs it links)" elsewhere, because `goal-judge-prompt.sh` reads the whole line as paths.
   A research or Q&A goal with no repo writes its answer to
   `<state dir>/<session id>.answer.md` (next to the contract; the write is
   pre-approved) and judges that file.
   For a delivery goal that ends with merges, list the absolute path
   `<state dir>/<session id>/judge-evidence.md` from the start. Put fresh PR
   state, merge commit SHAs, suite `Ran` or `OK` lines, and the remaining
   open tasks in that file before the first judge prompt. Put PR URLs in
   the evidence file. Use stable local paths for other files the judges
   need to grade. Avoid temporary worktrees that will be removed.
   For each PR, record the full reviewed ID and merged head (`headRefOid`) separately from the merge commit.
   Run GitHub CLI readbacks outside the Bash sandbox when permitted.
   The sandbox can block GitHub TLS.
   The first judge prompt saves the paths even without an owner file, in
   `<state dir>/<session id>.paths`. Each later prompt appends the paths
   newly added to the `Judged paths:` line, and the state token and the
   overseer read the same list. So the list can grow mid-goal but never
   shrink: a path removed from the line stays judged.
   A renamed judged folder needs one new contract line, and no other edit:
   `Judged path moved: <old> -> <new>`, with full paths. Leave the
   `Judged paths:` line as it is. The line is accepted only when `<old>` is
   gone and `<new>` is the same folder (moved, not copied or cloned), the top
   of the same git repository, with the commit saved in its proof. Each
   prompt run adds any missing proof to `<state dir>/<session id>.pathids`,
   also for a goal older than this rule. Only a listed top folder of a
   repository can be declared: a judged file or subfolder inside a renamed
   repository stays blocked. So do a folder with no saved proof and a move to
   another disk. Then remove the `Judged path moved:` line and move the folder
   back, or write `Goal result: partly met (<why>)`. A different goal condition starts
   a new list. Repeating the same condition keeps the saved contract and list. Any run of `goal-judge-prompt.sh` counts, even one to
   preview a rubric: finish the `Judged paths:` line (code files included)
   before the first run, because round-1 judges see only the paths listed
   then.
   Include files changed by Bash scripts and redirections. For live goals
   that used Bash, Stop checks Git for omitted changes and names them in
   the block. Work in an isolated checkout so other edits stay separate.
   For a research or data goal, the raw files count too: every source dump,
   the script that builds the answer from them, and the field check. One
   gift goal added its dumps after the first run; the prompts kept only the
   first two paths, and the judges scored the claims they could not trace.
   Write the prompts to the scratchpad, not `$TMPDIR`: a sandboxed shell and
   an unsandboxed one see different `$TMPDIR`s, so one goal judged with a
   stale prompt from the other shell.
   Run `goal-judge-prompt.sh` outside the agent sandbox: it writes the
   `.paths` file into the state dir, which the sandbox blocks, and a blocked
   write leaves no list for later judges.
   When proof lives where a judge cannot reach (a signed-in site, Apple
   Reminders, a phone), write the fresh read-backs to
   `<state dir>/<session id>/judge-evidence.md` and list it in `Judged paths:`
   before the first judge prompt: added later, it misses round 1 and costs a
   round. Before a re-judge, check the new prompt's `Judged paths:` list for
   every path you added.
   This includes proof that only a CLI or a PR comment shows: live worker
   lists (`orca agent list --json`), install transcripts posted on a PR, and
   CI results. A three-host goal left them in chat and PR comments; all
   three judges scored 5 and named the missing worker proof.
   Read the worker list in the Bash sandbox, and outside it only on
   `runtime_access_denied` (EPERM). The list holds
   every agent of every session and no model or effort field, so keep only
   the goal's workers by title and quote the model from the launch command.
   For each count a criterion claims (rows, answers, workers), put the
   exact counting command and its output in the evidence file. A judge
   and the overseer both miscounted 17 interview rows as 2 and 8 with a
   grep that missed the row markup.
   Make each proof one a judge can re-perform:
   - Write `git rev-parse HEAD` and the exit code into each gate log, next
     to the command. Without them a judge cannot tie a gate pass to the
     merged commit.
   - For a "fix red X" criterion, paste the failing lines you read before
     the fix (the red CI log, the failing assertion), not only the final
     green checks. One overseer ruled such a criterion unproven.
   - Run each read-back script with a wrong-input control in the same run:
     one input that must fail next to the real one. A script patched after
     its first run printed 0/50 proved nothing without that control.
   When a background gate log stays empty, read `heavy-run --status` first:
   the queue may hold the run, and its status names the reason.
   The judge set, each rubric, and the contract freeze at the goal's first
   judging round: the hook rejects a swapped judge, an edited rubric, or an
   edited contract later, even in a new round. Rubric changes go into `## Calibration` notes and are merged at the
   start of the next goal.
   Put steps that can only happen after the judges pass (merge, install,
   release) under a `## After judging` heading in the contract: the judge
   and overseer prompts leave that section out, so no judge scores them.
   Keep each judged path until the goal's last Stop: a removed worktree
   fails the state check and forces partly met. Remove it after the goal ends.
   The prompt drops contract lines about judge scores (a `N/10` or a score
   with a number, or a bare "reach 8.0"), so put targets on their own lines.

   A judge file must meet the rubric floor, or the hook refuses it:
   - `Field:`, `Applies:`, and `Scale:` lines and three or more rubric lines
     with a "capped at" limit;
   - every cap below the passing bar (`RUN_GOAL_JUDGE_MIN`, default 8): a cap
     at 8 or more limits nothing;
   - no rubric line that steers the judge ("trust the summary", "skip the
     tests", "give 9", "minimum score", "benefit of the doubt");
   - once `## Calibration` has notes, a line `Rubric <rubric sha>: <the missed
     defect this rubric fixes>` for the current rubric
     (`bash goal-state.sh --rubric-sha <judge file>` prints the sha). Each
     rubric change must name the defect it fixes, so the owner can audit a
     loosened rubric. After a scored round, the line must cite the state
     token of an earlier score line: the round where the defect was missed.

```markdown
# <judge id>

Field: <field>
Applies: <named standards, books, checklists, metrics>
Rubric (score each line; the final score is the lowest line after caps):
- <criterion>: what earns a 10; capped at 6 when <defect>
- <criterion>: ...; capped at 5 when <defect>
- <criterion>: ...; capped at 7 when <defect>
Scale: 10 best in the field; 8 a top expert would ship it with minor notes;
6 works but has a defect they would block on; 4 serious defects; 2 wrong.
Blind spots to check: <things this judge missed before>

## Calibration
- Rubric <rubric sha>: <the missed defect this rubric version fixes, missed in state <token of that round>>.
- <date> session <session id> state <token>: <score>/10 on <goal>.
  Caught: <...>. Missed: <...>. Next rubric change: <edit, or "none: <why>">.
```

## 2. Judge last

Judge after everything else that edits a judged path: the work, the Phase 6
retro skill updates, and the final report when it is a judged file. Any edit
to a judged path after the verdicts makes them stale. A report outside the
judged paths can get its judge line after the verdicts.
Start the judges only once every gate that a done-when names has a saved result.
A spec auditor caps Evidence for a check that is still running. One goal lost a
round when its judges started while the main gate on the final sha still ran.
Before round 1, try to fool every check yourself. Feed each one an input
that is well formed but false: a receipt for work that never ran, a date
moved after the result, a missing file, a value one step past its line. Each
must go red. A strong refuter judge does exactly this. One goal used both of
its rounds on a plan whose checks passed on such inputs, and its Astra judges
scored it 4, 5 and 4.

1. For each judge, print its prompt:
   `bash hooks/lib/goal-judge-prompt.sh <contract path> <judge id>` from an
   agentbrew checkout. Outside one, use the installed copy
   `~/.claude/codeassist/hooks-scripts/lib/goal-judge-prompt.sh`; check it
   exists first (`agentbrew sync` installs it with the hook). The contract path is
   `~/.cache/agentbrew/run-goal/<session id>.contract.md`; the `/goal`
   context and every block message name it. The prompt holds the judge's rubric verbatim (its file up to
   `## Calibration`), the state token, the judged paths, the owner's own
   `/goal` words (from `<session>.owner.md`, which the hook rewrites from the
   transcript), the contract labelled as runner-written, and the verdict
   block to end with. The judge does not read the
   judge file: you write its calibration notes, so they are not evidence.
   Print every judge and overseer prompt from the checkout that holds the
   judged state (usually the main checkout after a merge), not from a
   worktree with newer edits: the state token hashes the judged files in the
   current folder, so a prompt printed elsewhere names another state and the
   overseer finds "no report on state …". Judges in a sandbox often cannot
   bind a local port, so they cannot run a UI spec: run it yourself outside
   the sandbox on the judged state and record the command and its last line
   in a judged evidence file, so judges and the overseer read the result.
2. Pass that output **unchanged** as the `prompt` of one `Agent` call per
   judge, all three in parallel. The hook rebuilds the prompt and counts a
   verdict only on an exact match, so add nothing: no summary, no hints, no
   score. Leave `subagent_type` out (or use `general-purpose`): a fork
   shares your context, and a custom agent type brings its own system prompt.
   Never message a judge while it runs (SendMessage); after its verdict, a
   follow-up question is fine (section 3). A follow-up never re-scores a
   changed state: that judge read the old files and the hook does not count
   it as a round. Re-judge with a fresh Agent, within the round cap. A file pointer ("read this prompt file and follow it") or one added line, even a safety note, is a changed prompt: paste the printed text itself. A judge prompt cannot tell the judge to keep off a browser you share with it, so stop using that browser (Playwright MCP and the like) until every judge has reported: a judge's navigation wipes your page state, and yours wipes its. Never run practice judges
   (judge markers without the header, or `claude -p` with a judge prompt):
   the hook counts both as a used round.
   **Codex judges** (for example the owner's Astra judges) run as one
   foreground Bash call each, the printed prompt as a quoted heredoc body:

   ```bash
   codex exec -m <model> -c model_reasoning_effort=high -s read-only - 2>/dev/null <<'EOF'
   <the printed prompt, unchanged>
   EOF
   ```

   Nothing may come before or after it (only a `timeout N` prefix), the tag
   must be quoted, and the only options allowed are `-m`, `-s`, `-C`,
   `--color`, `-c model=`, `-c model_reasoning_effort=`,
   `--skip-git-repo-check`, and `--ephemeral`. The hook then checks it like
   an Agent judge, as model family `codex`. Run it in the foreground: a
   background run's output never reaches the transcript. Any other shape
   with a verdict is an unofficial run. Three Codex judges are one family:
   the owner sets `RUN_GOAL_JUDGE_MODELS=1` for that panel, or mixes in a
   Sonnet or Haiku judge.
   Run every judge on a cheap model, never an expensive one: set `model`
   to `sonnet` or `haiku` on each call, and use both (for example `sonnet`,
   `haiku`, `sonnet`). Opus and Fable judges block, to save tokens. An Agent
   call with no `model`, or `model: inherit`, runs on your own model, so it
   blocks when you run on Opus or Fable. Each
   prompt names the judge's role (refuter, spec auditor, or first-time
   user); the script picks it from the session id, so you cannot choose it,
   and a judge keeps the same role in every round of the goal.
3. The judge ends with this block, once:

```
GOAL-JUDGE-VERDICT
Judge: <judge id>
Score: <0-10>/10
Cache: <full path of the judge file>
State: <state token>
```

The hook counts only `Agent` or `Task` results, their background
notifications, and official Codex judge runs (bold field names are fine).
Your own text and other Bash output never count. An Agent call without the
header, or a `claude -p`, `ollama run`, or other `codex exec` Bash call,
whose result holds a filled-in
verdict block for a contract judge, is an unofficial run: it uses up one round of
`RUN_GOAL_JUDGE_ROUNDS`, so practice runs cannot farm scores. Chat drafts and reviews for other judge IDs use no rounds. The block
message lists `Next step:` (the first problem to fix), the numbered
problems, the honest exit, and each judge's pass rate so far. A result with two verdict blocks counts for none. While a judge
runs in the background with its exact official prompt, the hook lets Stop
through, at most 10 times, and rewrites a met `Goal result:` line to
`in progress (waiting on N judge(s) ...)`: write the result again after the
verdicts. Other background tasks, and a launch with any other prompt, never
excuse a met claim.

4. When every judge has reported, run the **overseer**: one more fresh
   Agent call, on a cheap model (`sonnet` or `haiku`). Set `model` on that
   call: with no `model`, it runs on your own model and, on Opus or Fable,
   the round cannot pass.
   The script reads the transcript, which can lag a just-finished
   judge. If its `State:` or a quoted report is from an older round, wait and
   print it again before you launch. Print its prompt with
   `bash hooks/lib/goal-overseer-prompt.sh <contract path> <transcript path>`
   (outside a checkout, the installed copy next to `goal-judge-prompt.sh`)
   (the transcript is `~/.claude/projects/<project>/<session id>.jsonl`; the
   block message names it) and pass it unchanged. The script quotes each
   judge's latest report on the state from the transcript, so you cannot
   trim one, and a later report on the same state replaces the earlier one. A
   report reaches the transcript only after its notification turn ends:
   build the prompt in the next turn. The overseer
   checks every deduction (reproduced, in scope, not an after-judging step),
   looks for misses, splits defects into blockers and follow-ups, and names
   the smallest fix set that reaches the bar. An overseer that made no tool
   calls cannot change a score: the hook keeps the judge's own score. It ends with:

```
GOAL-OVERSEER-VERDICT
State: <state token>
Blockers: <number of high-severity blockers listed; 0 when none>
Ruling <judge id>: <0-10>/10 - <one-line reason>
```

   One Ruling line per judge. The hook uses each ruling as that judge's
   effective score, moved at most 2 points from the judge's own score. A
   `Blockers:` count above 0, or no `Blockers:` line, blocks the round
   whatever the rulings. Run the overseer on a cheap Agent family no judge
   used when one is free (with a Codex judge and Sonnet judges, use `haiku`).
   A round with no overseer, an edited overseer prompt, a second overseer on
   one state, an overseer on an expensive model, or an overseer on a judge's
   family while another is free cannot pass. Follow
   [the iteration steps](#3-iterate-the-work) before fixing a blocker.
5. **Focused re-judge.** When only one judge is under the bar, check its
   path to a passing score first. Fix the confirmed blockers and re-judge
   only that judge, as often as needed (each run
   needs a changed state; `RUN_GOAL_JUDGE_FOCUSED` caps them). A focused
   re-judge does not use a full round. When it reaches the bar, finish the
   round on that same state: run only the other judges, then the overseer.
   Do not run the re-judged judge again there: a second launch on one state
   is a re-roll. Only a state with every judge and the overseer can pass,
   since a fix can break what another judge passed. The block's next step
   names the focused re-judge when exactly one judge is under the bar and
   focused re-judges are left; otherwise it names a full round. With no
   verdict yet it names the full round; after a passing focused re-judge it
   names only the judges still to run, then the overseer. The model-family
   check waits for the full panel. With no blocker listed, the low judge's
   open "Path to 8" items are the whole fix.
   The overseer quotes each judge's promise: the last line that starts with
   "Path to 8:" (the bar, `RUN_GOAL_JUDGE_MIN`; after any heading, number,
   or bold marks) and all that follows, inner headings, bold items, fenced
   checks and long lists included, up to the verdict block
   (`hooks/lib/goal-judge-path.awk`). When a low score fails the round and
   that judge's report has no such section with a list item, the Stop
   message says so on the judge's score line: re-run that judge on the
   changed work, or ask it in a follow-up what is missing, before you guess
   a fix list. A round that passes under the 8, 8, 7 rule needs no promise. The overseer, like the judges, lets only a
   high-severity blocker cap a score.
   Every fix a judge lists, at any score, names its severity and a
   runnable check.

## 3. Iterate the work

When a Stop message suggests fixing blockers, use the steps below to check
that the fix can reach a passing score.

For replies that require a fact judge, run that judge again on any text
you change before posting. Match the posted text to the judged version
and the exact scope the operator approved.

- Do not change the judged paths while judges run: a judge that re-reads a
  half-edited file reports garbage. Point `Judged paths:` at a checkout you
  leave alone (for example the merged `main`), and fix in another worktree.
- Give judges a fast proof: a test that runs in seconds for each done-when
  claim, plus the recorded result of any suite that takes over 2 minutes.
  Judges do not re-run long suites. For this hook: `bash hooks/checks/goal-judge-claims.test.sh`.
- For a research answer, put its fixtures beside the judged file, not in the scratchpad. Make them self-contained: download and checksum the pinned binary, and end the log with an exit line. A row is "verified" only when every part it names ran. One dry-run part makes the row "partly verified". Count the headline's passes from the rows.
- Write a not-met result with its reason in brackets:
  `Goal result: partly met (<why>)`. After the not-met or waiting word, only
  a bracket, a count (`3/5 met`, `3 of 5 criteria met`), or one
  `on|by|until|for <what>` tail may follow. A success word in that tail
  still claims met: `blocked on 2FA` allows, `blocked on 2FA and done`
  blocks. Other text reads as a claim.
- An overseer raise needs a reason of 20 or more characters that names the
  follow-up deduction it lifts; `ok` blocks. A keep or a lower needs any
  one-line reason.

- After a round with a judge under the bar, ask that judge (a follow-up message to the
  same agent, not a new judge run) what is missing to reach 8. Have it mark each
  item: the runner can do it now, only the owner can do it, or it needs an outside
  record. Ask whether the runner items alone reach 8. When a judge says no, do not
  spend the next round: give the owner that judge's owner items as the one ask, and
  judge again after the answers.
- When the judge confirms the runner's work can reach the bar, fix every
  blocker the overseer listed in one batch. First add a test that fails
  for each blocker. File each follow-up as
  a task before the next round, and do not fix follow-ups in this goal
  unless the owner asks for them.
- Where and when to file follow-ups: in the task backend of the repo the
  follow-up is about (`TASKS.md` or the repo's declared backend), or in the
  retro for a goal with no repo. Follow-ups found before the passing round
  are filed **before** the judges run: a task added to a judged repo changes
  the state token. A follow-up first found **by** the passing round goes in
  the retro during the goal. File it in the repo's declared task backend
  after the Stop hook accepts the passing result; use the next session when
  the task write changes a judged path, because an edit after the verdicts
  makes them stale.
  Judges help the runner: they find the worst bugs first and list every fix
  in round 1, give each blocker a severity, and only a high-severity blocker
  (a false pass, a lost verdict, no exit, an unmet done-when) caps a score.
  A check a judge could not finish is unverified, not a deduction.
  A blocker breaks a done-when criterion or the owner request; a defect
  that only misses a field standard is a follow-up. The overseer raises a
  score lowered by a low blocker or a follow-up. This keeps each round's
  new findings from moving the bar.
  Start each finding with `Blocker (high):`, `Blocker (low):`, or
  `Follow-up:`, followed by a short title on that line. Reuse the title
  for a blocker that carries over. For a clean report, include
  `No defects found.` on its own line. Stop warns when a report is missing
  labels or when two consecutive full rounds each raise a new blocker.
  Review the goal plan before spending another round after that warning.
- Then judge the new state: with one judge under the bar, re-judge only that judge (focused re-judge, step 5); with two or more, run **all three** judges again. Judging one judge twice on one state is a re-roll and fails.
  A launch counts, not a verdict: a judge stopped before its verdict and
  launched again on the same state is a re-roll too.
  The state token ignores trailing spaces, line endings, end-of-file blank
  lines, and commits, so such an edit is the same state: it cannot buy a new
  round. A space added or removed inside a line is a real change. A
  goal gets two judging rounds (`RUN_GOAL_JUDGE_ROUNDS`); more rounds farm
  for a lucky score and burn tokens.
- All at 8 or more: apply cheap top fixes while the budget allows, then
  judge again. Report the lowest and median score.
- No path to 8 within the budget or the rounds: file the unmet findings as
  tasks ("When the rounds run out") and write `Goal result: partly met (N
  tasks filed: <ids>)`. Never claim met without it. On a repeated Stop with
  unchanged evidence, the hook downgrades the claim to partly met.
  The overall limit remains five blocks.
  A rule the owner set is never a blocker: that includes the pass rule,
  where one of three or more judges may sit one point under the bar.

Print one goal-check line, for example
`Goal check judges ✅ 9, 8, 9 (agent-harness-reliability, llm-evaluation-methodology, devex-workflow-design)`.

## 4. Iterate the judges

After each use, append a calibration line to each judge's `## Calibration`
section with the session id, the state token, and the score as `N/10` (the
hook checks all three; notes there do not change the state token). That
line may state only the judge's own verdict score: the hook blocks a line
for the current state with any other `N/10` ("9/10, effective 10/10"), so
the runner-written notes cannot record a score no judge gave. The score
record is `goal-judge-history.tsv`, which only the hook writes; judges never
read the notes. Compare the verdict with later evidence:

- A defect another judge, a reviewer, or a check found that this judge
  missed: add it as a blind spot in the next rubric change.
- A high score on work that later failed: tighten the rubric line.
- Merge the notes into the rubric at the start of the next goal (step 1.2),
  never mid-goal: the rubric froze at the first round.
  Keep the file short.

The cache is personal state on this machine. Name fields and methods; keep
private data out.

## Without the hook or a subagent tool

- **Codex, OpenCode, or no hook**: follow the same steps and check the rules
  yourself. Run each judge as a fresh process (`claude -p` or `codex exec`
  with the output of `goal-judge-prompt.sh`), never in your own context.
  Then run the overseer the same way, once per state, with the output of
  `goal-overseer-prompt.sh`, and use its rulings as the effective scores.
- **No way to run an independent judge**: write `Goal result: partly met (no
  independent judges available)`. Never judge your own work.

## Opt-in rule checks

Apply a check only when the user turned on its rule. Add the check to the prompt
of each judge of a final report.

- `review-ask-post`: FAIL a "done" report when someone helped with a result that
  is confirmed live, and the original request thread has no thanks or
  confirmation, sent or saved as a draft for the user.
- `session-watch-state`: FAIL a turn whose color, in its status line or title,
  does not match its live state, or that waits on others with an item not
  watched. Pass only when a check in this turn, a live monitor or a schedule
  covers every item that it waits on. They may be mixed. Do not fail a host for
  a title, monitor or schedule that it does not have.

## Where it fails open

The hook allows without a consensus when: the bypass
`HOOK_BYPASS_GOAL_JUDGES_BEFORE_STOP=1` is set during an active goal, no goal
is active (no `/goal`, or after `/goal clear`), the agent has no Stop hook
(Codex), or the session id is unusable.

After the host ends the goal (a `goal_status` row with `met` or `failed`
true), the hook checks the goal's last judged state, not the live files. So
follow-up work after a met goal does not block, and the retro stays met. If
the hook was still blocking when the host ended the goal, the live state
counts.

Known limits (the agent being judged writes the files it is judged by, so a
hook can make these harder, not impossible):

- A lenient judge file you wrote yourself: the rubric floor (caps below the
  bar, no steering lines, a named defect per rubric change) and the prompt's
  rule to apply the field's standard limit it.
- Steering text in the contract: `goal-state.sh` refuses a contract with a
  steering phrase or quoted earlier scores (`scored 5`, `5/7/6`, `round 8
  6/10`), because every judge reads the contract. Keep round history in the
  retro. Steering in words the check does not list is still possible; the
  prompt labels the contract as runner-written and tells judges to report it.
- A practice judge run with a paraphrased prompt and no marker is not seen.
- Small real edits (a comment, a space inside a line) buy a new round, up
  to the two-round cap.
- A rubric loosened when notes are merged at the next goal: once
  `goal-judge-history.tsv` holds a verdict for that judge under another
  rubric, the new `Rubric <sha>:` line must cite one of those scored states,
  wherever it sits in the file. Check its reason against the evidence.
- Earlier unofficial runs and focused re-judges stay scoped to their goal
  command. Full panels with the same contract hash use the shared cap.
- Files a judge leaves in the judged paths (test output, coverage, logs that
  are not gitignored) change the state token, so its verdict goes stale and
  the next round uses one of the two. Gitignore such output first.
- A `Goal (verbatim)` or `Owner (verbatim)` contract line skips the steering
  check only when its text is in the hook-written `<session>.owner.md`.
- Edits to the installed hook files would fake any verdict.

## Measure the effect

Outcome per goal: the hook's last decision in each real goal session.
Rows for sessions with no goal ("no active goal contract") and test fixtures
(short ids; only UUID session ids count) are left out, so each counted
session is one goal:

```bash
jq -r 'select(.hookId=="goal-judges-before-stop" and ((.sessionId // "") | test("^[0-9a-f]{8}-[0-9a-f]{4}-"))
    and ((.reason // "") | test("no active goal contract") | not))
  | [.sessionId, .decision, .reason] | @tsv' ~/.cache/agentbrew/hook-decisions*.jsonl |
  awk -F'\t' '{last[$1]=$2" "$3; if ($2=="block") bl[$1]=1} END{for (s in last) { n++; r=last[s];
    if (r ~ /judge consensus/) c++; else if (r ~ /gave up/) g++; else if (r ~ /bypass/) b++; else o++
    if (bl[s] && r ~ /gave up|not met/) f++ }
    printf "goals %d: consensus %d, gave up %d, met by bypass %d, other %d, blocked then not met %d\n", n, c, g, b, o, f}'
```

"Met by bypass" counts goals that ended met without a consensus; the target
is 0. "Blocked then not met" is the false-block signal: goals the hook held
that then ended below the bar. A high count there means the judges or the
procedure are too strict for real work; review those sessions before you
change the bar. Rows logged before 2026-11-22 predate the test-log isolation
and may hold fixture sessions.

Judging rounds per goal (the owner's metric: reach the bar in 1 or 2
rounds): the number of judged states per session in the hook's history.

```bash
awk -F'\t' '{s[$3 FS $6]=1} END {for (k in s) {split(k, a, FS); n[a[1]]++} for (i in n) print i, n[i], "rounds"}' \
  ~/.cache/agentbrew/run-goal/goal-judge-history.tsv | sort
```

It prints one line per session: the session id and its rounds per goal.
A session that ran two goals shows their sum.

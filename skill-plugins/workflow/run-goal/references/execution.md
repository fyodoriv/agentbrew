# Execution practices

Loaded from Phase 4 and Phase 5 of `SKILL.md`. Each bullet comes from a run
that failed without it.

Contents: During execution · Skill discovery and command identity · Gate exit status · Pre-existing failures · Metrics and stale gates · Mid-goal changes

## During execution

- A goal with more than five requirements gets a traceability test: one
  entry per requirement, mapped to the files and tests that meet it. It fails
  when a mapped path is missing, and it is the coverage metric in the contract.
- Start a test run that can take longer than 10 minutes in the background from the first try.
- After a killed browser run, look for a headless Chrome with a temporary
  Playwright profile and parent process 1, also when its worktree still exists.
  Stop only one that your own run started.
- When you test the owner's command, run it word for word, on made-up data in
  the shape of the owner's current version, not a close copy of the command.
- Never end a turn waiting with nothing armed to wake you (a usage-limit
  window, an agent, a build). Arm a background watchdog first: an until-loop
  on the expected output files with a hard cap (30 min). Give every
  background agent a time box and tell it to write each result file as soon
  as it is done.
- **Outside Orca or opted out:** a watchdog that times out with few files
  means a stalled agent: stop it, keep what it wrote, and relaunch smaller.
- **Orca route:** a watchdog timeout is not proof of a stall.
  Read the dispatch with `worker-show` first and act only on its verified
  state; never stop, restart, or relaunch a worker Orca still shows as running
  ([orca-workers.md](orca-workers.md), Liveness, restarts, and other repos).
- **Outside Orca or opted out:** a subagent that stops on a usage limit keeps its work. After the reset,
  resume it with `SendMessage`; do not redo its work or start a new agent.
- Research subagents use web fetch and search only, never browser tools: a
  browser call can hang for hours. Give each fact two fetch attempts, then
  keep it marked unverified with the reason, and save after each file.
- A price page that fetches as only a title renders in a browser: open it
  there yourself before you write "not verified".
- Probe a live tool (Slack, Jira, a browser form) only on a throwaway
  target you own, such as your own self-DM, never on the deliverable. One
  probe saved a "test" draft in a team thread; another attached `t.txt` to
  the real draft.
- While you iterate, run only the related test files. Run the full suite
  once, right before each commit. Run mutation checks as one parallel batch,
  not one by one.
- Before the first e2e run, read its global setup and teardown and its
  web-server config. A delete under the real data folder, or a test server on
  the user's dev-server ports (`reuseExistingServer`), means isolate first: own
  ports, own data dir set by env, and the reset inside the server start
  command (Playwright starts `webServer` before `globalSetup`). One first e2e
  run deleted the live app's real database.
- Before you trust a loop's pass count, read one run's result line. In zsh,
  `"$T[0]"` is a subscript and expands to empty (indexes start at 1), so pytest
  got no path: a 20-run loop of one test ran the whole suite. Nor does zsh
  split `$files`: use `xargs < listfile`.
- When a task's measurement names one object (a fixture, a generated file) and
  your run makes a new one, say so and measure the new one too. A rerun made a
  new output that the re-applied fix did not cover.
- Never start a second full run of a command while an earlier run still holds
  its shared lock. Prove the fix on one phase's real command, or wait for the
  earlier run to exit. One overlapping setup rerun timed out in its apply
  phase and replaced a good result.
- Right before each commit, re-check the current branch and stage exact file
  paths, never a folder. Another session can switch a shared checkout
  mid-run, and a folder add sweeps in its untracked files.
- For a scripted multi-line edit, require one exact whole-line anchor.
  Before running tests, read the full `git diff` for each changed file and
  compare it with the intended edit. Use `git diff --stat` to spot scope
  changes. Restore unintended changes before testing.
- For a writer under the home directory, ask the reviewer to check links at
  the target and in its parent path, a directory or named pipe at the target,
  and unset `HOME`. A new-file writer must publish without replacing a
  destination that appears after validation. Check that status reads only a
  verified regular file and returns promptly for a named pipe.
- Never end a turn only to wait for a background agent. Do independent work,
  or read the code yourself, while it runs.
- Verify every subagent claim you put in a deliverable. Check high-severity
  claims in the code, and drop any claim that fails the check. A "green" PR
  counts after `gh pr view <n> --json isDraft,mergeable,statusCheckRollup`.
- With several worker sessions, supervise from a higher effort than theirs:
  one pass over all of them about every 15 minutes and after each report,
  on the waits you already use. Start no new background program. Nudge one
  that is silent for 10 minutes with work left, with its next step, unless it
  holds an accepted live wait. It is done when its work ships and is verified,
  or only other people can move it and a real watch is armed. Clear a session
  cap that blocks a needed worker by a safe workaround.
- Before you change a ticket's status, read the owner's latest comments. A
  status they set with a reason beats "open PR means In Progress": keep and ask.
- After a create, read every field back with a new read: the create response
  can show a value that never saved.
- When two rules block one wrap-up step, name both rules and ask the user once.
- When two subagents or docs contradict each other, settle it from the
  primary source (code at a SHA, the tracker record). List the losing docs
  as stale findings in the deliverable.
- A gate you write yourself is unproven: plant one violation per rule, see it
  fail. A "flaky" step: run it alone and check its CPU time against its limit.
  A new gate that measures time: before you merge it, count its false alarms
  on the path where it will really run (inside the full gate, on a loaded
  machine), not only in a quiet or exclusive slot. One gate had 0 false
  alarms in 5 quiet runs and 2 in 20 on the real path.
- Log each non-obvious decision in one line: what you chose, and why.
- **Outside Orca or opted out:** parallel workers (subagents): give them one shared brief file with the
  delivery rules, unique log names (`$TMPDIR` is shared), and the exact base
  commit (`git rev-parse HEAD` at spawn) with "do not move the base". Keep
  within the user's parallel cap. The cap also counts the review subagent each
  worker spawns before merge: run at most the cap minus one workers, or every
  review spawn is refused and no PR can merge. Watch them for stalls with
  `scripts/stalled-agents.py` (parallel-workers reference). On one machine, the brief also holds the
  heavy-run queue rule from the reference below. When a worker reports, check
  its claims yourself (re-run its metric, look at side effects such as
  LaunchAgents it touched), and stop any background job it left running in
  a removed worktree.
- Running parallel workers or workflows (worktrees, a merge queue, a watch
  loop): read [references/parallel-workers.md](references/parallel-workers.md)
  first. It covers the base commit, the heavy-run queue, messages to running
  agents, session-owned files, merges, stacked PRs, and watch pollers.
- When a session restarts, check which workers and scheduled jobs still
  exist. Resume only missing owned work. For an explicitly requested
  recurring job, check its schedule before restoring it. Verify the worker
  state and that exactly one schedule exists after recovery. A handoff record
  can complete the escalation step when it identifies the owner and the
  observed ask. Keep the outside result open until the source confirms it.
- A scheduled or recurring job that runs a repo's code builds from its own
  clean worktree of the default branch (`git worktree add --detach <state
  dir> origin/main`, refreshed each run), never from the user's main
  checkout: another session can leave that checkout mid-merge or on an old
  commit, and the job then runs stale or broken code. Point the job's data
  root at the main checkout with an env var, and prove it by running the
  job's commands from that worktree once.
- When something pops up on the user's screen (a dialog, a window) and you
  trace which process started it, log the process and its parent chain.
  Never kill processes that you or your workers did not start. Killing them
  broke another session's test run and this run's own gate.
- **Outside Orca or opted out:** a sandboxed Monitor may not see other
  processes: check a worker's pid with the sandbox off before you restart it.
- **Orca route:** a missing pid is not proof of a stall.
  Read the dispatch with `worker-show` first and act only on its verified
  state; never stop, restart, or relaunch a worker Orca still shows as running
  ([orca-workers.md](orca-workers.md), Liveness, restarts, and other repos).
- A risky mode that breaks the user's own limit is removed, not patched,
  with a test that it stays gone.
- After a session restart (`/goal continue …`, or workers reported as
  stopped): re-measure from `origin` first, then list every worktree with
  its commits ahead, uncommitted files, and push state. Never assume a
  stopped worker's PR landed. **Outside Orca or opted out:** resume each
  stopped worker with its saved context (`SendMessage` to its id) and give
  it that state. On the Orca route, read each dispatch with `worker-show`
  and follow the Orca escalation; never retry on `unverifiable` liveness
  ([orca-workers.md](orca-workers.md), Liveness, restarts, and other repos).
- After a usage-limit gap, check that each step produced its output, not
  only that it exited 0. A judge step that scored 0 items failed; rerun
  only that step.
- Before you build a task from a queue, search git history for its ID and
  files. A task that already shipped gets its stale block closed with fresh
  evidence, not a second implementation.
- A re-issued `/goal` (for example "continue previous goal") resets the
  contract file, and the edit hook blocks every write until it is saved again.
  Re-print the prior contract in chat (same scope, plus a progress line and
  any criteria added mid-goal), save it, then continue. When workers run,
  save it before any other step: until then the hook blocks their edits too. Do not start a new
  intake or question round for the same goal.
- When you read a third-party app's logs or config for secrets (tokens,
  keys), never print a value, even through a redaction filter. Count or
  test the values in a script that prints only pass/fail. A filter that
  hid strings of 20+ characters leaked 16-character lamp tokens.
  Never trace a script that reads a secret (`bash -x`, `set -x`): the trace
  prints the line that loads the key, and a later `grep -v` missed it and
  leaked a PostHog key. Pipe the key straight into its consumer
  (`security ... -w | sed 's/^/Authorization: Bearer /' | curl -H @-`),
  never into a variable; the opt-in `no-shell-xtrace` hook blocks tracing.
- Facts from the web (company processes, API terms, research claims): give
  a research subagent a written file to fill, a rule to open every URL it
  cites, and an "omit what you cannot verify" rule. Run it in parallel with
  the code. Then add a gate step that fails when a claim has no source, so
  later edits cannot drop them.
- A deployed site behind a sign-in (Cloudflare Access, SSO) is still checkable:
  run the same server code locally over the published data, and measure there.
  A test that sets a data-dir variable from `mktemp` must check that `mktemp`
  worked; an empty variable falls back to the real data folder.
- When a goal makes data more durable or more shareable (console to file,
  local to shared store, private to public doc), first list every existing
  writer into that sink. Check each for user text (error messages, request
  bodies, file names) before docs ask anyone to share it, and log errors by
  name or code. One run piped the console to a log that a bug template asked
  users to post, and the old handler logged `err.stack` with request text.
- The pre-merge review prompt asks about every value a user can type or
  import that reaches an external sink (analytics, logs, a shared store).
  A green suite missed a slugified free-text field sent to analytics.
- When a goal keeps source data word for word, store what a tool wrote to
  disk (a saved tool-result file, a CLI's stdout) or the tool's reply copied
  without changes. Never summarize while copying. Give the store a way to
  replace a bad copy, and name the rows copied by hand in the report.

- **Outside judge out of quota:** when the outside judge tool stops (usage limit, sign-in), use another fresh-context reviewer for the same diff. Do not skip the review and do not grade the work yourself. One run's second reviewer found 3 blockers in a script whose own tests and full gate were green.
- **Recount before a cutover:** right before a one-way write that copies a live list (issues, PRs, tasks), count the source again and compare it with your export. In one run 2 new issues arrived between the export and the cutover; the recount caught them and the numbering map was rebuilt.
- **Setup in a scratch copy can move a machine-wide pointer:** a repo's setup script may rewrite a launcher, a symlink or a registration that the whole machine uses. Before you run setup in a scratch clone, read what it writes outside the clone. After it, re-read where the live command points (its `where` or `which` output) and repair it. In one run a scratch-clone setup repointed the app's launcher, so the live command used an empty data folder for a day.
- **Old work folders before a removal:** when uncommitted work must go, save it first (a patch and an archive of untracked files, plus any ignored folder its tests need), then compare it with the current main item by item. A larger file on main is not proof that the old work landed. Turn what did not land into a task that describes the work, because the saved copy is local.

For a checkout migration, read the refs just before and after the script.
Stop on unexplained ref movement. Compare the parked refs and verified
bundle with the intake list. If a
scheduled job moved a ref, preserve its old tip from the reflog. Verify
that a recovery bundle contains that tip before continuing.

## Skill discovery and command identity

After an install or refresh can change relevant skills, use only operations
actually exposed to the executing host. Read its current-session discovery,
then inspect the exact skill identity and source. Reconsider original conditional
steps; when availability is evidenced, load the required skill and invoke it
once, then verify its matching result. Repeated discovery does not repeat the
invocation or installation side effect.

Disk presence is not current-session discovery or invocation proof. If discovery
or invocation is unavailable, keep the original criterion unverified and continue
independent authorized work. Never invent a refresh/list API or completion
acknowledgment. Do not create another session, edit native host storage or change
account syncing/privacy to bypass that gap.

For an intended slash command, compare matching live skills and commands.
`agentbrew commands list --json` identifies the exact winning source and expected
target readiness; it does not prove the requested current-session invocation.
After sync, read the exact installed command file before claiming installation.
If it is missing and the command comes from a plugin copy, refresh that copy,
rerun sync, and check the installed path again.
Record evidenced collisions or unknown precedence in Assumptions and Risks.
Claude skill precedence is host-specific; do not apply it to Codex or cloud hosts.
Use a real supported route or an authorized source correction, then verify the
requested identity with invocation readback. With no supported route or correction
authority, keep that criterion unverified. Do not delete or rename an owner's
skill, invent a qualified legacy-command name or treat a ready flag as completion.

Keep a literal CLI request's argv unchanged. A matching basename does not justify
blocking that CLI or asking a name-only question. A matching skill does not turn
it into a slash request.

## Gate exit status

Read the gate's own exit status, not a line that a wrapper printed. In
`gate; echo "exit $?"` run in the background, the background task reports
the `echo`, which always succeeds. Use `gate; rc=$?` and print `$rc`
(`status` is read-only in zsh), or read the failure lines in the log, before you trust "passed".
A pipe hides the status too: after `gate | tail -20`, `$?` is the status of
`tail`. Never pipe the gate's own output (`gate | tail`, `gate | tee`) when
its status decides the commit. Run the gate into a log, read `$rc`, and
commit and push only when it is 0:
`log="$(mktemp "${TMPDIR:-/tmp}/gate-<name>.XXXXXX")"; gate > "$log" 2>&1; rc=$?; tail -20 "$log"; echo "gate rc=$rc"; [ "$rc" -eq 0 ] && git commit … && git push`.
When the gate fails, the whole line also exits 1, so a background task reports the failure.
One run piped a failing suite into `tail`, and its commit and push still ran.
A subshell hides it the same way: `( gate > "$log"; echo "rc=$?"; tail "$log" ) && git push` pushes after a failed gate, because the subshell ends with `tail`. Keep `rc` outside the subshell and test it.
Stage the intended paths first. Run the [documented leak check](../../../../docs/editing-rules.md#leak-check)
with `--cached` in place of `origin/main` to scan the staged diff. Commit only
when the check exits successfully and prints `0`. A failed diff or scan
exits with no count. A positive count blocks the commit.

A changed-files gate on a committed branch can run no tests and still exit 0: read
the count of tests run before you quote a pass.
In a merge script, test each check with `if`: `set -e` ignores a failed
command before `&&` or `||`.

## Served output

A criterion for a live hook, rule, or plugin stays open until you verify
the installed copy. Record each required operator-only step in the goal
contract as soon as you know it applies.

For a plugin hook, check that each matcher in `hooks.json` has a manifest
capability before release. After approval and install, read back the
installed version, hook files, and registration and exercise the installed hook.
Keep an operator-only capability prompt open until the operator acts.
Put the action only the operator can take under `Needed from you`.
Give the exact update command and the reason only the operator can run it.
When the host can open a terminal for the operator, open it there with that
command and leave the prompt to the operator.

For a managed-source deployment, retain each strict readback failure and its
actual exit. If the source advanced, do not reset it or call the original
exact-revision check successful. Under the existing source lease, record the
expected revision, actual source revision and pin separately; check source and
pin agreement. For an advance, verify that expected is an ancestor of actual;
inspect the complete intervening delta. Compare installed bytes with source
hashes for every delivered path, and record the scope and qualification of
intervening changes. A descendant alone does not prove installed content or
the whole artifact. Report exact-revision delivery and inspected
content-provenance delivery separately. A backward or divergent revision, pin disagreement or
missing evidence remains unverified for investigation. Never silently accept
an arbitrary descendant, suppress a failure or move a source or pin backward.

When the goal is about what users see (a feed, a page, a report), measure the
served output after the deploy, not only the pipeline's output.

- First find which branch and checkout the deploy job builds from. A merge to
  main may never reach it, for example when a sync job deploys whatever branch
  the main checkout is on. Put the fix on that path without dropping that
  branch's own unshipped commits (cherry-pick, not a branch switch).
- Before you send a hosted test build to a judge, read its release or build
  record and match the recorded commit to the current PR head or other exact
  revision in the goal contract. Give the judge both IDs. Keep an old or
  unmapped build out of the review and obtain the current build first.
- A deploy-status line that says "in sync" is a claim. During a canary, read
  the rollout's stable and current pod hashes. Prove a live change only after
  they match.
- Then fetch the served output and read every entry for wrong content.
  In one run, the plan audit was 100%, but the live calendar feed still had old
  entries with wrong end times, from a path the audit never read.
- If a cached response could hide a failure, retest the same served path with
  a proven cache miss. Record the cache status or matching origin receipt,
  serving revision, and test result. If you cannot prove a miss, leave that
  check unverified. If the fresh result fails, leave the criterion open and
  record the cause only when you can verify it. Keep release status and
  approval fields tied to their own evidence.
- When a dashboard or report must show current data, register the freshness
  window and identify the live query or scheduled refresh that feeds it.
  Verify the mechanism ran for the data viewers see. Read the deployed panel
  values and record both the read time and the data's as-of time. Keep data
  delivery open if the mechanism is missing or the data is stale.
- For a dashboard or report goal, include a done-criterion that compares at
  least the headline numbers with source-of-truth data: raw events, the source
  channel, or the database. Use the same time window, filters, and counting unit.
  Keep query and filter checks, but "every query runs" is not a correctness check.
  Have an independent judge trace mismatches to source records. If source access
  or required fields are missing, keep the criterion unverified and name the gap.
  Do not invent requester names or change source data to make the totals agree.
  If a green PR lists an unchecked live query, keep that check open and hold
  the review request. Verify which environment contains the target data. Run the
  current query read-only there, with approved access, and compare its rows
  with the source for the same scope. Treat dropped eligible rows as a
  defect. Record the environment and result. A passing test-environment
  query cannot cover an unchecked target environment.
- A self-built judge needs calibration first. Fix its false failures and call them
  judge bugs, not product wins. Then have a grader that did not write the code
  check a sample against the source.

## Screenshot proof

- Take the before and after shots before the merge, except where the repo's
  proof comes from the deployed site after the merge. Check that each shows the
  intended view: a shot of the wrong view looks like proof until you read it.
- In each before and after page, read the loaded build of the changed part.
  Use its version shown by the app or its versioned asset. Use a page-level
  version only when it identifies that part. Match the build to the release
  record and put its ID next to the screenshot.
  Keep a missing or mismatched build unverified. A requested override alone
  does not identify the loaded build.
- Write each capture to a new file. If the browser, capture, or write fails,
  mark that capture incomplete. Open the new file before citing it.
- Capture the changed state at its trigger or at an explicit page checkpoint.
  Save the visible state label with the image. For an automatic flow, start
  the capture when the state appears. If it already advanced, repeat the
  trigger and capture the intended state.

## Pre-existing failures

Before you call a failure "pre-existing", run the same test files with the
same flags on the unchanged base (a detached worktree) and compare the two
failure lists. Only a failure on both lists is pre-existing. A saved "base is
green" result from a quieter hour is not the same conditions: when your gate
fails only on timeouts in code you did not touch, rerun the base's full gate
now, back to back with yours, and compare (a cached green main failed 9 of the
same timeouts on a fresh run under the same load). A wait loop on
a background job must run outside the agent sandbox: `pgrep` and `ps` fail
inside it, so the loop exits at once and looks finished.

When a test fails the gate without your diff, stop retrying: a pass on a
blind rerun proves nothing. Find its root cause and fix it in its own small
PR. Then merge the fix branch into the waiting branch, prove both with one
full gate on that combined tree, and merge the fix PR first.

## Metrics and stale gates

A metric is code too. Before you trust a new counter's numbers or merge
the PR that adds it, give its diff and the metric's definition to a
fresh-context reviewer. One review of a `/work` run counter found 4 real
bugs: a stats call counted as a run, no split at an idle gap, a
lower-middle median, and every Artifact call counted as a publish.

A gate you started before your last edit tests old code. Stop it and
start it again after the edits; never report its result for the new code.

- A gate that fetches a package manager (corepack) fails on DNS in the
  sandbox. Rerun the repo's own gate outside the sandbox, and expect
  `heavy-run` queues of 15 or more jobs.
- Never bypass `heavy-run`, even when the user permits it. A permitted
  bypass (a gate under `nice -n 15` beside a `dotfiles apply`) froze the
  Mac on 2026-11-15, and the user had to force it off. While the queue
  waits (for example for a real-time app), push the branch for hosted CI,
  run only single-file checks directly, and say which steps wait.
- Before `git commit` or `git push`, locate its hook with
  `git rev-parse --git-path hooks/pre-commit` or
  `git rev-parse --git-path hooks/pre-push`. Follow any launcher, such as
  Husky, to the script it runs. If the hook starts heavy work with no
  queue and local testing is allowed, run `heavy-run git commit …` or
  `heavy-run git push …` from that checkout. If all heavy work queues, use the
  usual Git command. If heavy steps mix queued and unqueued work, or the
  hook would start a local heavy suite in a hosted-only repo, stop before the
  Git command and use the supported delivery path. Keep the hook enabled.
  Report the blocker if the repo has no supported path.
- `git symbolic-ref HEAD refs/heads/NEW` leaves an unborn branch, so every
  file shows as staged. Follow it with `git reset --soft <base>`.
- Fetch the base branch and diff it against your start point before the
  first edit and again before the PR. One goal built a Python and Rust
  pair while main deleted the Python half; the PR could not merge.
- Format only changed files. Use `rustfmt --edition EDITION --config skip_children=true FILE.rs`
  with the crate edition, or `ruff format FILE` for Python. Cargo fmt can
  traverse the crate and miss modules declared by macros. Leave hosted-only
  tests and Clippy to CI. Where allowed, queue local Cargo checks through
  `heavy-run` even for one test.
- Write logs to the session scratchpad or a `mktemp` name, never a fixed
  `$TMPDIR` name: another session overwrote a shared `$TMPDIR/gate.log` and
  its failure looked like ours; a fixed `$TMPDIR/dry.txt` once showed another
  app's private data in the transcript.
- Clean up your own disk use. Keep goal scratch under
  `~/.local/state/<repo>-goal-YYYY-MM-DD/` or a `mktemp` folder, and delete
  its build output (`node_modules`, `target`, `.venv`) and finished
  checkouts before the final report. Goal runs once left 40 GB of copies
  and Rust targets there and filled the disk; dotfiles'
  `agent-scratch-prune` is only the backstop.
- Before a long recorded step that a later source edit makes stale (a golden
  re-record, a snapshot rebuild), run the repo's fast registry and lint
  tests: the command-to-story map, per-file test targets, doc word lints.
  One goal found three such misses only in the gate after a 40-minute
  re-record, and the fix forced a second re-record.
- Append a new row to an ordered golden list; inserting one mid-file
  renumbered every golden after it.
- A retro skill update covered by a standing approval is done in this
  session (worktree, PR, merge), not filed as a task. A memory saying the
  sandbox blocks the repo is a claim. Try permitted writes first. For a rule or guard refusal, follow [Forbidden writes](external-waits.md#forbidden-writes).

## Outgoing message scope

Send only when the governing rules allow it. Approval covers only the
message, recipients, and destination the user named. Follow-ups, nudges, and
pings need their own approval. A retry never expands that scope. If a retry
follows an uncertain send result, verify what happened before attempting
the same send again. If delivery is still unknown, keep the retry pending.
If a sent message needs a correction, leave the sent message as it is and
write a new draft for the user to review.
When the user says a step is done (a draft sent), confirm it with a live read
and do not ask again. A review a peer session took over is theirs: send your
evidence and stop editing.

## Mid-goal changes

- The user can set the same goal again mid-run, often with a question
  added ("how much of that is done?"). The hook then starts fresh: the
  contract file and the retro file are gone, and edits are blocked again.
  Do not restart intake or the question round. Find the last saved
  contract in the transcript, add the owner's answers and the new words to
  it, print it, and save it. Then answer the question in the plan
  Artifact (a short "How much is done" section with live PR and check
  states), and continue from the open step.
- A new request from the user mid-goal joins the goal: add it to the
  contract file as a done-criterion, say so in one line, and deliver it in
  this run. A request to drop something works the same way: mark the
  criterion dropped in the contract file, shrink the metric's denominator,
  and stop all work on it.
  A request to remove something also gets a guard test that fails if it
  comes back (code, config and docs). Do not start a separate session for it unless the user asks.
  Apply a new mid-goal rule to earlier work where the governing rules
  permit edits. For sent messages, follow [Outgoing message scope](#outgoing-message-scope).
- Your own measurement can disprove a suggestion you adopted in the
  contract (a what-if model shows it costs more). First check the model
  against a figure the app or tool itself prints. Then mark the suggestion
  dropped in the contract file with the measured cost, and change the plan.
  If a judge or grader saw the old inputs, keep its verdict as given. Next
  to it, name each input that changed since, and say whether the change
  alters the pick.
- A mid-goal answer can change a default the run already used (the
  recommended option of an unanswered question, or an **Assumptions**
  line). Record the answer in the contract file in place of the default,
  and fix any done-criterion or metric built on it. In the same pass,
  update every artifact built on that default: tickets, doc sections,
  drafts, and code. Park an edit that needs fresh approval, as the
  fresh-approval bullet in `SKILL.md` Phase 4 says. Print the goal check line again for
  each criterion the answer touches, with each updated artifact's link or
  path as its evidence. For a criterion with a parked edit, print it as
  `Goal check 2/4 ⏸ <criterion> — parked: <edit>`, then the links of the
  artifacts already updated. It is not done until the edit lands. One run
  filed tickets from its defaults, and then a mid-goal
  answer changed one of those defaults, so the tickets built on it no
  longer matched the answer.
  After the edit, search the contract file for the old value and change
  every line that still holds it: Metric, Success and Pivot often repeat a
  target. One run noted "target moves from 22 to 24 weeks" in a new
  section while its Metric and Success lines still said 22.
  Bind metric changes with [external-waits.md](external-waits.md): preserve
  the window, denominator, unit, comparator and threshold; print the revised
  criterion for the checker. Native condition synchronization needs a supported
  accepted operation and readback. Otherwise report that binding unverified.

## Hardware, connectors and demo video

- Hardware goal: probe the transport (BLE, classic, USB) and the device's real
  ID (vendor/product ID, the user's own name for it) before you pick a tool,
  for example `system_profiler SPBluetoothDataType`. Match by ID.
- A dashboard setting often has an API path too. Before you ask for a
  browser sign-in, list the credential names (never values) in the repo's
  `.env` and the CLI's token scopes, then verify a likely token read-only.
  A dashboard login can fail its bot check in an agent browser, and you may
  not solve it. Write by API, then read the value back.
- A connector reconnect runs at turn end. Re-check its status next turn before
  you call it fixed.
- Live browser probe: a 200 from the CDP `/json/version` endpoint is not a
  probe. It only proves the debug port answers. Load one small static URL in
  a tab and run one `Runtime.evaluate` on it, each with a 15 s timeout.
  - If the load hangs, list the browser's child processes
    (`pgrep -lf -P <browser pid>`). With no
    `--utility-sub-type=network.mojom.NetworkService` helper, the browser has
    no network. Record "browser needs restart and a new sign-in" as a human
    step at once, keep the criterion unverified, and stop retrying.
  - Open new tabs with `Target.createTarget {background: true}` over the
    browser socket, not a Playwright `newPage()` in a short-lived script. When
    that script dies, its tab stays paused for good.
  - One goal trusted `/json/version` and spent many tool calls on a browser
    whose every page load hung, even for a static JSON file.
- A research row that says a tool is "in use" or "verified" quotes a
  command from this session and its output, such as `<tool> --version`.
  Memory or a config file that mentions the tool is not proof: one plan
  marked mise "in use" and "Keep", and `mise --version` printed
  `command not found`.
- A claim that a tool cannot do something ("cannot take a custom rule",
  "installs offline") is tested on that tool's released version before it
  goes in a plan, with a made-up fixture and a control. Two judges disproved
  "gitleaks cannot match a private pattern" in minutes with a custom rule.
- A research page with an older pass and a newer one gets one "current
  decisions" table that matches the plan, and the older verdicts are marked
  historical. Judges read every row as an instruction.
- Demo video: record the live, signed-in tab with CDP `Page.startScreencast`. A new
  `recordVideo` context loses the session.
- Turn on the app's live refresh first, or the video shows stale state.
- Frames arrive only when the page changes. Rebuild a fixed frame rate and cap
  idle gaps (about 1 s).
- Playwright's bundled ffmpeg has no `concat`/`image2` demuxer and no H.264.
  This works: `cat frames/*.jpg | ffmpeg -f image2pipe -framerate 5 -c:v mjpeg -i pipe:0 -c:v libvpx-vp9 -pix_fmt yuv420p out.webm`.
- Read a few frames from the output before you report the video done.

## Hosted checks

A check stuck at "scheduled" or "pending" can hide a failed build: read the
CI job itself, and rebuild it.

- Record the full required check list for the target branch. Use branch rules
  and workflow triggers as the source. The last merged pull request on that
  branch can help identify check names. A watcher that sees only green checks
  can exit before a required check registers. Keep the merge open until each
  required check has registered and passed on the current head and the pull
  request is up to date with its base. Wait for the other reported checks too.
  A green local test does not clear a pending or failed hosted check. Stop your
  own watchers after you confirm the merge.
- Act on the first failed job, not the end of the run. When only the hosted
  run is left, do one step before the first stop: push the last edit and start
  `ci-watch-fail-fast.sh <run-id>` in the background from the edited
  worktree. Do not wait for a Stop hook to ask for that proof. Where the host
  resumes the chat when a background command ends, end the turn once the
  watcher has printed `Watch registered for <head>.` or has ended. Elsewhere, wait for
  it inside the turn ([host routes](external-waits.md#host-routes)). The
  watcher exits on the first failure and never cancels the run. Fix it, then run the same command with `--rest` to list
  every other failure, and fold them into one push
  ([external-waits.md](external-waits.md#act-on-the-first-failure)).
- `--rest` lists other failed jobs, not later steps. A job that runs an
  ordered step list stops at its first failed step, so every push can show
  one new failure. Read the step list in the repo's gate script. Before the
  first push, and again after a failure, run every step that the repo's rules
  allow on this machine (docs, inventories, lint, types, generated files),
  heavy ones through `heavy-run`. Read the code of the steps that must stay
  hosted. In one goal, 4 hosted runs of 25 to 49 minutes failed one after
  another before the pull request was green.
- A test that fails only on the clean runner has a hidden need: a tool, a
  shell, a config file, or another operating system.
- Read the job log first. `gh api repos/<o>/<r>/actions/jobs/<id>/logs`
  works while the run goes on.
- Rerun only the run of the PR's current head. Before `gh run rerun`, match the
  run's head SHA to the PR's head: rerunning an older head's run can make the
  workflow's concurrency group cancel the newer run. Its jobs then read
  `cancelled`, not failed; rerun them after that run completes.
- Update the PR body in its own call, before the merge call. A merge guard
  reads the live body before a chained `gh pr edit && gh pr merge` runs: one
  chained merge was blocked once.
- Reproduce it locally with `env -i` and a minimal `PATH` before a fix.
- The runner also adds things. Read each `env:` block of the workflow (file,
  job and step level) and set every variable in the local run, plus the
  runner's own `CI=true` and `GITHUB_ACTIONS=true`: one `DOTFILES_CI=1` there
  turned off the checks that some doctor tests assert. Use a clean git
  config too (`GIT_CONFIG_GLOBAL=<file with only a name and an email>`,
  `GIT_CONFIG_NOSYSTEM=1`): other tests needed `init.defaultBranch`.
- A blocker you handed to another session is still yours. When its next
  note brings no fix, tell that session you take the blocker back, then read
  the log and reproduce the failure yourself. Tell that session what you
  fixed, so it does not open a second fix.
- A job that fails before your tests start (a package install, a DNS error
  such as `Temporary failure resolving`) is a runner outage, not your change.
  The log proves it: quote the failing step and line. Start the failed job
  again once. If it fails the same way, do not keep waiting: in the same pull
  request, remove the need for the failing service (install the tool from
  its source repo, or add a second registry as a fallback), and say so in
  the body. One goal lost 90 minutes and five runs to a package-server DNS
  outage before two small workflow edits made both gates pass.
- A job that reads `cancelled` with no log ("log not found") never ran.
  Read its annotations (`gh api repos/<o>/<r>/check-runs/<job-id>/annotations`):
  "not acquired by Runner" means the runner pool was full. That is not a
  test result and not a pass. Rerun the failed jobs once and read the real
  result: one goal's rerun then found a true perf-gate failure.
- A green job is not proof that it made its outputs. Before you use a job's
  result, list every output it must make (an artifact, a record, a file).
  Check that each one exists, then read it. A missing output is a failure,
  even when the job is green. One measurement job passed while a step's
  records were missing: its script exited 1, and it built only one of the
  two programs that the step needed.
- A workflow step that pipes into `tee` hides the exit status of the
  command before the pipe. The default `bash -e` shell of GitHub Actions has
  no `pipefail`. Start such a step with `set -o pipefail`, or set
  `shell: bash` (GitHub then adds `-o pipefail`).
- A new part that a local health check covers (a hook the doctor scans, a
  file a lint rule reads) can pass CI and then fail that check after apply.
  Run the health check after apply, and add a CI test with the same rule in
  the fix, so the next new part fails on its pull request.
- A changed gate still has to pass: the merge waits for the green run of
  the edited workflow. An outage never permits a merge on a red check.
- Never push an empty commit to start a run again. Close and reopen the pull
  request, or push the real fix.
- A goal that moves agents onto hosted CI changes every agent entry point
  that still runs the local gate (a checkup, a grind loop). Each one reads
  the hosted runs for the exact tip commit of the default branch: an older
  green run never counts, and a pending run is pending, not a pass.
- Measure a CI speed criterion on the default branch's push run after the
  change merges, not only on the pull request's run. Quote both times.
- A variable that filters or shards the gate (a step list, a shard index)
  stops at the gate: unexport it, so a test that starts a nested gate runs
  that whole gate. One leaked step filter made unit tests fail only in CI.
- A test of one operating system's feature runs only there
  (`it.runIf(process.platform === "darwin")`). Never weaken its assertion.

## Review before the long cycle

- Finish a long random test before a judge reads its result; use a release
  build when a debug build hits the time limit.
- When one hosted cycle takes 20 minutes or more, start the fresh-context
  diff review before the first push, or with it. Put its fixes and the
  first CI fixes in one push. In one goal the review came after the push
  and its 10 fixes cost a second 30-minute cycle.
- The same holds for a local full gate: start the review in the same
  message as the first gate run, not after it passes. In one goal the
  review ran after a green gate and its 4 fixes cost a second full gate.
- For a new command that prints data about private records, tell the
  reviewer to list every field an agent can read and to name each one as
  an id, a count, or owner text. One such review found a reading's value
  and a success line printed to agents; the author's own check missed
  both.
- When one adapter serves several targets (banks, providers, sites),
  test each hazard (drift, signed out, pop-up) on every real target, not
  only on a fake one, before the first judge round. In one goal the
  hazards ran on a fake site only; a judge scored 6, and the per-target
  test then found a crash on 2 of 8 sites.
- Before a judge round or a CI wait, merge the base branch and check the
  PR is mergeable (`gh pr view N --json mergeable`). GitHub runs no CI on
  a conflicting PR. In one goal that wait looked like slow CI for 35
  minutes, and the late merge changed the judged state.
- Give each subagent its own scratch file names. One session subagent
  wrote its PR body to the lead's `pr-body.md` in the shared scratch
  folder and replaced it.
- Write a script file that holds git command text with the file tool, not
  a shell heredoc. A command-guard hook reads the heredoc text as the
  command and blocks it.

## Live UX review

When the goal changes the user interface, add a fresh UX reviewer to the
goal's judges. Apply **Independent live UX review** under **Browser and web
UI work** in the shared rules. Record the verdict, the deployment revision
or immutable build ID, the changed states, and their screenshots. Confirm
that the tested build contains the current change. If the build identity is
missing or mismatched, record UNVERIFIED.

Hold the review request and completion on FAIL, UNVERIFIED, or no verdict.
Keep the PR in draft when making it ready would ask for review. Fix the
failing states and get a fresh PASS on the latest change. Goals without a UI
change use their existing review steps.

## Required reviewer approvals

Keep a merge criterion open while a required approval is missing. Check the
current review requirement and name the pending reviewer or approval rule.
An independent agent review can find defects. The repository still needs
each required approval from an eligible reviewer. Use one quiet live wait
for that review during this run. Finish other authorized work while you wait,
and record the merge only after it happens.

## Proof inputs and decided measurements

- A criterion that promises "real data from this machine" needs inputs this
  machine may not have: a record file that only newer installs write, an
  account or cohort that is old enough, an event that only a fresh install
  sends. Check each input at intake, read-only, before you print the
  contract. For each proof, the contract says which kind it is: real data
  now, a fixture or scratch run, or real data after a named date or event.
  Never create the missing record or send invented events to fill a chart.
  Offer, as a suggestion, a measurement that every install can produce.
  One goal promised six dashboard tiles with real data; this machine had no
  install record and no install was 14 days old, so three tiles stayed empty.
- A goal that runs a saved plan (a reminder, a task, a checklist) inherits
  its premise: "switch back once the cap resets" assumes the rate is still
  worth it. Before you run the steps, re-check the premise in the provider's
  current terms or data, dated. When it no longer holds, close or rewrite
  the plan with the evidence; do not run the stale steps. One reminder said
  to move rent back to a card; its terms had cut rent to 1% three weeks
  earlier, so every step after "verify the reset" was obsolete.
- A measurement with a registered line stops when the verdict is decided.
  When the line is "0 false alarms" and one run is a false alarm, more runs
  cannot change the verdict. Stop it, report the partial counts as measured,
  and apply the registered pivot. This matters most in a shared queue: an
  exclusive timing run holds every other project's work behind it.

## Borrowed sessions and guards the gate skips

- Some proofs read a live store through a borrowed session: a signed-in
  browser tab, a connector, a token that expires. A long goal can lose that
  session before its end. Read each row back and quote it in the chat
  as soon as its data exists, with the time of the read. Probe the session
  again before the last criterion. When it is gone, try each allowed route
  once (another browser the rules allow, the store's own CLI). If none is
  signed in, the read is a human step: say which window to open or where to
  sign in, keep the criterion unverified, and finish every other part. Never
  present rows from an earlier read as the fresh final read, and never sign
  in with a password yourself. One goal left its dashboard read-back for the
  end; by then the browser extension had dropped, and two other browsers
  showed the login page.
- A send-versus-store proof (sent N events, the store holds N) needs a
  private id to scope the read: an install id, a user id, an account id.
  Never print that id in chat or put it in a query you quote. Scope the read
  with a subquery, for example `distinct_id IN (SELECT distinct_id FROM
  events WHERE event = '<the send event>' AND timestamp >= '<send time>')`.
  Then compare the count with the sender's own line, row by row, with
  timestamps. In one goal, a background send fired between the dry run and
  the real send. The first count showed 4 rows for a send of 3, and only the
  timestamps showed which row came from the other batch.
- A changed-files gate can skip the guards for the files you changed. Before
  you push a change to a task queue, an agent guide, or a rules file, find
  the repo tests that read that file: `rg -l "<file name>" tests src`. Then
  run them by name. They hold size budgets, allowed field values and
  required fields.
  Then merge the base branch and run them once more, because another
  session's push can break the same guard. In one goal the local gate passed
  three pushes that the hosted check then failed. The causes: an agent guide
  131 bytes over its budget, a task field outside the allowed list, and task
  fields nested one level too deep. Each miss cost a hosted round of 6 to 20
  minutes.
- When you stop a worker, its queued and running jobs stop with it. Before
  you stop one, list its jobs in the shared queue. After, start again each
  job you still need, in the background, or the branch waits on a job that
  no longer exists.

## Budget and scope checkpoint

Retain the original start, elapsed
time and known waits across resumes; report active time and waits separately
when known. Check progress at the user's budget and
after a correction that narrows the goal. At twice the budget, before more
discretionary work, report current evidence, unmet criteria and the shortest
safe path. Stop new benchmarks, prototypes and repeat reviews that are not
needed for an unmet criterion or a specific decision-critical uncertainty.
Continue required safety, acceptance and delivery checks,
and investigate failures. Proceed with already-authorized, read-only and
isolated diagnostic work without asking again. Gather the evidence needed to
choose a safe path before asking for a decision. For a failed live-data check,
first inspect the failed check and service using read-only tools. Do not ask
the user to choose a recovery path or interrupt writers before this diagnosis.
Do not copy live database files as a snapshot; use the database's supported
online backup. Do not repair, replay, restore, or replace live data until a
consistent recovery point and preservation of every concurrent write through
cutover are proven.
Timestamps, assumed replay, or an old backup alone are not proof. If that proof
is absent, stop at read-only diagnosis; do not propose a speculative recovery.
Do not treat a healthy long task as blocked or override an explicit deadline.

## History cuts

A goal that publishes a repo from one fresh root commit (the old history stays private):

- Before the cut, list open PRs and linked sessions on the repo. Tell each to
  stop merging into the old history and to port later with
  `git rebase --onto <public>/main <old main tip> <branch>`.
- Build the root in a fresh clone, then drop its remote and every ref but
  `main`, expire the reflog and run `git gc --prune=now` before the history
  leak check. A clone keeps `origin/*` refs, so the check still reads the old
  history: one run reported 544 private-pattern hits on a 1-commit root.
- Push the root to the new repo while it is still private, then make it
  public only after the push allowlist and the history check pass.
- Keep the old-history remote out of `origin` until every side branch has
  moved: a guard that allows the public name also allows an old-history push.

## Live writes

- A write preview that grows between two runs with no new decision (24
  deletes, then 216) is a stop. Break it down per target, read-only, and
  compare it with an independent read-only check before any write. In one
  run the growth was a planner bug: the independent check found 7 missing
  rows, and the preview had planned 216 deletes to add them.
- A shared sheet or doc: save a snapshot first. The reality judge checks the
  exact text before the write, not after it. In one run, notes written first
  and judged later were all rewritten by the owner. Report that goal as
  `partly met`: a rewrite by the owner is guidance, not a judge verdict.

## Tooling updates

For `update-tooling`:

- Match each plugin overlay to a source checkout. Report missing checkouts and
  offer to clone them. A plugin cache does not count.
- Just before `dotfiles-sync`, check the applied checkout against its remote
  default branch, and include untracked files in the status.
- Skip the sync and report why if the checkout is dirty, off that branch or
  unverified. Preserve local work and continue independent checks.

---
name: run-goal
description: >
  Turn a goal the user sets into a measurable goal contract, ask at most one
  short round of questions, then work without interruptions until the goal is
  met (or hopelessly blocked), and finish with a review-ready report, a retro,
  and fixes for skills that caused or missed problems. Use this skill every time a goal
  is set: the user runs `/goal <condition>` (you see `<command-name>/goal` or
  "Goal set:" or a Stop hook goal condition), or says "work until done",
  "don't stop until", "keep going until", or "here is your goal". Use it even
  when the goal looks simple. Don't use it for `/goal clear` or a bare `/goal`
  status check, or for a one-command question.
---

# Run a goal

A goal is an end state, not an activity. This skill turns the user's words
into an end state that you and the goal checker can both verify. Then it keeps
you working until that end state is true.

## Quick start

Install once: `agentbrew install run-goal`. Then type a goal in Claude Code:

```
/goal make the checkout tests in src/checkout stop flaking
/goal fix the sync bug where a missing commands dir fails, with a regression test, and ship it
/goal let users export their orders as CSV from the web app's orders page, with tests and docs, and ship it
```

The second example is a bug fix, the most common kind of goal: it names the
end state, asks for a failing test first, and approves the PR. The third is a
web app feature: what users can do, what comes with it (tests, docs), a PR.

What you will see:

1. The agent reads the repo and takes a baseline. It changes nothing yet.
2. It prints a goal contract: done-criteria, a metric, and a pivot.
3. It asks at most one round of questions. You can skip it.
4. It works alone and prints a `Goal check` line when a criterion changes.
5. It ends with a published Artifact report, a retro, and any needed skill fixes.

Tips: name an end state, not an activity. Add "and ship it" if a PR is approved. A filled-in example: [references/goal-contract.md](references/goal-contract.md). `/goal deliver` alone takes this session's work to merged, live, and proved, wherever you are: [shorthand goals](references/goal-intake.md#shorthand-goals).

## Order of work

Follow this order, even for a small goal:

1. Read only: look at the repo and take the baseline. No edits yet.
2. **Print the goal contract** (Phase 2) in the chat. This is your first
   real message. Do not call Edit, Write, or any other changing command
   before the contract is in the chat. In Claude Code with agentbrew, the
   `/goal` hook also names a contract file: save the contract there with
   the Write tool (that write is pre-approved and shows in the transcript),
   and say in one chat line that the contract is saved. The
   `goal-contract-before-edit` hook blocks other file edits until that file
   has the "Done when", "Metric", and "Pivot" sections.
   For a research or Q&A goal, print it as soon as the questions are known, before you gather evidence for any one answer.
3. Ask the one question round, or record your defaults (Phase 3).
4. Create a plan Artifact in the task outputs before execution. Update the same Artifact
   at every milestone; on resume, find and reuse it. A goal owns one Artifact per topic: search before you publish, and edit in place ([one artifact per topic](references/goal-report.md#one-artifact-per-topic)). Verify visibility and follow the private fallback in the [goal report](references/goal-report.md).
   At creation and each milestone, request an independent review using the
   [plan artifact judge](references/plan-artifact-judge.md); on resume, review the existing artifact and its identity before continuing.
5. Work, printing `Goal check` lines (Phase 4).
6. Verify with fresh evidence (Phase 5), then the retro, the final report, and the judges (Phase 6).

A small goal gets a short contract, not none. Without it, the goal checker cannot verify done and the user cannot review your plan.
**Research or choice goal** (pick between options, answer a question, no repo change): print a 3-line contract (`Done when:` the pick and why, `Metric:` sources checked per option, `Pivot:` a number that means "no clear winner", such as fewer than 4 of 5 picks with a page) plus `Judges:` and `Judged paths: <state dir>/<session id>.answer.md`; save it if the hook names a file. Check each option's own source page. Do this for backups too (the second choice for a day or slot). A source page shows one event or item, not a listing or search page. If a source shows a different date or fact than your input, flag it and file a task. Count one unit in the tally (one pick per day or option; count add-ons apart), and list every unchecked item as unread. Then answer in chat with the pick and one source link per claim. Save the same answer to the answer file, then judge it ([references/goal-judges.md](references/goal-judges.md)). Skip the plan Artifact, HTML report, and skill PR; keep a one-line retro.

## Why the transcript matters

Claude Code's native `/goal` evaluator reads the condition and conversation;
it cannot use tools. Native background shell/subagent work defers evaluation. Use the
[quiet-wait and metric-binding procedure](references/external-waits.md) for CI and user corrections.

So:

- Print evidence (command, exit code, key output quoted word for word, PR URL)
  per done-criterion. No evidence, or only a summary, reads as "not yet met".
- When you are hopelessly blocked, say so in plain words. The checker can then
  return "impossible" and release the session.

## Phase 1 — Intake (read only, a few minutes at most)

0. Errand goal (the owner acts now, for example "I am going to the store now"): show what they asked to see first, before intake; then write a short contract and do the rest.
1. Copy the raw goal text verbatim. You will compare against it at the end.
   Shape a long, dictated, or vague goal first: [references/goal-intake.md](references/goal-intake.md).
   A word that can name two deliverables is a question in the one round:
   "command" can mean a CLI command or an agent slash command. For an intended slash command, compare matching live skills and commands; record evidenced collisions or unknown precedence in Assumptions and Risks. Keep literal CLI requests unchanged. Follow the [identity procedure](references/execution.md#skill-discovery-and-command-identity).
2. Load the repo context: `AGENTS.md`/`CLAUDE.md`, the task backend, and the
   project-entry script if the repo has one. Add, claim, and close tasks only in that backend ([references/task-backend.md](references/task-backend.md)); for `github-issues`, never create or edit `TASKS.md`.
3. Search memory and mistake notes for the goal's topic, if a memory tool exists.
4. List the skills that look relevant. Load them when you reach their step, not
   all at once. After an install or refresh that can change relevant skills, read supported discovery again and reconsider original conditional steps with the [identity procedure](references/execution.md#skill-discovery-and-command-identity).
5. Find the measurement: an existing test, lint, script, counter, or query
   that can prove the end state. For a speed goal, time each part before
   you pick the lever: the lever a task names may not be where the time
   goes. Use `heavy-run --exclusive` before the first sample where available.
   Or wait for other heavy jobs. Use the same quiet conditions for both runs.
   If jobs overlap, discard an overlapping sample and repeat it. Then report both observed timings.
   A failed baseline run is the first finding, not a number: fix or
   report the cause before you compare. Read its log: an EPERM on a cache or
   a registry is the sandbox, so build once outside it, record the step, then
   compare. A strict score that fails on the unchanged base is pre-existing.
6. Spot human-only steps now: secrets, 2FA codes, payments, production
   deploys, and public or destructive actions that no rule approves. Each one
   goes into the contract. If someone is at the keyboard, ask about it in the
   question round. If not, schedule it last. See [ticket gate steps](references/goal-intake.md#ticket-gates-before-first-push) for fields to ask about.
   Before the first push, read the ticket's current status.
   Classify tasks by their Details (who must act), not only the Blocked flag.
   Probe the actual owner, writable source/config and valid submission route for each criterion before promising changes. Keep unknown ownership or route unverified; access alone is not change authority. Check each Git host: [host authentication intake](references/goal-intake.md#host-authentication-intake).
   Before a write to a live store (migration, sync, move), list the target
   read-only and compare it with the goal's stated state. A mismatch changes
   the plan, not the facts: 20 "unmoved" items were already in the list. A preview that grows with no new decision is a stop ([§ Live writes](references/execution.md#live-writes)).
   For `update-tooling`, match each plugin overlay to a source checkout.
   Report missing checkouts and offer to clone them. A plugin cache does
   not count. Just before `dotfiles-sync`, check the applied checkout
   against its remote default branch and include untracked files in status.
   Skip sync and report why if dirty, off that branch or unverified.
   Preserve local work and continue independent checks.
7. Check each tool path a criterion needs in its config, not its label (a Send
   needs a connector or token, a Save an endpoint; a scheduled job needs its own
   credential or connector, not a session-only one). Check it where its consumer
   runs: a GUI app reads the launchd env and PATH, not your shell; a needed app
   restart is a user step, not "met". To rate a tool, check it
   runs here and find its usage data; with none, rate only the design. Probe a live browser with one real page load and one `Runtime.evaluate`, not `/json/version` alone. [§ Probes](references/execution.md#hardware-connectors-and-demo-video). Before a criterion promises real data, check this machine holds each proof input: [§ Proof inputs](references/execution.md#proof-inputs-and-decided-measurements). For a proof read through a signed-in tab or connector, read it back as soon as the data exists: [§ Borrowed sessions](references/execution.md#borrowed-sessions-and-guards-the-gate-skips).
8. Look for the same work already in flight. In each repo the goal will
   change, list open PRs by any author (other sessions share the account),
   drafts included, and unmerged branches and worktrees (`wrap-up`'s
   `scripts/open-work.sh`, or `gh pr list --state open`). Continue a draft
   or branch that already does part of the goal, and say so in the
   contract. Work another session already shipped (recently merged PRs, linked sessions) is evidence, not a task. List PRs again (open, and merged since intake) right before you open your own: one duplicate came 20 minutes after intake.

## Phase 2 — Goal contract

Estimate the full goal before execution using [goal estimation](references/goal-estimation.md).
Write the contract in the chat before you change anything. Fill in the template in
[references/goal-contract.md](references/goal-contract.md). Short version:

- **Outcome**: one sentence. What is true when you are done?
- **Done when**: two to five checkable criteria. Each one names a command, a
  file, a URL, or a reviewable artifact. Read a check's code before you promise it passes ([reachable criteria](references/goal-contract.md#reachable-criteria)). Add `Judges: <id>, <id>, <id>` and `Judged paths:` lines ([goal judges](references/goal-judges.md) step 1).
  For delivery goals, list the durable local evidence report under `Judged paths:`.
- **Metric**: the primary number (Goal → Question → Metric), with its baseline,
  target, and the exact command that measures it. Add guard metrics that must
  not get worse (tests, lint, build).
- **Success / Pivot**: the keep threshold, and the threshold below which you
  change approach, not only retry.
- **Scope**: in scope, out of scope, and approvals already granted. Cite the
  source of each approval: a rule file line, the user's answer, or the goal
  text itself (a goal that names an action approves that action). An approval
  you cannot cite, such as "if the repo rules allow it", is not granted.
  When another team owns a required change, keep the original acceptance criteria blocked or unverified. Only explicit user approval may replace those criteria with a narrower goal.
  Name the owner, route and test path. An owner-ask draft or filed request is not evidence the original goal is complete; post only with authorization.
- **Budget**: retain elapsed time and known waits across resumes. At the budget,
  after a narrowing correction and at twice the budget, apply the [scope checkpoint](references/execution.md#budget-and-scope-checkpoint).
- **Assumptions and risks**: what you believe without proof.
- **Suggestions**: one to three ways to make the goal better. For example:
  split it, add a missing metric, reuse a tool, or take a cheaper path. Adopt one by default when it
  only reduces risk or scope creep; add it to Done when (judges never see an `(adopted)` marker).
- **Ambition pass** (shared-rules **## Ambition with models**): before you
  finish the Suggestions, check three axes and name the one you apply.
  **Altitude**: the goal beyond the goal ("keep the suite green", not "fix
  this test"). **Depth**: the rawest data, the expert's instruments, and a
  judge other than you. Use `python -X importtime` or `python -m cProfile`
  outside the timed samples. **Range**: one method from another field. Offer a
  bigger goal as a suggestion; never widen scope without the user's yes.

Take the baseline measurement now, while nothing has changed yet.
Pin it to a commit, and name its scope (if intake measured a wider set, name both scopes in the
contract). A missed research target is reported with the pivot; never rescales the target to pass.

## Phase 3 — One round of questions, only if needed

Ask only when the answer changes what you build, the way you measure it, or
whether an action is allowed. Never ask about something that the code, the
docs, memory, or a quick experiment can answer.

- One round only, three questions at most. Put your recommended option first.
- Give each question its full context. Say what the thing is in plain
  words, why it needs the user, what each option does, what changes for the
  user, and where to do it. Never ask about a hook, flag, file, domain term,
  or internal name without explaining it first; it wastes the round. The same
  holds for every later ask: the BLOCKED report and the final "Needed from you" line.
- Prefer the structured question tool when it exists (`AskUserQuestion` in Claude Code).
- Someone is at the keyboard when the structured question tool exists and
  nothing says the run is unattended. Then every assumption that changes
  what you build (which feature, which interface, which storage, what is in
  scope) is a question, not an **Assumptions** line. Keep only the
  assumptions that would not change the deliverable.
- Unattended run (`claude -p`, a scheduled worker, no question tool, or the
  prompt says nobody is around): ask nothing. Pick the recommended default
  and record it under **Assumptions**.
- When the user answers with a free-text message instead of the options,
  treat it as the answer. Add each new request in it as a done-criterion,
  and do not re-ask the questions it skipped.
- After a walkthrough, ask quiz readiness once: **Yes now / Later / Skip**.
  Use the structured question tool when available; honor a user who rejects it.
  Quiz delivery is separate from intake. On **Yes now**, ask one question at a
  time and grade it before the next. Use options and client-provided free text;
  do not add **Other** when the client supplies it.
- Preserve a pending question until answered. Stop re-fires do not authorize
  another question, chat re-ask, or waiting message. Do independent work or ready
  retro tasks. If only the human step remains, yield without re-asking.
  Never disable hooks or fake completion. Handed-off work, repeat re-fires: [§ Outside this goal](references/external-waits.md#outside-this-goal).
- Honor **Later / Skip**. An optional quiz is not a new mandatory criterion.
  Keep explicit understanding criteria unverified until answers are graded or
  the user revises the contract. Do not claim mastery or required quiz completion
  without evidence. Deliver independent work while answers are pending.
- After the answers, update the contract if needed, then say once:
  "Working autonomously until done or blocked."

## Phase 4 — Execute without interruptions

Work without routine check-ins. Answer a status nudge in one line, then continue actionable work in the same turn.
When only an external wait remains, [start or reuse a live watch](references/external-waits.md). Name the wait and task ID once. Never repeat a waiting sentence. If only a person can act, send the BLOCKED report once. A printed Goal check line is not completion; verify the original goal criteria with fresh evidence.

- **Clock-bound goals:** resolve the requested end time and timezone once,
  then schedule a one-shot trigger using the platform's supported scheduler.
  The trigger runs wrap-up, Phase 5 and Phase 6. Verify the saved trigger and
  record its id, local time, timezone and numeric `Clock wrap-up epoch: <unix>`
  on its own line in the contract. If no scheduler exists, report that limit;
  do not pretend a wakeup is armed. Name the trigger
  and time once. The draft retro may say
  `Goal result: in progress (clock goal, wrap-up at HH:MM)`; this defers the
  retro hook only before the numeric deadline. After the trigger fires or
  the deadline passes, finish verification and the final retro; never claim
  met early or spin on Stop retries. Keep working until the requested end.

- Keep a task list (`update_plan`, TodoWrite, or a list in chat), ordered by
  risk: unknowns first. Two apps joined: read [references/cross-app-poc.md](references/cross-app-poc.md).
- Work in small verified steps. Run the guard after each change that matters. Start background work only with a watch (`run_in_background: true`); a run is live only after a pid, lock or log line proves it.
- **Pick the route first** ([references/orca-workers.md](references/orca-workers.md)): inside Orca (`ORCA_AGENT_SESSION_ID` set, CLI runs, no opt-out), every goal uses Orca workers by default, and a serial non-code goal gets at least one Orca review worker. After 3 compactions, at 12 hours or more, on any route, hand off to a fresh chat ([Coordinator handoff](references/orca-workers.md#coordinator-handoff)).
- Then read [references/execution.md](references/execution.md) and follow every bullet of your route (on the Orca route, skip those marked "Outside Orca or opted out"): live-tool probes, test loops, commits, subagents, workers, restarts, secrets, web facts.
- A tool's "fixed" or "auto-fixed" line is a claim, not evidence. Check
  it with a fresh read-only run (for example the doctor without `--fix`).
  A check that "auto-fixes" on every run is a bug to find, not a pass:
  one doctor printed "fixed" on every run for a fix that only echoed a hint.
- Never write a result before it exists. A reviewer verdict, a check
  status, or a CI result is `pending` until the reviewer or check has run and
  you have read its output. Filling it in early is a false claim, even if you
  plan to run it next.
- When one part is blocked, park it with a note and continue with the other
  parts. For CI, use [quiet external waits](references/external-waits.md); come back on a verified event.
- A new request, a drop request, or an answer that changes a default
  mid-goal: follow "Mid-goal changes" in [references/execution.md](references/execution.md)
  (update the contract, every artifact built on the old default, and the
  goal check lines).
- Approvals the user already gave in this session, in standing rules, or in
  the contract cover their whole class of action. Do not ask again. For an outgoing message, follow [Outgoing message scope](references/execution.md#outgoing-message-scope).
- An action that the rules say needs fresh approval (destructive, public,
  outside the workspace, spending money) and that the contract does not
  cover: park it. Do all the other work first. Ask about it at the end, in
  one batch.
- Print a goal check line only when a criterion changes, and at the end:
  `Goal check 2/4 ✅ <criterion> — <evidence>`.
  When the criterion covers a list (tasks moved, events made), name every
  item and quote the tool's own result lines (titles, saved times, version).
  A count or "16 others" is not evidence: the goal checker sees only chat
  text and rejects it.

### Hopelessly blocked (the exception)

Stop early only when every remaining path needs something you cannot get:

- a human-only action (a secret, 2FA, a payment, a physical device, a legal
  decision), or
- an approval that the rules require and that nobody has given, or
- three different approaches failed with recorded evidence, and no other
  part of the goal is left to do.

Then write a **BLOCKED** report: what is blocked, the evidence, what you
tried, and the exact action you need from the user. Explain each blocker in
full, so the user can answer without other context: what the thing is in
plain words, why it is blocked, the options, and what each option changes
for the user. A liftable pause is a wait, not this: [§ Liftable pauses](references/external-waits.md#liftable-pauses). End it with
`Goal status: impossible without <X>.`

## Phase 5 — Verify

Before you claim done, take fresh evidence for every done-criterion. Do not
reuse output from earlier in the session. Run the metric command and compare
it with Success and Pivot. If a criterion fails, go back to Phase 4. The goal is not done yet.
Before waiting for CI, run `gh pr checks` once for this PR and once for the
last merged PR. If both report "no checks reported" and current host settings
confirm checks are disabled, treat CI as absent even when workflow files
exist. Run the repo's own gate and required PR-body validators locally;
require exit 0 and name the environment.
Do not poll a host that does not run checks or add CI without a request.
With no workflows and no checks, the same local-gate rule applies. Missing
checks on this PR alone do not prove CI is absent. Hosted checks that exist are the gate; never merge on a pending or red one: [§ Hosted checks](references/execution.md#hosted-checks).

Read the gate's own exit status, never a wrapper's line or a pipe's, and gate a
count check on exactly 0: the exact command lines are in
[references/execution.md](references/execution.md) § Gate exit status.

Re-read every issue or PR this goal opened upstream. Another session may have
shipped it while you worked.

When the grader finds a defect and you fix it, re-run that criterion's proof
from scratch. A fix can break something the earlier proof covered.

When the goal changes this machine or what users see, re-read the live state
(installed files, loaded services, the deployed feed or page: [§ Served output](references/execution.md#served-output);
for a LaunchAgent, `launchctl print gui/$UID/<label>`, not the plist) right
before you report done. A later apply can revert a fix. When the fix is a
scheduled job, prove it with a run the scheduler starts, then re-read its files
and loaded state: the job can undo it.

Before you call a failure "pre-existing", compare it with the unchanged base ([references/execution.md](references/execution.md) § Pre-existing failures).

For every proof image, read the image itself and cross-check the system-of-record log for the same run or item. A caption, filename or worker verdict is not completion evidence. If either reader is unavailable, evidence conflicts or identities differ, leave the criterion unverified and report the gap. Do not manufacture pending input.
Never edit text inside a pasted transcript: it must match what the tool printed. If its wording must change (a PR-body linter rejects a word in it), change the test input and run it again, then paste the new output.

For UI work, require the [independent live UX gate](references/execution.md#live-ux-review). Open and read [screenshots of every view](references/execution.md#screenshot-proof) for
wrong content, not only for presence. Tests that assert "the view shows
text" miss logic bugs such as the same task repeated on every day.
When the goal brings the user's own data into the app (an import, a sync),
also open the views on that real data, read-only, after the synthetic tests
pass. Real data finds what seeds hide: dates without a time zone, raw markup
in text, slow paths at real sizes, and template values a check flags.

When a subagent tool exists, also ask a fresh-context subagent to grade each
criterion against the evidence, one criterion at a time. A grader that did not
do the work is not swayed by your choices. This is the pattern behind Claude
Managed Agents "outcomes" (a rubric plus a separate grader). Fix what it fails
before you report. When the deliverable is text other people will read (a chat
reply, a doc, a comment), ask the same grader to grade the draft claim by
claim before you save or post it, not only before you claim done. A
deterministic gate proves the shape, not the facts. When a gate passes but the
grader fails, move the grader's failures into the gate as new tests.

Before you merge each PR, ask a fresh-context reviewer (an Orca review worker on the Orca route, else a subagent) to review its diff, also when the full suite is green. In one goal run, reviewers found real
defects in 6 of 8 green PRs, such as a cache entry saved under the wrong
key and a CLI crash in sandboxed shells. Send each
finding back to the agent that wrote the code (it keeps its context), then
review the fix again.

A worker resumed for a fix round still needs that review: see "Fix rounds,
waiting workers, and duplicate PRs" in [references/parallel-workers.md](references/parallel-workers.md).

## Phase 6 — Retro and skill upkeep

Do this every time, also after a BLOCKED stop. Compare the original estimate
with actuals and update the estimation method as described in
[goal estimation](references/goal-estimation.md). Details:
[references/retro.md](references/retro.md).

1. **What went wrong**: errors, wrong assumptions, wasted loops, and blocked
   time. Give each one its cause.
2. **What to improve**: in the goal wording, the process, the repo, or the
   tooling. Each item is concrete and small.
3. **Skills used**: list every skill you loaded or followed in this session,
   including this one.
4. **Route each of those skills by severity** (retro reference table): a
   skill gets an immediate fix only if it caused or missed a problem that
   cost time or changed the result. Queue optional evals and small wording
   fixes in the weekly batch file for one PR per skill. A met goal
   whose skill worked needs no edit: `<skill>: goal met, no edit`. For an
   eval case, list the existing prompts first; add a new angle, not a copy.
   Route the update by owner (retro reference): edit an owned source and
   ship it by that repo's delivery flow; never edit an installed mirror; a
   third-party skill gets a task. `run-goal` is never exempt. Its source is
   `skill-plugins/workflow/run-goal/` in agentbrew
   (`github.com/fyodoriv/agentbrew`); the retro reference finds others.
   These updates are in scope for every goal: the user asked for them when
   they installed this skill. "Touch only what the request requires" does
   not exclude them. In Claude Code with agentbrew, the `/goal` hook names
   run-goal's local source path.
   A skill in another repo is a cross-repo change. With the owner's standing
   approval for retro updates, ship it from that repo's worktree, unless the
   goal repo [forbids leaving its folder](references/retro.md#a-repo-rule-limits-retro-writes).
   Without approval, park it and ask with the exact diff.
   Try permitted writes. For a refusal, [cite the issue and rule or error](references/external-waits.md#forbidden-writes). Never retry a forbidden write. A host-served skill (no local `SKILL.md`): `<skill>: host-served, no source`.
5. **Save the retro**: in Claude Code with agentbrew, write the Skills
   updated list to the retro file the `/goal` hook names (pre-approved).
   One line per skill used, each with its commit SHA, PR, task id,
   `weekly batch`, or (met goal) `goal met, no edit`. The
   `goal-retro-before-stop` hook keeps the session from ending until every
   skill used has such a line (it gives up after three tries). Ship each
   writable change in this session (gate, PR, merge, cite the PR); when a
   tried write is refused, cite the task with its error; never bypass it.
6. **Remember**: store reusable lessons in memory, if the agent has memory.
7. **Judge consensus** (every goal, last): met only when each contract judge, run fresh on the final state with the exact `goal-judge-prompt.sh` prompt on a cheap model only (`sonnet` or `haiku`, or an official `codex exec` judge run; never Opus or Fable), scores 8/10 or more within two rounds. Two settings tune that bar ([goal judges](references/goal-judges.md)): slack (`RUN_GOAL_JUDGE_SLACK`, default 1) lets one judge of three or more sit one point under 8 when every other judge meets it (8, 8, 7); focused re-judges (`RUN_GOAL_JUDGE_FOCUSED`, default 4 per goal) re-run only the failing judge after a fix without spending a full round, then finish that state with the other judges and the overseer (only the owner raises a cap; never ask for another round). When round 2 ends below the bar, file each unmet finding as a task in the repo's backend, write `Goal result: partly met (N tasks filed: <ids>)`, and continue; the `goal-judges-before-stop` hook holds every Stop until then, and mid-goal Stops (a question, a wait) need `Goal result: in progress (<why>)` in the retro file first. Steps: [references/goal-judges.md](references/goal-judges.md).
8. **Goals dashboard**: put `Goal result: <met|partly met|blocked> (N/M met)` in the retro file,
   run `scripts/export-goals.py`, and refresh the one Goals dashboard: [references/dashboard.md](references/dashboard.md).
   Then record the goal: `scripts/record-goal.py --retro <retro file> --skill-edits N` ([references/retro.md](references/retro.md) "Goal record").

## Final report

Update the same plan Artifact with the final report. Publish the final report as an Artifact (shared-rules **## Long-run
reports**; in Claude Code: the Artifact tool, a Dashboard Artifact for numbers
a recurring run refreshes), not a loose HTML file. It shows what was done, the
blockers (each explained in full, as in Phase 4), and what to do next. Only
without an Artifact tool or with private data, write a self-contained HTML
file and give its full path. Build it from the shape below (also the chat fallback). Keep it short.

In chat, share the report link, verified result, key lessons, and tooling updates. **Closeout** (every finished goal): end the chat message, report, and retro file with `Accomplished:` (what exactly you did), `Why useful:` (what it changes for the owner), and `Next task:` (the one most useful next task, and why); `goal-retro-before-stop` enforces it.
A PR that needs the owner's review or approval gets a one-tap merge ask in chat at once (Merge / Not yet), never a "ready for review" line; on a yes, merge as soon as the hosted checks are green (hook `owner-review-pr-needs-ask`).
Offer the interactive next actions in the goal report format. Do not paste the whole report. Results across sessions: [references/multi-session-brief.md](references/multi-session-brief.md).

Use the [goal report format](references/goal-report.md) for the report and chat updates.

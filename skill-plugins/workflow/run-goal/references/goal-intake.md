# Shape a messy goal

Use this in Phase 1 when the goal text is long, dictated, full of typos, or
vague. Without it, the agent takes a rambling request literally, starts on the
wrong thing, and asks questions the files could answer.

## 1. Understand before you ask

- Read for intent, not wording. Fix typos and dictation errors silently.
- Pull out four things: the **outcome** (what is true when done), **why** it
  matters, the **constraints**, and any **side asks** mixed in. A side ask is
  not part of this goal: park it (step 4) or file it as its own task.
- Look things up before you ask: the repo, memory, and the user's task
  tracker. The pieces of a goal often already exist as scattered tasks.
- When the text holds a chain of connected decisions ("but first I need to
  know..."), name the chain and say what comes first. The upstream step is
  the goal. The downstream steps become chunks or parked items.
- Follow-up messages refine the same goal. Only an unrelated topic is a new
  goal.
- A goal can arrive in two parts. `/goal` refuses a condition over 4,000
  characters, so the user may set a short goal ("based on prompts I'll share
  now") and paste the full request in a message before or after it. Treat
  that pasted request as the goal text: copy it verbatim and build the
  contract from it, not from the short condition. Do not ask the user to
  shorten it.

## 2. Push back

Say it plainly, with a recommendation, when:

- A tool, skill, or simpler route already does this.
- The scope is too big for one goal. Propose the first goal and park the rest.
- A part is a nice-to-have that will not change the result. Suggest dropping it.
- The goal cannot be checked ("make it better"). Propose a concrete end state.
- It conflicts with an existing rule, plan, or open question.

A new public name is the user's choice. When the goal asks for a name (an app, a repo, a package),
use the one question round for it: offer three or four names, each with its meaning, whether a
stranger can guess what the thing does, and a quick check of domains, registries and existing
products. Ask before the first commit. Unattended: pick one, record it under **Assumptions**, and
ask again before anything becomes public. A name you picked alone cost one goal a full rename of
the repo, folder, command, settings folder and key item.

## 3. Chunk the work

- Each chunk fits in one sitting (about 15 to 60 minutes) and has one check.
- The riskiest or most uncertain chunk goes first.
- The chunks become the Phase 4 task list. Parked items go under **Out of
  scope** in the contract.

## 4. Fold it into the contract

Write the result straight into the Phase 2 contract. Do not print a second,
separate goal summary. Add two lines to it:

```
**Chunks:** 1. <small step> — check: <how we know it worked> ...
**Parked for later:** <split-off ideas, if any>
```

## Shorthand goals

`/goal deliver` (also "deliver it", "ship and prove it") is a full goal. It
means: take this session's work from where it stands to proven and live, in
whatever repo, app, or machine the session is in. Expand it into the
contract with these criteria. Do not ask what "deliver" means.

`/goal deliver` is the preferred way to ship: the goal's Stop hook keeps
the run going until the judges confirm each criterion. The delivery steps
live in one place, the `/ship-it` command and its reference
(`docs/ship-it-reference.md` Steps 1–16 in dotfiles). Deliver runs those
steps for inventory, gates, PR body, CI, self-review, merge, file coverage,
sync, branch cleanup and memory sync. Do not restate them here. The goal adds
the contract, the judges, the baseline and the proof. Each criterion below is
what the judges check, with the `/ship-it` step that does the work.

1. **Related work, listed.** (`/ship-it` Step 1.) Name each commit, branch,
   worktree, uncommitted file, and PR this session or its child sessions
   created, with its URL or path. Deliver never merges, closes, or
   force-pushes work this session did not create.
2. **Green and reviewed.** (Steps 6–6a.) Every related PR passes its
   hosted checks at its current head. A fresh-context reviewer read
   its diff before merge. A child session's brief asks for that review and its
   verdict. A PR merged without one stays "partly met". It reaches "met"
   when a reviewer reads its merged diff. Each finding must ship in a fix
   PR that is green and reviewed before merge.
3. **Merged.** (Step 7.) Under a cited approval, with every
   required review approved. Never bypass a check. Without an approval,
   park the merge and ask once at the end; if nothing else is left,
   write the BLOCKED report.
4. **Live in the final environment.** (Steps 12–13: `agentbrew sync` with
   `--pull`, `dotfiles apply`.) A deploy to a shared or production
   target, a publish, or a release needs a cited approval; without one, park
   it. Read the live state back: installed files byte-equal to the
   merged source.
5. **Proved there.** (Goal only.) Use the delivered thing where users meet
   it, on real input, with the baseline taken before the merge.
6. **Shown and explained.** (Goal only.) Publish a report with a
   before/after table, and explain in plain words what changed.
7. **Wrapped up.** (Step 9 and the `wrap-up` skill.) No open work left.
8. **Learned.** (Step 14 plus the retro.) Lessons stored in memory.
9. **Follow-ups filed.** (Goal only.) Each item on the last **Follow-ups:**
   line becomes a task with the pre-registered fields.
10. **Archived.** (Goal only.) Archive this session last. Never archive
    another session unless asked.

The metric is the before/after number from step 5. Pick it and take its
baseline before the first merge.

Re-read each PR's state live before any merge step: another session may
have merged it. Then claim "Merged" from the host's merge record. If the
"before" sample on the default branch already shows the change, that sample
proves the merge, not a baseline. Take the baseline again on the merge
commit's parent. The owner's own `/goal deliver` overrides an earlier "do not
merge" from a coordinator or a worker brief, only for this session's own PRs
and still under criterion 3's approval rule.

`/goal ship follow ups` (also "ship the follow-ups", "close the follow-ups")
is a full goal too. It means: close every item on the last message's
**Follow-ups:** line. Expand it into the contract without asking what it
means:

1. **One criterion per item.** Copy each follow-up word for word as a
   done-criterion. Each one ends as a merged PR, a filed task with its
   pre-registered fields, or a drop with a stated reason.
2. **Owner choices go in the one question round.** Ask only about items whose
   result depends on the owner (keep or drop, which of two designs, a setting
   only they may change). Put your pick first.
3. **Drops need a reason.** An item that turns out not to fit the repo or the
   app (for example, not a money feature in a money app) is dropped in the
   contract with one sentence why, not silently.
4. **Proof per item.** A task id on the default branch, a merged PR URL, or a
   fresh read-only run of the check the item named.

The metric is open follow-ups: baseline the count on that line, target 0.

`/goal learn from this session and improve <app or feature>` is a full goal
too. Do not ask what to learn. Mine this session's transcript first, read only:

1. **List the lessons.** Each user correction, each hand fix of data a
   command lost or broke, each tool or site that refused you, and each fact
   you had to look up twice. Quote the moment for each one.
2. **One criterion per lesson.** A tool bug ends as a red-then-green test
   and a fix. A judgment lesson ends as a skill rule plus an eval case that
   fails without it. A lesson with no machine check is dropped or filed as a
   task, with one sentence why.
3. **Data first.** Before code, check the live data the session touched
   still holds what the user decided. Restore anything a buggy command
   overwrote.

The metric is session lessons with a test or eval: baseline 0, target all.

## Special cases

- **A decision goal** ("pick the best N"): ask in the first question round which
  items are fixed (a holding to keep, a tool to stay on, a deadline) and what
  horizon the answer must improve on, with "nothing is fixed" as the default.
  Put the answer in the contract and in each judge's prompt.
- **A judged score on data quality** ("judges rate it 8/10"): in intake, list
  which rubric axes depend on the data sources. Examples: a store with no
  ratings of its own, a page that never states a field, links that refuse
  automated checks. Also list the profile inputs the judges need, such as the
  recipient's preferences. Name each source ceiling in the contract. Ask in
  the first question round for the inputs only the user has. In one run,
  cleanup took the score from 4.9 to 7.5, and three later approaches
  stayed at 6.8 to 7.5 because of these ceilings.
- **The goal is only the user's own work** (no agent work in it): do not arm
  the goal checker. Offer to put the chunks in their task tracker instead.
- **"Revert to what it used to be"**: read the backup or snapshot from before
  the change first. Restore those exact values, and print them next to the
  live ones. Memory of the old state is not evidence: a backup once showed
  that a setting the agent thought was off had been on.
- **The user is away** ("work while I sleep"): ask nothing. Pick work that
  needs no input and has a real reference to test against. List the rest as
  "needs you" in a summary that takes about five minutes to read.
- **The goal links sources** ("parse all links in this message"): resolve each
  one before the contract. Follow short links to the final URL, read docs and
  slides through a connector (not a sign-in page), and diff a local clone
  against its upstream (it may be a stale fork). List each source in the
  contract with what it gave.
- **The goal integrates an existing service**: search authorized projects and
  their current docs for a working client first. Cite the source and the
  documented route before choosing a new transport. Keep its consent and
  credential checks. When deployment needs the owner, cite the source for the
  remaining step and report the unverified outcome.
- **The goal asks for current readiness**: read the authorized system of record
  and record the read time. Report the observed tier and the requested target
  separately. Derive the gaps from the live checks for the target tier. Give
  an independent reviewer the same authorized capture and ask them to verify
  each gap. If the current source cannot be read, keep readiness unverified.
- **The goal grants someone access**: read your own rights first (for a
  GitHub repo, `permissions.admin`). Find the person's account, but invite
  only after the operator confirms it. Without admin rights, write a short
  BLOCKED report: who can grant access, and what the person can already do.
- When the goal changes the user's own access, read current permissions and the
  approved access policy. Keep the confirmation step before any form
  submission. If the user replaces a temporary request with a permanent one,
  cancel the temporary path without submitting. Cite any policy that blocks
  permanent access and report the verified current role.

## Ticket gates before first push

Ask for required fields, such as priority and estimate, in the first
question round.
Read the ticket from the tracker and check the repository's active PR gate.
A Done or Closed ticket cannot satisfy a gate that requires work in progress.
Reuse a matching open ticket when one is available. Create or change a ticket
only with authorization. Read back the required status and assignee before
the first push. Use the verified key in the commit header and pull request
title when the gate requires it. If the tracker or required permission is
unavailable, hold the push and state what remains unverified.

## Host authentication intake

Before the contract, identify each Git host the goal must fetch from and check
the authentication path the fetch will actually use. For GitHub CLI hosts,
check stored login with token environment overrides removed, including
`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, and
`GITHUB_ENTERPRISE_TOKEN`. Check the effective credential separately.
For example, run `env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u
GITHUB_ENTERPRISE_TOKEN gh auth status -h <host>` for stored login. Do not
pass `--show-token` or enable shell tracing.

If an environment token overrides a stored token, compare them only in private
process memory. Report match, mismatch, absence or unavailable, not either
value. Never put tokens in logs, chat or untrusted destinations; authorized
authentication may transmit them to the intended host. A mismatch alone does
not prove either token invalid.

Report stored-login failures separately. Put a human re-login in the contract
only when the actual authorized fetch route needs it. If a stale override
wins, identify its source and correct or remove it as authorized; recheck the
effective fetch route after repair. Do not ask a verified healthy host to
re-login even if an unused stored login fails. If a probe is unavailable,
mark that route unknown.

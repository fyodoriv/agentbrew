# Parallel workers, merge queues, and watch loops

Read this before a goal runs several agents at once: workflow agents in
worktrees, a serialized merge queue, or a loop that watches for new work.
Each rule comes from a real failure in a goal run.

Pick the route first ([orca-workers.md](orca-workers.md)). On the Orca
route, skip the parts marked "Outside Orca or opted out"; every other rule
applies on both routes. Placement in another repo, liveness, and restarts
follow its "Liveness, restarts, and other repos" section there.

Contents: Starting workers · Steering running agents · Files the main session owns · Merges · Waiting · Watch loops · Fix rounds, waiting workers, and duplicate PRs

## Starting workers

- **Outside Orca or opted out:** **another repo:** `isolation: "worktree"` makes the worktree from the session's own repo, not the repo the prompt names. In one run, 3 workers landed in dotfiles and could not touch agentbrew. For any repo other than the session's, create each worktree yourself first (`git -C <repo> worktree add -b <branch> <path> origin/<base>`, outside the sandbox). Then start workers with no isolation, each told to work only in its path.

- For a cache task, put this in the worker spec: old or failed data must never
  look current, in any view.
- Pin the base. The shared brief names the exact base commit
  (`git rev-parse HEAD` at spawn) and says "do not move the base". In one
  run, three worktree workers started from different bases (one from `main`,
  one from an unmerged PR branch it fast-forwarded itself), and integration
  needed cherry-picks and one conflict. Land an open PR the parts depend on
  first, then spawn from the new head.
- Before you start workers on one machine, write a heavy-run rule into the
  brief: one shared queue and `nice -n 15` for every heavy run (full suite,
  test cache, timing). Where `heavy-run <command>` is installed, it runs a few
  at once in slots sized from the machine and starts an extra run only when
  memory pressure is normal; a timing run uses `heavy-run --exclusive`. Else
  `mkdir` a lock dir, remove it when done, and run one at a time. Six workers without it each ran parallel suites, and a 10-core
  Mac reached load 245 with swap 93% full in 15 minutes; with it, load stayed
  near 10 to 25. A timing taken outside an exclusive run is invalid: take it again.
- Use one lock kind for every session. In one run, workers used an old
  `lockf` file while the main session used `heavy-run`; both "held" a lock
  and load reached 64. Another session's e2e gate outside any lock pushed
  it to 161 until the lock became a shared Agentfile rule.
- The brief names the repo's documented dependency setup. Read its AGENTS.md
  and install guide, then check each named script exists before using it.
  Prefer that existing helper (for example, `bash scripts/worktree-deps.sh`
  when this repo declares it). Do not invent a helper from the example.
  For a Node project with package-lock.json and no documented helper, use
  `npm ci` as the fallback. Other projects use their own documented setup.
  Run setup in one simple Bash call before the gate; queue heavy gates in
  the background. Compound commands and foreground lock waits were blocked
  by hooks and cost a round trip each.
- A worker that ends its turn while its run waits for the lock reports
  "completed" with an interim line ("the visual run is still queued"). Read
  its worktree (commits ahead, uncommitted files) before you count it done,
  and resume it with `SendMessage` (outside Orca or opted out) when the run finishes. Before you queue a
  gate behind the lock, set up the worktree's deps first: in one run a gate
  waited 40 minutes in the queue only to fail at once on a missing
  `node_modules`.
- A queued run can die while it waits for the lock (exit 144, an empty log),
  and its worker then never wakes. On each check-in, list the live lock
  waiters (`ps` for the lock helper and its command), not only the worker's
  last line.
- **Outside Orca or opted out:** a worker with no live run and no PR is
  stalled: resume it with `SendMessage`, name the exact steps, and tell it
  never to end a turn without a live run or a PR URL.
- **Orca route:** no live run and no PR is not proof of a stall.
  Read the dispatch with `worker-show` first and act only on its verified
  state; never stop, restart, or relaunch a worker Orca still shows as running
  ([orca-workers.md](orca-workers.md), Liveness, restarts, and other repos).
- **Finished worktrees:** on the Orca route, run `scripts/orca-worktree-gc.sh`
  with `--go` on every pass and at goal end, and never ask the owner to close
  workspaces or sessions ([orca-workers.md](orca-workers.md), Finished
  worktrees). Tell each worker to restore a lockfile that npm rewrote
  (`git checkout -- package-lock.json`) before it reports done.
- A new issue in a watch loop that touches files a running worker edits
  waits until that worker's PR merges. Start workers only on issues whose
  files do not overlap.
- Keep the shared brief outside every worktree a worker may remove, and
  check it still exists before each message to a worker. In one run the
  brief file was deleted mid-run, and workers kept going from memory.
- **Outside Orca or opted out:** a guard that caps subagent depth at 1 stops a worker from starting its own
  reviewer. Check the cap first; when it blocks, review the diff yourself
  and say so in the merge evidence.
- The agent-usage-guard also caps agent starts per 10 minutes on the whole
  machine (`AGENT_GUARD_ROLLING_MAX`, 12 by default). Read the live cap
  before you plan:
  `jq -r '.env.AGENT_GUARD_ROLLING_MAX // "12"' ~/.claude/settings.json`.
  Every workflow agent, reviewer, fixer, and re-review counts. Before a
  fan-out, count the agent starts it plans, add the re-reviews that fix
  rounds will need, and keep the total well under the cap. Leave headroom
  for later reviews. Use one reviewer for several small PRs (for example,
  up to 4 docs or test-only diffs per reviewer) instead of one reviewer per
  PR. If the plan still does not fit, run it in waves 10 minutes apart. In
  one run, a review workflow plus a fix workflow used every start the cap
  allowed, and the guard refused a fixer's re-review and a later review
  with "agents started on this machine". Nobody can approve that in a
  `/goal` run. The guard also has a session fuse: if it refuses agent
  calls 5 times within 10 minutes, it pauses every agent spawn in that
  session for 10 minutes. So after the first refusal, stop or cancel the
  rest of the fan-out, and do not retry at once: wait for the 10-minute
  window to roll.
- A worker whose reviewer hits a usage limit and merges after a self-review
  has not been reviewed. Run a fresh-context review of the merged commit
  yourself, and fix what it finds in a follow-up PR. In one run, both
  self-reviewed merges hid real bugs: 3 in one and 2 in the other.
- Unique numbers that a check enforces (user story ids, migration numbers)
  race between sessions: another session's PR can take your number while
  your gate runs. Before the last gate, fetch main and check the number is
  still free. Open the PR as soon as the number is final, so other sessions
  see it. In one run, one branch was renumbered three times (US-79 to US-84),
  and each rename cost a gate.
- A gate that runs far past its usual time is hung, not slow. Run each test
  file alone with `timeout 180` to find the file that never ends. In one run,
  a test loop with no cap hung a gate for 2 hours.

## Steering running agents

- Never send a message to an agent that still runs inside a Workflow. The
  message starts a second copy of it in the same worktree, and the two copies
  undo each other (one stashed the other's work). To change a running
  workflow, edit the shared brief that later agents read first, or stop the
  workflow.
- An agent that starts a long command in the background and then returns
  ends that command. A merge step must wait for its gate to finish and the PR
  to merge before it returns; say so in the merge prompt.

## Files the main session owns

- Worker briefs name the files the main session owns. Workers never call
  `update_plan` and never write the goal contract or retro file: they share
  the session's paths, and one worker that loaded this skill overwrote the
  main contract.

## Merges

- Merge steps rebase only before the first push. After a push, fix a
  conflict by merging `origin/main` into the branch. A merge prompt that says
  "rebase again" leads to a force-push, which the user's rules forbid.
- Stacked PRs: a squash merge of PR A makes PR B (built on A) conflict. When
  main's tree equals A's head and B contains A's head, resolve every conflict
  with B's side, then check that the merged tree equals B's tested tree
  (`git diff <B-tested-sha> HEAD` is empty). Then no new test run is needed.
- Never merge a stack bottom-up with `gh pr merge --delete-branch`. Deleting
  A's branch closes B instead of retargeting it, and a PR whose base is
  still a branch merges into that branch, not main. In one run this closed
  2 of 4 stacked PRs and merged a third into a dead branch. Merge main into
  the top branch, run the gate there, and land the top branch as one PR that
  closes every issue in the stack; or retarget each PR to main
  (`gh pr edit <n> --base main`) before you merge the one below it.
- To clear a conflict on an agent's PR, push only that agent's own merge
  commit, as a fast-forward. A different merge commit makes the agent's branch
  diverge, and it then needs another merge and another full gate.
- A scripted conflict fix may "keep both sides" only in a file that is
  append-only. A task queue also loses blocks when work finishes, so keeping
  both sides brings finished tasks back. For such a file, take main's version
  and apply only your branch's own change.
- Strip all four git markers when you resolve by script, including the diff3
  base line (`|||||||`) and the base text after it. A gate check that fails on
  any marker line in a tracked file catches the rest.
- A file that every PR appends to (a learnings log) makes every open PR
  conflict after each merge. A `merge=union` attribute helps local merges
  only: GitHub ignores merge drivers when it decides mergeability. Use one
  file per PR instead.
- Test the combination, not only each worker. Each worker runs its own tests
  green, but a switch one worker flips can break the other's tests. In one
  run, a worker turned a feature on and broke 3 of the other worker's tests,
  and a crop one worker added contradicted the other's test. Only the final
  suite found them, an hour before the deadline. After you merge workers'
  branches, run the per-commit gate on the merged branch at a steady pace,
  under the shared heavy-run queue (niced, one file at a time if a worker
  uses the GPU). Route each red test
  to the worker whose commit made it red.
- In zsh, `$var:` followed by a letter is a modifier (`$h:r` drops an
  extension). Write `"${h}:refs/heads/x"` in refspecs.
- Stop at the first failed step of a commit chain. A cleanup that runs
  `git worktree remove --force` after a failed commit deletes the uncommitted
  work; keep the edits in a script so they can be applied again.

- For run-goal, use `node scripts/add-eval.mjs skill-plugins/workflow/run-goal <entry.json>`.
  Stage the printed case paths. Each distinct case gets its own id and file.
  Keep the historical array intact. Run `node scripts/lint-eval-history.mjs`.
- For other skills, several PRs that each append to one file (an `evals.json`) conflict after
  every merge. Merge main into a PR right before its gate, merge only the
  [reviewed and green head](#fix-rounds-waiting-workers-and-duplicate-prs)
  with `gh pr merge <n> --match-head-commit <id>`, and
  merge the next PR only after re-checking it is still MERGEABLE. Take a new
  eval id from `origin/main`'s max at that moment (`node scripts/add-eval.mjs`
  after `git fetch`): outside sessions take ids too, and four PRs in one run
  collided on ids 128 to 131. `node scripts/lint-eval-history.mjs` fails on a
  reused id or an edited old eval.
- A gate whose base moved during the run cannot count. Stop it at once to
  free the lock, merge main, and queue it again. When the default branch
  moves under several open PRs, each one needs a new gate run: merge them in
  dependency order, and tell every affected worker at once, with the new
  base SHA.
- Trust the gate's exit status, not its last line. One run printed
  "verify: passed" and exited 1; a clean rerun was needed before the push.

## Waiting

- For CI, metric corrections and native goal evaluation, use
  [quiet external waits](external-waits.md). Reuse the owned watcher and keep
  unchanged observations out of user messages.
- When a worker sends a finish notice, read its full last report through the
  host's supported result or the worker's linked artifact before you reply.
  A shortened notice can omit the last action or remaining blocker. Check
  the reported PR, revision, and gate result against their sources. If the
  full report is unavailable, say which evidence is missing and keep the
  result unverified. Wait only while a live worker or owned watch is verified.
  When that wait is the only open item, keep any update to one line and send
  it only for a change or an owner decision.

- A stop hook that blocks while a PR shows conflicts turns every turn into a
  wait. Wait on local state instead: a Monitor that loops until the agent's
  worktree has no unmerged files and a new HEAD.

## Watch loops

- Before you build a skill or command for a new request, search open PRs and
  branches in the skill repos. Another session may build the same thing on
  the same day: reuse it and drop your copy.
- A Monitor runs in the sandbox, where `gh` can fail with a TLS error. Run
  the poller as a background shell outside the sandbox that writes to a log,
  and let the Monitor observe only meaningful changes or terminal diagnostics.
  Repeated identical failures stay in the private log without another event;
  a failed or expired watcher needs an explicit diagnostic and reconciliation.
- Report two latencies for each picked-up item: issue to pickup (bounded by
  the poll interval) and issue to merged PR (which includes implementation,
  review, and the full gate).

## Fix rounds, waiting workers, and duplicate PRs

For each PR, have the reviewer name the full commit ID they read in their
reply. Save it with the verdict. A missing ID or an unresolved finding
blocks the merge. Apply this rule on resumed fix rounds too.

Immediately before merging, read `gh pr view <n> --json headRefOid --jq .headRefOid`.
If the head differs from the reviewed ID, stop. Ask the same reviewer to
read only the changes since that ID, even for a one-line docs fix.
For ordinary commits use `git diff <reviewed> <head>`. A merge of main
also needs review. Split the range at each such merge and review only
its conflict repairs with `git show --remerge-diff <merge-id>`. Include
ordinary commits on either side. Get a fresh verdict naming the full
new head ID, save it and repeat the check.

Require the review, green gate and live head to name the same commit.
Run `gh pr merge <n> --match-head-commit <id>` with that saved ID. If
the head moves during the merge attempt, repeat the review and gate
checks before retrying.

Green suites still miss defects. In one goal run, reviewers found real
defects in 6 of 8 green PRs: a crop that picked the wrong figure, a cache
entry saved under the wrong key, a CLI crash in sandboxed shells, and a
fixture that missed one path, so a test failed only on the owner's machine.

**Outside Orca or opted out:** when you resume a worker with `SendMessage` for a fix round, repeat the rule
in that message: "fresh-context review of the diff before merge". A resumed
worker can miss a rule that only its first brief named. In one run, workers
resumed for fix rounds merged without that review. Later reviews found 9
more defects in one fix PR, including a high-severity data loss, and 6 more
in another. Another unreviewed PR had a high-severity trust bypass. Before
you count a fix as done, read the review's output yourself, not only the
worker's report. If no review ran, run one now. If the PR already merged,
review the merged diff and send each finding back as a new fix round.

**Outside Orca or opted out:** review rounds on one PR must converge. On the Orca route, one fix round is the cap ([orca-workers.md](orca-workers.md)). After the second fix round, tell the
worker that the next round is the last, and that every finding still open
becomes a task in the same PR.

Give each judge at most two rounds for the same review. Keep the existing
cap on fix rounds. Give the judge access to the same authorized evidence the
author used, or a safe copy with source references. The verdict cites its
sources next to each claim. If a required source cannot be read, record that
check as unverified. After the second judge round, carry unresolved evidence
forward as open work.

A worker that ends its turn while its gate waits in the `heavy-run` queue
shows as "completed", but its last line says it is waiting. That is not a
report: it has no PR, SHA, or gate rc yet. Do not count it done. It resumes
only if its background run ends with a notice. A killed shell sends none,
and the worker then waits forever: in one run three workers sat idle for
about 3 hours after their gate shells were killed, while the lead checked
only the `heavy-run` lock and reported "progressing". So:

- An accepted live owned wait is exempt from transcript heartbeat and
  foreground-only requirements below. Use the quiet native completion route
  in [external-waits.md](external-waits.md); verify its handle and target.
- In the brief: otherwise a worker waits for its gate in the foreground (a 10-minute
  tool timeout, then wait again on the log's `rc=` line), never by ending
  its turn on a background job. A live worker then writes to its
  transcript at least every 10 minutes.
- **Outside Orca or opted out:** for the whole run, the lead keeps a Monitor on
  `scripts/stalled-agents.py --session <id> --minutes 20 --watch 300`. It
  prints `STALLED <agent> <N>m` for an unfinished worker whose transcript
  has been silent that long, and next to it `KILLED <task>` for each
  background shell whose output ends `[killed]`. Re-arm it at each expiry.
- **Outside Orca or opted out:** STALLED is a silence signal, not proof of job death. Inspect the owned
  handle and actual job before recovery. If it is live, keep waiting quietly.
  If termination is verified, resume the worker with that evidence and the
  appropriate recovery. Unknown liveness never authorizes a duplicate run.
- **Outside Orca or opted out:** a check-in judges worker liveness from this script, not from the gate
  lock: a lock held by another repo says nothing about your workers.

Right before each merge, list the repo's open PRs again. Another session on
the same account can open a second PR for the same issue mid-run. In one run,
two PRs for one issue (one CONFLICTING, one MERGEABLE) came from two
sessions. Compare them, keep one, and ask the owner before you close the
other session's PR.

Prediction-only commits still run normal hooks. If staged implementation
makes that commit unsafe or confusing, preserve it and use a clean docs-only
worktree for the prediction record. Never override hooks to save queue time.
If a record was made after a result was observed, disclose that ordering;
do not relabel it as a fresh preregistration.

Agent slots are shared. A machine-wide guard caps how many agents run at
once and how many tokens they spend. A new workflow's spawns can take the
slots that an earlier workflow's review and merge stages still need, and the
guard then refuses those stages: their PRs are left with no owner. Start the
next group only after the earlier group's merge stages have run, or reserve
slots for them. Check the journal for refused agents (`failed` with an empty
`agentId`) and take over each orphaned PR yourself.

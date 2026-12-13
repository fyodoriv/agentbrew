# Quota sprint prediction

Hypothesis: a capped, deadline-aware coordinator can checkpoint one chat per eligible issue and resume unfinished work once.

Measurement: run `bash skill-plugins/workflow/quota-sprint/tests/sprint.sh` with fixture logs and stub Orca and GitHub commands. Count launches, urgent replies, and continuations.

Success: one initial launch per selected issue within the cap, one answer per distinct question, and zero duplicate or unconfirmed continuations. Pivot on any mismatch. Measure weekly percentage points per minute in actual use before raising the cap.

Anchor: [worker startup context measurements](https://github.com/fyodoriv/agentbrew/issues/1745).

## Finished worker cleanup

Hypothesis: the coordinator can reclaim finished worktrees without disturbing ongoing work. Run `bash skill-plugins/workflow/quota-sprint/tests/reap.sh`. Expect one unforced removal per eligible tree and zero removals or file changes for blocked cases. Pivot on any unexpected removal or discarded change. Anchor: the safe removal contract in `orca worktree rm --help`.

## Continuous admission

Hypothesis: a 15-minute coordinator using measured worker cost will admit eligible tasks below the subscription target while respecting each capacity limit.

Measurement: run `python3 -B skill-plugins/workflow/quota-sprint/tests/automatic.py` and the automatic dry run. Compare worker admissions to the smallest available limit.

Success: zero over-cap projections and zero launches with a binding zero, unknown safety input, disabled switch, or dry run. A measured host below target with capacity admits work.

Pivot: any unsafe admission or duplicate task rejects the planner.

Anchor: the owner's continuous pacing contract and the [Claude Code status line fields](https://code.claude.com/docs/en/statusline).

Plan: verify host sources, implement bounded admission and the opt-in timer, run fixture checks, then capture a real Mac dry run and the full local gate for review.

A changing worker count no longer blocks the burn rate ([#1808](https://github.com/fyodoriv/agentbrew/issues/1808)). The rate uses the mean of the two working-agent counts. Claude's weekly row starts from the recorded field rate until two samples give a fresh one.

The macOS admission threshold is 3 queued hosted jobs across the owner’s repositories. Linux and self-hosted jobs consume zero hosted macOS slots. Per-push measurements group jobs by PR head SHA. File-backed tasks keep their task ID and Orca worktree instance receipt through cleanup.

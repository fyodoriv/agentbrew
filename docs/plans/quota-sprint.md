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

## Claude model by pace

Hypothesis: choosing Opus for automatic Claude workers while weekly use is below the pace target raises Claude weekly use toward 95% at reset without crossing it ([#1823](https://github.com/fyodoriv/agentbrew/issues/1823)).

Measurement: `python3 -B skill-plugins/workflow/quota-sprint/tests/automatic.py`, then the `claude model=... reason=...` lines in `schedule.log` and weekly used % at the reset checkpoint.

Success: fixture used 50 / target 86 picks Opus; used 90 / target 86 picks Sonnet. Live weekly use ends between 85% and 95% at reset.

Pivot: if weekly use passes 95% before reset, switch to Sonnet once use is within 5 points of the target.

Anchor: the pacing design in [#1760](https://github.com/fyodoriv/agentbrew/pull/1760), 2026.

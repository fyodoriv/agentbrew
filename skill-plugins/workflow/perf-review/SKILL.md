---
name: perf-review
description: >
  Find the slowest recurring agent steps and turn real speedups into tasks.
  Reads the agentbrew perf log (`agent-perf.mjs report`) and, for tokens and
  hours, the session-report analyzer (when installed). Use when the perf-task-review Stop hook
  asks for a "Time review", at the end of a long task, in /tooling-checkup,
  or when the user asks "what took longest" or "what can we speed up".
  Don't use for token or cost questions alone (use session-report, if installed) or for
  context size (use context-budget).
---

# Perf review

Answer two questions with data: what took the longest, and what can be
faster. Fix an unblocked in-scope speedup; follow user and repo policy for remaining work.

## During each iteration

Time slow steps as you work. Test cache invalidation. Use affected checks
and cached passes only when all relevant effective inputs, including external state,
and cache invalidation are known. Bind private inputs without exposing values or
guessable hashes; if that is not possible, rerun the check. For unknown dependencies,
run the conservative full check. Keep the required full gate before delivery. Never bypass privacy
checks or the heavy-run queue. Fix an unblocked in-scope delay; for blocked or
out-of-scope work, follow the user's and repo's task policy. Compare before and
after timings before claiming speed.

## 1. Get the numbers

The perf log holds one row per tool call (step key, duration, ok). A Bash
call's key is its likely slowest command across all its lines (build and
test tools first; heredoc bodies are skipped). Rows before 2026-10-18 keyed
only the first line, so heredoc steps such as `python3 <arg>`, `cat <arg>`,
and `git fetch` carried the time of the commands after them. Read the log
with the helper that `agentbrew sync` deploys:

```bash
H=~/.config/agentbrew/scripts/agent-perf.mjs
node $H report --session latest            # this task (current project)
node $H report --days 7                    # this project, last 7 days
node $H report --all --days 7 --json       # every project, for a checkup
```

For tokens, cache hits, cost, and active hours per project, use the
`session-report` skill's analyzer when it is installed:

```bash
node ~/.claude/skills/session-report/analyze-sessions.mjs --json --since 7d  # only when installed
```

Field meanings and counting rules: agentbrew `docs/agent-perf.md`.

## 2. Read the report

1. Start with `topKeys` (steps by total time), not `slowest`. A 40-second
   step that runs 30 times costs more than one 5-minute step.
2. Compare `p50Ms` with `p95Ms`. A p95 far above p50 means the step is
   sometimes slow: look for load, a cold cache, or a retry.
3. Check `failuresByKey`. A failed slow step costs its time twice, because
   it runs again.
4. Check `previous` and `sumChangePct`. A step that grew since the last
   window is a regression; name the change that caused it if you can.
5. Check `blocked` and `blockedKeys`. A blocked call was attempted but never
   ran (permission prompt, hook block, denial). Each one costs a model round
   trip, so 3 or more in a turn is a speedup target even when no step is slow.
6. Check `humanWait`. It lists calls that waited on a person: a prompt or a
   question before the run, or a call over 30 min (such as a browser site
   approval). That time is not in `toolMs` or `topKeys`, so never file a
   speedup task for the step. A long prompt wait points at a permission rule
   or at unattended work that needed a person.
7. For historical ranking, default to one minute total unless the user or repo sets a tighter bar. Assess the current iteration even when history is missing.
8. Check attribution before comparing a task's target. Old `heavy-run npm`
   and `heavy-run make` rows have unknown leaf commands; an absent direct key
   is not zero. A loop or compound row is whole-call wall time, not component
   runtime. Check tooling-started sessions as well as the named repo; payload
   cwd is not proof of a later command's execution directory. Do not infer
   queue/runtime fields that the source does not record. After a key-parser
   change, verify the installed source, record the UTC cutover privately, and
   collect a new full measurement window. Preserve historical rows and keep
   performance tasks open until comparable evidence meets their thresholds.

## 3. Find a concrete speedup

Pick the top recurring step and ask, in this order:

- Can a narrower command give the same signal while you iterate? (one test
  file, `--changed`, a targeted lint) Keep the full gate for the end.
- Did the same step run twice with no change in between? Remove the repeat.
- Is it waiting on something? (a lock, a network call, a cold install)
  Cache it or run it once.
- Did it fail and retry? Fix the cause of the failure.
- Was it blocked? A compound Bash command (`cd X && a; b`) that needs
  approval: split it into simple commands. A hook gate: meet the gate before
  the call.

A speedup is concrete when it names the step, the change, and the expected
saving (for example: "run `npx vitest run <file>` before `npm run verify`;
saves about 3 minutes per edit loop").

## 4. Write the Time review

For a slow turn, end the final reply with the review below, without a code
fence. Copy the first two lines from the Stop reminder. Before Stop, use
`agent-perf.mjs turn --session <id> --json` with the current session ID.
Use this turn's `toolMs` and the first `slowest` entry's `key` and `ms`.
Drop fractional seconds. Use seconds below a minute, minutes and seconds
below an hour, then hours and minutes. Keep zero units, as in `4m0s`.
Use the longer reports to decide whether the step recurs.

```
Time review: 5m40s in tools.
Longest: build 4m10s.
Speedup: cache unchanged build outputs (saves about 2m per edit).
Recurs: yes, every edit loop in this repo. Filed: <task id or link>.
```

## 5. Record work that remains

Follow the user's and repo's task policy first. If neither specifies a rule,
file a task when the speedup saves 1 minute or more AND the step recurs
(it shows in the 7-day report, not only in this task). Use the repo's task
backend (`detect-task-backend`). The task names the step key, the 7-day
count and total from the report, the change, and the expected saving as its
success measure. Otherwise write "Filed: none (one-off)".

## Rules

- Quote numbers from the report. Never estimate a duration from memory.
- Never paste raw perf rows or commands from transcripts into a task or PR;
  the step key is enough.
- One speedup per review. Pick the biggest.

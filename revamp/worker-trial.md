# S29 worker trial

The baseline in [#2848](https://github.com/fyodoriv/agentbrew/issues/2848)
is about 17 million tokens per merge. Cache reads account for about 97%.
A large result can cost tokens again on each later turn.

## Worker input breakdown, 26 December 2026

For 20–26 December UTC, the weekly token report counted 28,783,144,991
tokens, including 27,961,028,865 cache reads (97.1%). Its tool count and merge
denominator were unavailable. Separate GitHub merged-PR counts for the three
baseline repositories gave 1,332 merges, or 21.61M tokens per merge. This
covers all work. It uses a different week from the 17M baseline.

The turn reader found 58,328 Claude turns averaging 194,941 input tokens
and 27,165 Codex turns averaging 201,855 in sprint worker folders.
For the breakdown below, only 40 Claude and 38 Codex local parent session
files were available. Use their first positive input reading, then turns
20 and 100 before the first reset. The later rows have different samples.

| Agent and turn | Sessions | Input | System | Lists | Rules | Hooks | Results | Earlier results | Long results |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Claude 1 | 40 | 73,342 | 2,552 | 15,778 | 9,082 | 1,027 | 0 | 0 | 0 |
| Claude 20 | 40 | 181,763 | 2,552 | 15,592 | 9,082 | 1,027 | 51,768 | 50,776 | 26,699 |
| Claude 100 | 7 | 283,098 | 2,468 | 14,269 | 8,864 | 891 | 71,336 | 70,463 | 15,964 |
| Codex 1 | 38 | 30,693 | 11,190 | included | 7,902 | 1,096 | 0 | 0 | 0 |
| Codex 20 | 38 | 84,037 | 11,258 | included | 7,902 | 1,096 | 43,519 | 42,495 | 26,341 |
| Codex 100 | 37 | 171,949 | 11,766 | included | 7,898 | 1,082 | 102,007 | 101,271 | 35,827 |

Input is recorded. Other columns estimate tokens at four characters each.
Claude lists include 7,498 skill tokens and 8,280 tool, agent and MCP
listing tokens at entry. Codex developer instructions include about 4,346
skill list tokens at entry. Neither archive exposes every tool schema.
Leave hidden definitions, task text, prior replies and other unclassified
input unallocated. Count injected hook context, excluding internal hook
commands. Earlier results exclude the latest batch. Long results exceed
12,000 characters. Both are subsets of results and can overlap.

To estimate carryover, walk local events in order, counting text results
once per subsequent model call. Reset at compaction or a context drop
over 30%. Stop at the first result that would exceed the input window,
newest first. This approximates retention. It cannot see silent eviction.
Keep only counts and classes. Never export transcript text or paths.

**After the live hook update**, from 22:30 to 22:36 EST on 26 December,
the turn reader found 169 Codex turns at 191,506 tokens and no Claude
worker readings. Separately, 230 raw Codex usage events in 11 sessions
averaged 195,761 input tokens. Estimated retained results were 103,609
(103,092 earlier, 15,169 long) and identifiable hook text was 1,647.
The archive and raw event counts differ. No new worker start was observed.
This short window predates the excerpt rule and cannot show its effect.

### Cuts in order of expected saving and risk

1. **Start with a focused excerpt.** The shared instructions ask for up
   to 4,000 characters first. Save full logs privately, inspect the exit
   status and read any required ranges. A preview can hide the first
   failure. Never rerun a write to recover its output. Normal instructions
   sync distributes this guidance without enforcing truncation.

   The estimate uses local session files for 20–26 December 2026 UTC.
   Select nondeleted parent sprint sessions in AgentsView with readable
   files. Count all positive input readings in the week, including those
   after resets. Count a split Claude response once by message ID and
   each Codex usage record once. This excludes archive-only sessions
   and goes beyond the three turn positions in the table.

   | Agent | Calls | Recorded input tokens | Estimated excess tokens |
   | --- | ---: | ---: | ---: |
   | Claude | 35,969 | 7,169,005,439 | 560,485,755 |
   | Codex | 17,376 | 3,266,443,548 | 835,927,546.5 |
   | Both | 53,345 | 10,435,448,987 | 1,396,413,301.5 |

   For each retained result on each call, add the characters above
   4,000 divided by four. If half the excess stays out after follow-up
   reads, the saving is `0.5 × 1,396,413,301.5 / 10,435,448,987 = 6.69%`
   of pooled input. Extra turns reduce that saving.
2. **Combine redundant waits.** Removing half the wait-only turns in
   the sample below would save about 384M tokens across that sample.
   Keep the first failure alert and final status or a worker can miss a red gate.
3. **Shorten skill descriptions.** A 20% reduction would save about
   1,500 Claude and 870 Codex tokens at entry. Removing trigger conditions
   can hide the skill that enforces a review or permission check.

These are scenarios, not measured savings. The first alone cannot reach
13M per merge. Compare the weekly report with the week ending 8 February
2027. Stop if either quality guard worsens by more than five percentage
points. If savings are under 10% on 18 January, revisit how work is split.
Keep the separate compaction trial unchanged through 29 December.

## What grew

These aggregate readings cover Claude and Codex sessions started on
19–25 December 2026 UTC. Exclude deleted sessions. The archive does not
isolate sprint workers. The readings overlap and cannot establish a ranking
of independent savings.

| Source | Observed size | Repair to try |
| --- | --- | --- |
| Chat growth | In 205 sessions with a recorded first compaction and earlier context, the mean peak before that boundary was 301,942 tokens. This is an observed peak, not a configured trigger. | Trial earlier compaction on long workers. Check whether they reread files or lose review instructions. |
| Tool results | Of 127,536 nonempty results, 10,381 (8.1%) exceeded 12,000 characters. Mean length was 4,845 characters. | Limit stored output for one worker. Keep full logs available for focused reads. |
| Starting context | The first positive reading before any compaction averaged 55,950 tokens across 1,593 sessions. It includes the initial task and may include prior history. | Load only the skills needed for the task. Compare first readings with the same prompt and required rules. |

For a repeat reading, select sessions by start date. In message ordinal
order, use positive `context_tokens` and the first `is_compact_boundary`.
Take each session's first reading and maximum before the boundary, then
average across eligible sessions. Count positive `tool_calls.result_content_length`
values separately. No message or result text is needed.

## What waits cost

For sessions started in the same week, **3,295 of 128,774 tool calls**
were waits on messages with no other work. Their 3,208 assistant messages
carried **768,959,533 input context tokens**, 4.1% of the 18,818,154,643
recorded on tool-bearing messages. This includes cached input. It estimates
context associated with waits, not dollars or guaranteed savings.

| Wait only | Calls | Context tokens |
| --- | ---: | ---: |
| Sleep tool or standalone sleep | 2,308 | 540,142,940 |
| Wait tool or agent wait | 909 | 216,593,217 |
| CI watch or status | 20 | 2,721,208 |
| Queue status | 3 | 628,743 |
| Commands combining only these waits | 55 | 8,873,425 |

For sessions started on 26 December through the afternoon UTC sample,
638 of 26,258 calls were waits. Their 624 messages carried 154,650,344
tokens (4.5% of measured tool-message context).

Group by session and assistant message, using the Claude message ID when
available. Count the maximum reported context once per message. Exclude
mixed work, log reads and unrecognized shell wrappers. Match direct waits,
empty terminal polls, sleep, simple GitHub run watches or status checks
and queue status. All weekly wait messages had positive readings. Across
all tool messages, 683 lacked a positive reading. The narrow match can
miss waits. A long result and a wait can share the same context.

### Combining adjacent waits (#2848)

The [quota-sprint worker brief](../skill-plugins/workflow/quota-sprint/scripts/worker-wait.txt)
asks workers to reuse a live handle. Keep the first-failure alert. A
deadline or checkpoint can shorten the wait. Verify the target and status
on wake. This changes guidance for new launches, continuations and generated
stop-line briefs. It does not change running jobs or host settings.

For a separate baseline, take nondeleted top-level Codex sprint worker
sessions started 20–26 December 2026 UTC in AgentsView. They had 32,676
assistant messages with positive input, totaling 6,344,034,097 tokens.
In session order, group adjacent assistant messages with exactly one
wait on the same cell or one sleep. Break on any other message, a change
of kind or cell, missing input, or a requested duration outside 1–300,000 ms.
Use only counts and durations. Compare handles locally without saving them.

Group requests greedily up to 300,000 ms. Count input after the first
message in each group as potentially avoidable.

| Class | Calls beyond the first | Input tokens |
| --- | ---: | ---: |
| Same cell | 284 | 65,150,976 |
| Adjacent sleeps | 698 | 202,926,901 |

The same-cell share was 1.03% of input. Sleeps have no handle and may
serve different jobs. Keep them separate. Neither figure proves savings.
Compare equivalent worker tasks after rollout, including brief overhead.
Aim for a 25% relative drop in the same-cell share. Stop on a missed
failure or a false completion.

## Run one worker with smaller results

Pass the worker order as the last argument. For example, run
`revamp/bin/limited-worker claude -p 'Inspect the build'` or
`revamp/bin/limited-worker codex exec 'Inspect the build'`.
The launcher appends recovery instructions to that order. Save verbose
output to a private file, read it in parts and reread the omitted range
of an existing file. Codex and unsuccessful Claude commands can truncate
without a saved path. Never repeat a side effect to recover output. This trial changes only that process and
its children. Omit the wrapper to undo it. The budgets use different units.
Skip the trial if local settings already impose tighter limits. Do not
supply a second override for the same key.

- [Claude Code output limits](https://code.claude.com/docs/en/tools-reference#output-limits)
  require 2.1.261 or later for `bashOutputMaxChars`. Use 12,000 characters
  with session-only [`--settings`](https://code.claude.com/docs/en/cli-reference).
  A longer successful command returns a preview and a saved path. This
  overrides `BASH_MAX_OUTPUT_LENGTH`. Leave the MCP limit unchanged.
  For an earlier compaction trial, lower the [environment variable](https://code.claude.com/docs/en/env-vars) `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`
  (1–100 percent of the auto-compact window). Check the effective window
  first. On native 1M models this override can change the default window.
- The [Codex configuration reference](https://developers.openai.com/codex/config-reference/)
  defines `tool_output_token_limit` in tokens per tool result stored in
  history. Use 3,000. For an earlier compaction trial, lower
  `model_auto_compact_token_limit` in tokens. Its default scope is total
  active context. Leave both agents' compaction settings unchanged in this trial.

Record which workers used the wrapper. Compare equivalent tasks before
expanding the trial. Use `node revamp/token-usage.mjs` for the overall weekly
trend. Stop if either first reviews requesting changes or red gates rise by
more than 5 percentage points. If savings are below 10% on 18 January 2027,
switch to one short chat per PR. Aim for at most 13 million tokens per merge
in the week ending 8 February 2027.

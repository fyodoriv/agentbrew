# S29 worker trial

The baseline in [#2848](https://github.com/fyodoriv/agentbrew/issues/2848)
is about 17 million tokens per merge. Cache reads account for about 97%.
A large result can cost tokens again on each later turn.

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

## Run one worker with smaller results

Use `revamp/bin/limited-worker claude` or `revamp/bin/limited-worker codex`
followed by the usual arguments. This trial changes only that process and
its children. Omit the wrapper to undo it. The budgets use different units.
Skip the trial if local settings already impose tighter limits. Do not
supply a second override for the same key.

- [Claude Code environment variables](https://code.claude.com/docs/en/env-vars)
  define `BASH_MAX_OUTPUT_LENGTH` in characters. Use 12,000 or a lower inherited
  value. An explicit `bashOutputMaxChars` setting takes precedence. MCP has a
  separate `MAX_MCP_OUTPUT_TOKENS` limit. Leave it unchanged.
  For an earlier compaction trial, lower `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`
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

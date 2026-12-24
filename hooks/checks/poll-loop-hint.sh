#!/bin/bash
# agentbrew/hooks/checks/poll-loop-hint.sh
#
# **Hook**: poll-loop-hint
# **Event**: PreToolUse on Bash
# **Verdict**: block a long foreground sleep loop; warn on a short one
#
# A foreground loop that polls with `sleep` holds the agent until the loop
# ends or the tool call times out. Such loops are the most expensive recurring
# step in the agent time log (issue 1424).
#
# **Refuses**: a loop whose `sleep` calls can add up to more than 60 seconds:
# an `until`/`while` loop (no fixed end), or a `for` loop whose count times
# sleep is over 60, for example
#   until test -f build.done; do sleep 10; done
# A Bash `timeout` of 60000 ms or less caps the call, so it is not refused.
#
# **Hints on** (`additionalContext`): a `while read` loop with 60 seconds of
# sleep or less, an `until`/`while` sleep loop in a command with `&`, and one
# in a call with a tool `timeout` of 60000 ms or less. A `for` loop with such
# a timeout gets nothing.
#
# **Never refuses**: calls with `run_in_background: true`, and commands that
# detach with `&`, so a background watcher always runs.
#
# **Silent on**: loops without `sleep`, a single `sleep`, a `sleep` after the
# loop's `done`, and the words inside quoted strings, comments, or heredoc
# bodies (stripped by lib/shell-code-only.pl).
#
# **Bypass**: `HOOK_BYPASS_POLL_LOOP_HINT=1`

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
source "$__HOOK_LIB_DIR/stdin-json.sh"
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="poll-loop-hint"
readonly MAX_SECONDS=60

if [ "${HOOK_BYPASS_POLL_LOOP_HINT:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_POLL_LOOP_HINT=1"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"
export HOOK_TOOL_NAME
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"

if [ "$HOOK_TOOL_NAME" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Bash"
fi

if [ "$(json_get "$INPUT" '.tool_input.run_in_background')" = "true" ]; then
  verdict_bypass "$HOOK_ID" "already run in the background"
fi

COMMAND="$(json_get "$INPUT" '.tool_input.command')"
case "$COMMAND" in
  *until* | *while* | *for*) ;;
  *) verdict_bypass "$HOOK_ID" "no loop keyword" ;;
esac
case "$COMMAND" in
  *sleep*) ;;
  *) verdict_bypass "$HOOK_ID" "no sleep" ;;
esac

# A parser that fails or runs out of time must not refuse: perl exits 2 for a
# missing script, and the host reads exit 2 as a refusal.
if ! SECONDS_ASLEEP="$(printf '%s' "$COMMAND" | perl "$__HOOK_LIB_DIR/shell-code-only.pl" --sleep-loop-seconds)"; then
  verdict_allow "$HOOK_ID" "cannot read the command"
fi
LONG=0
case "$SECONDS_ASLEEP" in
  unbounded) LONG=1 ;;
  "" | *[!0-9]*) ;;
  *) if [ "$SECONDS_ASLEEP" -gt "$MAX_SECONDS" ]; then LONG=1; fi ;;
esac
if [ "$LONG" = 1 ]; then
  TIMEOUT_MS="$(json_get "$INPUT" '.tool_input.timeout')"
  case "$TIMEOUT_MS" in
    "" | *[!0-9]*) ;;
    *) if [ "$TIMEOUT_MS" -le $((MAX_SECONDS * 1000)) ]; then LONG=0; fi ;;
  esac
fi
if [ "$LONG" = 1 ]; then
  verdict_block "$HOOK_ID" "This foreground sleep loop can run over $MAX_SECONDS seconds. Run the same command with run_in_background: true; you get a notice when it ends. For CI, run bash $__HOOK_LIB_DIR/ci-watch-fail-fast.sh <run-id> with run_in_background: true. A single short sleep is fine. To wait a short time for a local server, set the tool timeout to $((MAX_SECONDS * 1000)) ms or less."
fi

SIGNAL="$(printf '%s' "$COMMAND" | perl "$__HOOK_LIB_DIR/shell-code-only.pl" --sleep-loop-signal)" || SIGNAL=""
if [ "$SIGNAL" != "until-while-sleep-v1" ]; then
  verdict_allow "$HOOK_ID" "no sleep-based poll loop"
fi

HINT="This command polls with a sleep loop, which holds you until it ends or times out. Cheaper waits: (1) run the long command with run_in_background: true and wait for its completion notice; (2) use a wait that ends on the first failure, such as bash $__HOOK_LIB_DIR/ci-watch-fail-fast.sh <run-id> on the CI run for your head commit, or wait <pid>; (3) if you must poll, raise the poll interval and cap the total time. Bypass: HOOK_BYPASS_POLL_LOOP_HINT=1."

log_decision "$HOOK_ID" "warn" "sleep-based poll loop"
hook_jq -nc --arg ctx "$HINT" \
  '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $ctx}}' || true
exit 0

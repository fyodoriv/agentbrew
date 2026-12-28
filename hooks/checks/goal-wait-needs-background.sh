#!/bin/bash
# agentbrew/hooks/checks/goal-wait-needs-background.sh
#
# **Hook**: goal-wait-needs-background
# **Event**: Stop
# **Verdict**: block (gives up after one block per wait, six per session)
# **Source rule**: skill-plugins/workflow/run-goal/references/external-waits.md "Host forbids polling" (a live goal answered about 30 native Stop re-fires in chat while CI was queued, 2026-12-02)
#
# Claude Code's native /goal evaluator re-fires Stop while the goal is not
# met. It holds off only while native background work (a background Bash or
# subagent) is still running. A live goal (2026-12-02) waited on CI with
# nothing in the background and answered about 30 re-fires with the same
# "still waiting" text, although the skill says to start one bounded
# background `sleep` that never calls GitHub.
#
# This hook blocks a Stop when all of these hold:
#   - a goal contract exists (`<state dir>/<session_id>.contract.md`);
#   - no background launch in the transcript is still running: a launch
#     result with no task notice naming its tool-use id (in a `user`,
#     `attachment` or `queue-operation` row) and no TaskStop/KillShell of
#     its task id, younger than two hours;
#   - the last assistant text says it waits on CI or checks.
# The block tells the agent to start the bounded background sleep instead.
#
# **State** (session-file scope, shared with the other goal hooks): blocks
# are counted in `<session_id>.waitblocks`. After one block the hook allows,
# so a host that ignores background work never traps the agent. A running
# background launch clears the counter, and so does any launch seen since the
# last block, so each new wait gets one reminder.
# Running launches come from the shared `lib/background-launches.jq`.
#
# **Bypass**: `HOOK_BYPASS_GOAL_WAIT_NEEDS_BACKGROUND=1`
#
# **Configuration** (optional):
#   - RUN_GOAL_STATE_DIR: state folder. Default `$HOME/.cache/agentbrew/run-goal`.
#   - RUN_GOAL_WAIT_MAX_AGE: seconds after which a launch with no notice and
#     no stop counts as finished. Default 7200 (two hours).

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="goal-wait-needs-background"
readonly MAX_BLOCKS=1
readonly MAX_SESSION_BLOCKS=6
# A launch with no notice and no stop counts as finished after this many
# seconds, so a lost notice never allows every later wait.
MAX_AGE="${RUN_GOAL_WAIT_MAX_AGE:-7200}"
case "$MAX_AGE" in "" | *[!0-9]*) MAX_AGE=7200 ;; esac
MAX_AGE=$((10#$MAX_AGE))

if [ "${HOOK_BYPASS_GOAL_WAIT_NEEDS_BACKGROUND:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_GOAL_WAIT_NEEDS_BACKGROUND=1"
fi

INPUT="$(read_hook_stdin)"
SESSION_ID="$(json_get "$INPUT" '.session_id')"
case "$SESSION_ID" in
  "" | *[!A-Za-z0-9_-]*) verdict_allow "$HOOK_ID" "no usable session id" ;;
esac

STATE_DIR="${RUN_GOAL_STATE_DIR:-$HOME/.cache/agentbrew/run-goal}"
CONTRACT="$STATE_DIR/$SESSION_ID.contract.md"
COUNTER="$STATE_DIR/$SESSION_ID.waitblocks"
if [ ! -f "$CONTRACT" ]; then
  verdict_allow "$HOOK_ID" "no active goal contract"
fi

TRANSCRIPT="$(json_get "$INPUT" '.transcript_path')"
if [ -z "$TRANSCRIPT" ] || [ ! -f "$TRANSCRIPT" ]; then
  verdict_allow "$HOOK_ID" "no transcript"
fi

# A wait on CI: "waiting on CI", "Waiting on: PR 9 CI", "awaiting the checks",
# "checks are still queued", "8 checks in progress". At most three words sit
# between "waiting on/for" and the CI noun (four since issue 1565), and the noun must end the phrase
# (punctuation, end of text, or a word such as "jobs", "to", "for"), so
# "waiting for the pipeline owner" and "the build-up" do not count.
NOUN='(ci|checks?|gate|hosted|workflows?|pipelines?|builds?|github actions)'
TAIL='([.,;:!?)]|$| \(| (jobs?|runs?|checks?|ci|gate|to|is|are|on|for|in|again|now|and|then|first|before|after|finish(es)?|complete|run))'
WAIT_RE="((a)?wait(ing)?( (on|for))?:?(\*\*)?( [^ .]+){0,3} $NOUN$TAIL)|(^|[^a-z])(ci|checks?|gate|jobs?|workflows?|builds?)( [a-z]+){0,3} (is |are )?still (queued|pending|running)|(^|[^a-z])(ci|checks?|jobs?|gate)[^a-z.]{0,4}([a-z0-9]+[ ,]+){0,2}(is |are )?(queued|pending|running|in progress)"
# Replace only the negated phrase. A period keeps the matcher from joining
# words across it, and a separate wait in the same reply still counts.
NEGATED="(^|[^a-z])(no|none|nothing|not) (of the |is )?((ci |hosted )?($NOUN|jobs?)|a?wait(ing)?|(still )?(queued|pending|running|in progress))"
is_wait() {
  local reply
  reply="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  if [[ "$reply" == *no* ]]; then
    reply="$(sed -E "s/$NEGATED/./g" <<<"$reply")"
  fi
  grep -qE "$WAIT_RE" <<<"$reply"
}

# The host's own last message, when it sends one, is checked before any
# transcript scan: most Stops are not waits and cost no scan.
LAST="$(json_get "$INPUT" '.last_assistant_message')"
if [ -n "$LAST" ] && ! is_wait "$LAST"; then
  verdict_allow "$HOOK_ID" "last reply does not wait on CI"
fi

# One pass over the transcript: the running background launches and the last
# assistant text. A launch is finished when a task notice names its tool-use
# id or a TaskStop/KillShell call stopped its task id. Notices arrive as
# `user` rows, `attachment` rows (`queued_command`, `.attachment.prompt`) or
# `queue-operation` rows (`.content`); only text that starts with
# `<task-notification>` counts, so a quoted marker never finishes a launch.
SCAN="$(hook_jq -r -s -L "$__HOOK_LIB_DIR" --argjson maxage "$MAX_AGE" '
  include "background-launches";
  include "goal-command";
  # A local clear can skip the prompt hook that removes the contract.
  (first(range(length - 1; -1; -1) as $i | .[$i] | select(.isSidechain != true) |
    if .type == "system" and .subtype == "local_command"
       and (.content | strings | test("^(<local-command-stdout>)?Goal cleared:")) then "clear"
    elif .type == "attachment" and .attachment.type == "goal_status"
       and (.attachment.met == true or .attachment.failed == true) then "clear"
    else goal_args | ascii_downcase end | {arg: ., start: ($i + 1)}) // {arg: "", start: 0}) as $event
  | if ($event.arg | IN("clear", "stop", "off", "reset", "none", "cancel")) then "ended"
    else (background_launches($maxage)) as $bg
  | ([ .[] | select(.type == "assistant") | .message.content[]? | select(.type == "text") | .text ] | last // "") as $last
  | "\($bg.running | length)\t\($bg.launched)\t\($event.start)\n\($last)" end' "$TRANSCRIPT" 2>/dev/null || printf '0\t0\n')"
if [ "$SCAN" = ended ]; then
  verdict_allow "$HOOK_ID" "goal ended"
fi
HEAD="${SCAN%%$'\n'*}"
read -r RUNNING LAUNCHED GOAL_START <<<"$HEAD"
case "$RUNNING" in "" | *[!0-9]*) RUNNING=0 ;; esac
case "$LAUNCHED" in "" | *[!0-9]*) LAUNCHED=0 ;; esac
GOAL_START="${GOAL_START:-0}"
if [ "$RUNNING" -eq 0 ] && [ -z "$LAST" ]; then
  case "$SCAN" in *$'\n'*) LAST="${SCAN#*$'\n'}" ;; *) LAST="" ;; esac
  if ! is_wait "$LAST"; then
    verdict_allow "$HOOK_ID" "last reply does not wait on CI"
  fi
fi

# The counter file holds "<blocks> <launches seen>". A new background launch
# since the last block starts a new wait, even when it started and finished
# between two Stops (issue 1565: the counter stayed at 2 and the next wait
# got no block).
# A third field counts every block this session: after MAX_SESSION_BLOCKS
# the hook allows for good, so a turn that starts a short launch each time
# can never be blocked forever. A counter written by an older version (one
# number) keeps its launches as seen. The fourth field is the latest goal
# start row, so even a clear and restart between Stops starts a fresh wait.
blocks=0
seen=""
total=0
[ -f "$COUNTER" ] && read -r blocks seen total previous_goal <"$COUNTER" 2>/dev/null || true
case "$blocks" in "" | *[!0-9]*) blocks=0 ;; esac
case "$total" in "" | *[!0-9]*) total="$blocks" ;; esac
# Migrate once, even when this Stop allows. Otherwise every later launch
# looks like it was already seen, including launches between two Stops.
case "$seen" in
  "")
    seen="$LAUNCHED"
    if [ -f "$COUNTER" ] && [ "$RUNNING" -eq 0 ]; then
      previous_goal="$GOAL_START"
      echo "$blocks $seen $total $previous_goal" >"$COUNTER"
    fi
    ;;
  *[!0-9]*) seen=0 ;;
esac
if [ "$RUNNING" -gt 0 ]; then
  if [ -f "$COUNTER" ]; then
    echo "0 $LAUNCHED $total $GOAL_START" >"$COUNTER"
  fi
  verdict_allow "$HOOK_ID" "a background task is running; the native goal check waits for it"
fi
if [ "$total" -ge "$MAX_SESSION_BLOCKS" ]; then
  verdict_allow "$HOOK_ID" "gave up after $MAX_SESSION_BLOCKS blocks this session"
fi
if [ "$LAUNCHED" -ne "$seen" ] || [ "$GOAL_START" != "${previous_goal:-0}" ]; then blocks=0; fi
if [ "$blocks" -ge "$MAX_BLOCKS" ]; then
  verdict_allow "$HOOK_ID" "already reminded for this wait"
fi
echo "$((blocks + 1)) $LAUNCHED $((total + 1)) $GOAL_START" >"$COUNTER"

verdict_block "$HOOK_ID" "You are waiting on CI with nothing running in the background, so the native /goal check will re-fire Stop and you would answer it again in chat. If other goal work is left, do it now. Otherwise start one bounded background sleep that never calls GitHub: Bash with run_in_background: true, for example \`sleep 1200; echo wake\`, sized to the runner queue: 600 to 1800 seconds (run-goal references/external-waits.md \"Host forbids polling\"). Name the pending check in one line. On wake, read the PR once; never enable auto-merge."

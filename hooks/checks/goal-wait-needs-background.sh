#!/bin/bash
# agentbrew/hooks/checks/goal-wait-needs-background.sh
#
# **Hook**: goal-wait-needs-background
# **Event**: Stop
# **Verdict**: block (gives up after two blocks per wait)
# **Source rule**: skill-plugins/workflow/run-goal/references/external-waits.md "Host forbids polling"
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
# are counted in `<session_id>.waitblocks`. After two blocks the hook allows,
# so a host that ignores background work never traps the agent. A running
# background launch clears the counter, so each new wait gets two blocks at
# most ("two blocks per wait").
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
readonly MAX_BLOCKS=2
# A launch with no notice and no stop counts as finished after this many
# seconds, so a lost notice never allows every later wait.
MAX_AGE="${RUN_GOAL_WAIT_MAX_AGE:-7200}"
case "$MAX_AGE" in "" | *[!0-9]*) MAX_AGE=7200 ;; esac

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
# between "waiting on/for" and the CI noun, and the noun must end the phrase
# (punctuation, end of text, or a word such as "jobs", "to", "for"), so
# "waiting for the pipeline owner" and "the build-up" do not count.
NOUN='(ci|checks?|gate|hosted|workflows?|pipelines?|builds?)'
TAIL='([.,;:!?)]|$| \(| (jobs?|runs?|checks?|ci|gate|to|is|are|on|for|in|again|now|and|then|first|before|after))'
WAIT_RE="((a)?wait(ing)?( (on|for))?:?(\*\*)?( [^ .]+){0,3} $NOUN$TAIL)|(^|[^a-z])(ci|checks?|gate|jobs?|workflows?|builds?)( [a-z]+){0,3} (is |are )?still (queued|pending|running)|(^|[^a-z])(ci|checks?|jobs?|gate)[^a-z.]{0,4}([a-z0-9]+[ ,]+){0,2}(is |are )?(queued|pending|running|in progress)"
is_wait() { grep -qE "$WAIT_RE" <<<"$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"; }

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
SCAN="$(hook_jq -r -s '
  def texts: if type == "string" then . elif type == "array" then map(texts) | join("\n")
    elif type == "object" then ((.text // .content // "") | texts) else "" end;
  . as $rows
  | [ $rows[] | select(.type == "assistant") | .message.content[]?
    | select(.type == "tool_use" and (.id | type == "string")) ] as $uses
  | ([ $uses[] | select(.name == "Agent" or .name == "Task" or .name == "Bash")
      | {key: .id, value: {name, background: (.input.run_in_background == true)}} ] | from_entries) as $calls
  | ([ $uses[] | select(.name == "TaskStop" or .name == "KillShell" or .name == "KillBash")
      | {key: .id, value: ((.input.task_id // .input.shell_id // .input.bash_id // .input.id // "") | tostring)} ] | from_entries) as $stops
  | [ $rows[] | select(.type == "user") | .message.content ] as $c
  | [ $rows[] | select(.type == "user") | (.timestamp // null) as $ts | .message.content | arrays | .[]
      | select(.type? == "tool_result" and .is_error != true and (.tool_use_id | type == "string")) | . + {ts: $ts} ] as $results
  | ([ $results[] | $stops[.tool_use_id] // empty | select(. != "") ]) as $stopped
  | ([ $results[]
       | $calls[.tool_use_id] as $call | select($call != null)
       | (.content | texts) as $text
       | if ($call.name == "Agent" or $call.name == "Task") and ($text | test("^\\s*Async agent launched")) then
           {id: .tool_use_id, ts, task: (($text | capture("agentId: (?<t>[A-Za-z0-9_-]+)").t)? // "")}
         elif $call.name == "Bash" and $call.background and ($text | test("^\\s*Command running in background with ID: [A-Za-z0-9_-]+")) then
           {id: .tool_use_id, ts, task: ($text | capture("with ID: (?<t>[A-Za-z0-9_-]+)").t)}
         else empty end ]) as $launched
  | ([ ($c[] | select(type == "string")),
       ($rows[] | select(.type == "attachment" and .attachment.type? == "queued_command") | .attachment.prompt // "" | tostring),
       ($rows[] | select(.type == "queue-operation") | .content // "" | tostring)
     | select(test("^\\s*<task-notification>")) | scan("<tool-use-id>([^<]+)</tool-use-id>") | .[0] ] | unique) as $done
  | ([ $launched[] | select((.id as $i | $done | index($i)) == null) | select((.task as $k | $stopped | index($k)) == null or .task == "")
      | select((.ts | tostring | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601? // null) as $at | $at == null or (now - $at) < $maxage) ] | length) as $running
  | ([ $rows[] | select(.type == "assistant") | .message.content[]? | select(.type == "text") | .text ] | last // "") as $last
  | "\($running)\n\($last)"' --argjson maxage "$MAX_AGE" "$TRANSCRIPT" 2>/dev/null || printf '0\n')"
RUNNING="${SCAN%%$'\n'*}"
case "$RUNNING" in "" | *[!0-9]*) RUNNING=0 ;; esac
if [ "$RUNNING" -gt 0 ]; then
  rm -f "$COUNTER"
  verdict_allow "$HOOK_ID" "a background task is running; the native goal check waits for it"
fi
if [ -z "$LAST" ]; then
  case "$SCAN" in *$'\n'*) LAST="${SCAN#*$'\n'}" ;; *) LAST="" ;; esac
  if ! is_wait "$LAST"; then
    verdict_allow "$HOOK_ID" "last reply does not wait on CI"
  fi
fi

blocks=0
[ -f "$COUNTER" ] && blocks="$(cat "$COUNTER" 2>/dev/null || echo 0)"
case "$blocks" in "" | *[!0-9]*) blocks=0 ;; esac
if [ "$blocks" -ge "$MAX_BLOCKS" ]; then
  verdict_allow "$HOOK_ID" "gave up after $MAX_BLOCKS blocks"
fi
echo $((blocks + 1)) >"$COUNTER"

verdict_block "$HOOK_ID" "You are waiting on CI with nothing running in the background, so the native /goal check will re-fire Stop and you would answer it again in chat. If other goal work is left, do it now. Otherwise start one bounded background sleep that never calls GitHub: Bash with run_in_background: true, for example \`sleep 1200; echo wake\`, sized to the runner queue (run-goal references/external-waits.md \"Host forbids polling\"). Name the pending check in one line. On wake, read the PR once; never enable auto-merge."

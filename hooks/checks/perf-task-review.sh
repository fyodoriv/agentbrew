#!/bin/bash
# agentbrew/hooks/checks/perf-task-review.sh
#
# **Hook**: perf-task-review
# **Event**: Stop
# **Verdict**: block (once per turn, and only for long turns)
# **Bypass**: HOOK_BYPASS_PERF_TASK_REVIEW=1 (MINSKY_PIPELINE=1 also skips it)
#
# When this turn spent at least AGENTBREW_PERF_REVIEW_MIN_SECS (default 300)
# seconds in tools, or had at least AGENTBREW_PERF_REVIEW_MIN_BLOCKED
# (default 3) blocked calls (attempted, never ran), block the stop once and
# ask the agent for a short "Time review": what took longest, one concrete
# speedup, and action on unblocked in-scope delays. `stop_hook_active` is true on
# the stop that follows a block. A measured review in the current reply
# can satisfy the time request before that first block.

set -uo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/verdict.sh"
set +e

readonly HOOK_ID="perf-task-review"
HELPER="${AGENTBREW_PERF_HELPER:-$HOME/.config/agentbrew/scripts/agent-perf.mjs}"
MIN_SECS="${AGENTBREW_PERF_REVIEW_MIN_SECS:-300}"
case "$MIN_SECS" in '' | *[!0-9]*) MIN_SECS=300 ;; esac
MIN_BLOCKED="${AGENTBREW_PERF_REVIEW_MIN_BLOCKED:-3}"
case "$MIN_BLOCKED" in '' | *[!0-9]* | 0) MIN_BLOCKED=3 ;; esac

[ "${HOOK_BYPASS_PERF_TASK_REVIEW:-0}" = "1" ] && verdict_bypass "$HOOK_ID" "HOOK_BYPASS_PERF_TASK_REVIEW=1"
[ "${MINSKY_PIPELINE:-0}" = "1" ] && verdict_bypass "$HOOK_ID" "MINSKY_PIPELINE=1"

INPUT="$(read_hook_stdin)"
[ "$(json_get "${INPUT:-{\}}" '.stop_hook_active')" = "true" ] && verdict_bypass "$HOOK_ID" "stop_hook_active"
SID="$(json_get "${INPUT:-{\}}" '.session_id')"
[ -n "$SID" ] || verdict_bypass "$HOOK_ID" "no session_id"
[ -f "$HELPER" ] || verdict_bypass "$HOOK_ID" "agent-perf.mjs not deployed"
command -v node >/dev/null 2>&1 || verdict_bypass "$HOOK_ID" "node not on PATH"

TURN="$(node "$HELPER" turn --session "$SID" --stopped --json 2>/dev/null)"
[ -n "$TURN" ] || verdict_bypass "$HOOK_ID" "no turn data"

# shellcheck disable=SC2016
REASON="$(hook_jq -rs --argjson min "$MIN_SECS" --argjson minBlocked "$MIN_BLOCKED" '
  def dur: (. / 1000 | floor) as $s
    | if $s < 60 then "\($s)s" elif $s < 3600 then "\($s / 60 | floor)m\($s % 60)s"
      else "\($s / 3600 | floor)h\(($s % 3600) / 60 | floor)m" end;
  # Only a final review in this Stop counts. Compare measured values as
  # literal text. Never include the reply in the reason or the log.
  def review_header:
    "Time review: \(.toolMs | dur) in tools.\nLongest: \(.slowest[0].key) \(.slowest[0].ms | dur)";
  def reviewed($reply):
    (review_header | split("\n")) as $header |
    ($reply | split("\n") | map(rtrimstr("\r") | select(length > 0))) as $lines |
    (.slowest[0].key // "") != "" and
    $lines[-4] == $header[0] and
    ($lines[-3] // "" | rtrimstr(".")) == $header[1] and
    ($lines[-2] // "" | test("^Speedup: [^[:space:]<]") and (ltrimstr("Speedup: ") | test("[[:alnum:]]"))) and
    ($lines[-2] // "" | test("^Speedup: (pending|tbd|none|n/a|nothing|todo|no change|not applicable)\\b"; "i") | not) and
    ($lines[-1] // "" | test("^Recurs: (yes|no)([.,]|$)"; "i"));
  (.[1].last_assistant_message | if type == "string" then . else "" end) as $reply |
  .[0] |
  ((.toolMs // 0) >= ($min * 1000)) as $slow
  | ($slow and (.slowest[0].ms | type == "number")) as $measured
  | ((.blocked // 0) >= $minBlocked) as $wasted
  | if ($slow or $wasted) | not then empty
  elif $measured and ($wasted | not) and (try reviewed($reply) catch false) then "reviewed"
  else
    "Time review needed: "
    + (if $slow then "this turn spent \(.toolMs | dur) in tools (threshold \($min * 1000 | dur)). "
         + "Slowest steps: \([.slowest[] | "\(.key) \(.ms | dur)"] | join(", ")). " else "" end)
    + (if $wasted then "\(.blocked) tool calls never ran this turn (permission prompt, hook block, or denial): "
         + "\([.blockedKeys[] | "\(.key) \(.count)x"] | join(", ")). Each one cost a model round trip; "
         + "split compound Bash commands into simple ones and meet hook gates before the call. " else "" end)
    + "Fix unblocked in-scope speedups; follow user and repository task policy for remaining work. "
    + "Guide: the perf-review skill. "
    + (if $measured then "End your reply with these lines. Replace the placeholders.\n" + review_header
         + "\nSpeedup: <one concrete change>\nRecurs: <yes or no>"
       else "Add a short Time review naming the step, one concrete speedup and whether it recurs." end)
  end
' <<<"$TURN"$'\n'"$INPUT" 2>/dev/null)"
[ -n "$REASON" ] || verdict_allow "$HOOK_ID" "turn below review threshold"
[ "$REASON" != reviewed ] || verdict_allow "$HOOK_ID" "time review already present"

NOTE="asked for a time review"
case "$REASON" in *"tool calls never ran"*) NOTE="$NOTE (never ran)" ;; esac

# This block is JSON, not verdict_block, so ask for the report-only week here.
__verdict_report_only "$HOOK_ID" && verdict_block "$HOOK_ID" "$NOTE. $REASON"

hook_jq -nc --arg reason "$REASON" '{decision: "block", reason: $reason}' || exit 0
log_decision "$HOOK_ID" "block" "$NOTE"
exit 0

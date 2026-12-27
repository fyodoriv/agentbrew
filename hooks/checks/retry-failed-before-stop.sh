#!/bin/bash
# agentbrew/hooks/checks/retry-failed-before-stop.sh
#
# **Hook**: retry-failed-before-stop
# **Event**: Stop
# **Verdict**: block (once per failed call)
# **Bypass**: HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP=1
#
# Reads the transcript and finds tool calls in this turn (since the last real
# user message; a task notice or a compaction summary is not one) that failed:
# `is_error: true` for any tool, or connection failure text for MCP calls.
# A later success or denial by the user resolves the same tool and input.
# A call that was refused (by a PreToolUse hook, a plugin, auto mode or a
# permission rule) never ran: it is not a failure, and it resolves no earlier
# failure (issues 2656 and 2746). A call that never started (missing tool,
# paused turn) counts the same. A failed read is not reported, whatever its
# exit code: it changed nothing, so there is nothing to retry (issues 2686 and
# 2936). A read is the Read, Grep or Glob tool, or a Bash command made only of
# read-only checks (grep, ls, diff, git show, gh pr checks and the like, with no
# output file and no substitution).
# The reminder names only the tools and asks the agent to check
# the outcome before retrying safe, authorized actions. `stop_hook_active`
# allows the stop after the one reminder. A later Stop does not report the
# same call again: a good result can exit non-zero (`grep -c` with no match),
# and no retry of it can succeed (issue 2551).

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

readonly HOOK_ID="retry-failed-before-stop"

[ "${HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP:-0}" = "1" ] && verdict_bypass "$HOOK_ID" "HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP=1"

INPUT="$(read_hook_stdin)"
[ "$(json_get "${INPUT:-{\}}" '.stop_hook_active')" = "true" ] && verdict_bypass "$HOOK_ID" "stop_hook_active"
TRANSCRIPT="$(json_get "${INPUT:-{\}}" '.transcript_path')"
[ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ] || verdict_bypass "$HOOK_ID" "no transcript"

# Scan in place so a long run of attachments never crosses the pipe.
# jq stops reading as soon as it finds the latest real user prompt.
reverse_messages() {
  hook_python - "$TRANSCRIPT" <<'PY'
import mmap
import signal
import sys

signal.signal(signal.SIGPIPE, signal.SIG_DFL)
with open(sys.argv[1], "rb") as transcript, mmap.mmap(
    transcript.fileno(), 0, access=mmap.ACCESS_READ
) as rows:
    end = len(rows)
    while end > 0:
        key = rows.rfind(b'"message"', 0, end)
        if key < 0:
            break
        start = rows.rfind(b"\n", 0, key) + 1
        stop = rows.find(b"\n", key, end)
        sys.stdout.buffer.write(rows[start:stop if stop >= 0 else end] + b"\n")
        end = start
PY
}

# The call IDs already reported, one per line, per transcript. jq reads them as
# a file: a long list does not fit in one argument. A half-written line matches
# no call.
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/$HOOK_ID"
STATE_FILE="$STATE_DIR/$(printf '%s' "$TRANSCRIPT" | cksum | tr -c '0-9\n' '-')"
readonly KEEP_IDS=200
SEEN="$STATE_FILE"
[ -f "$SEEN" ] || SEEN=/dev/null

FOUND="$(reverse_messages 2>/dev/null |
  hook_jq -L "$__HOOK_LIB_DIR" -nc --rawfile reported "$SEEN" \
    -f "$__HOOK_LIB_DIR/retry-failed-before-stop.jq" 2>/dev/null)"
[ -n "$FOUND" ] || verdict_allow "$HOOK_ID" "no unreported failures"
REASON="$(printf '%s' "$FOUND" | hook_jq -r '.reason')"
# Keep the newest IDs. The empty line ends a half-written one. A state write
# failure only means one more reminder later.
mkdir -p "$STATE_DIR" 2>/dev/null &&
  {
    cat "$SEEN"
    echo
    printf '%s' "$FOUND" | hook_jq -r '.ids[] | select(contains("\n") | not)'
  } 2>/dev/null | grep . | tail -n "$KEEP_IDS" >"$STATE_FILE.$$" &&
  mv -f "$STATE_FILE.$$" "$STATE_FILE"

# This block is JSON, not verdict_block, so ask for the report-only week here.
__verdict_report_only "$HOOK_ID" && verdict_block "$HOOK_ID" "$REASON"

# shellcheck disable=SC2016
hook_jq -nc --arg reason "$REASON" '{decision: "block", reason: $reason}' || exit 0
log_decision "$HOOK_ID" "block" "asked to check unresolved tool failures"
exit 0

#!/bin/bash
# agentbrew/hooks/checks/retry-failed-before-stop.sh
#
# **Hook**: retry-failed-before-stop
# **Event**: Stop
# **Verdict**: block (once per turn)
# **Bypass**: HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP=1
#
# Reads the transcript and finds tool calls in this turn (since the last real
# user message; a task notice or a compaction summary is not one) that failed:
# `is_error: true` for any tool, or connection failure text for MCP calls.
# A later success or denial resolves the same tool and input.
# The reminder names only the tools and asks the agent to check
# the outcome before retrying safe, authorized actions. `stop_hook_active`
# allows the stop after the one reminder.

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

REASON="$(reverse_messages 2>/dev/null |
  hook_jq -L "$__HOOK_LIB_DIR" -nr -f "$__HOOK_LIB_DIR/retry-failed-before-stop.jq" 2>/dev/null)"
[ -n "$REASON" ] || verdict_allow "$HOOK_ID" "no unretried failures"

# shellcheck disable=SC2016
hook_jq -nc --arg reason "$REASON" '{decision: "block", reason: $reason}' || exit 0
log_decision "$HOOK_ID" "block" "asked to check unresolved tool failures"
exit 0

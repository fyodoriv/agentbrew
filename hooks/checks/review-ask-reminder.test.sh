#!/bin/bash
# Test fixture for checks/review-ask-reminder.sh
#
# Advisory hook: every case exits 0. A plain reviewer request in a successful
# PostToolUse Bash event prints the reminder as additionalContext on stdout;
# every other case prints nothing.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/review-ask-reminder.sh"
HOOK_DECISIONS_LOG="${HOOK_DECISIONS_LOG:-$(mktemp "${TMPDIR:-/tmp}/review-ask-reminder-log.XXXXXX")}"
export HOOK_DECISIONS_LOG
PASS=0
FAIL=0
FAIL_DETAILS=()
MARKER="reviewer_marker_822"

# check <label> <expect: hint|silent> <event-json> [env assignment]
check() {
  local label="$1" expect="$2" event="$3" env_kv="${4:-}" out rc=0
  if [ -n "$env_kv" ]; then
    out="$(printf '%s' "$event" | env "$env_kv" bash "$SCRIPT" 2>/dev/null)" || rc=$?
  else
    out="$(printf '%s' "$event" | bash "$SCRIPT" 2>/dev/null)" || rc=$?
  fi
  if [ "$rc" != 0 ]; then
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected exit 0, got $rc"); return
  fi
  case "$out" in
    *"$MARKER"*) FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: output names the reviewer"); return ;;
  esac
  if [ "$expect" = hint ]; then
    if printf '%s' "$out" | jq -e '.hookSpecificOutput.hookEventName == "PostToolUse"
        and (.hookSpecificOutput.additionalContext | test("^Verify the reviewer request, then draft the chat review ask\\.") and test("reviewRequests") and test("Send nothing without their approval"))
        and (has("decision") | not)' >/dev/null 2>&1; then
      PASS=$((PASS + 1))
    else
      FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected reminder JSON, got '$out'")
    fi
  elif [ -z "$out" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected silence, got '$out'")
  fi
}

# event <command> [hook_event_name] [interrupted json] [tool_name]
event() {
  jq -nc --arg cmd "$1" --arg ev "${2:-PostToolUse}" --argjson intr "${3:-false}" --arg tool "${4:-Bash}" \
    '{hook_event_name:$ev,tool_name:$tool,tool_input:{command:$cmd},tool_response:{stdout:"",stderr:"",interrupted:$intr,isImage:false}}'
}

# The two supported forms → reminder.
check "separate value" hint "$(event "gh pr edit 123 --add-reviewer $MARKER")"
check "equals value" hint "$(event "gh pr edit 123 --add-reviewer=$MARKER")"

# Not a plain reviewer request → silent.
check "pr view" silent "$(event 'gh pr view 123')"
check "remove reviewer" silent "$(event "gh pr edit 123 --remove-reviewer $MARKER")"
check "add assignee" silent "$(event "gh pr edit 123 --add-assignee $MARKER")"
check "flag only in quoted body" silent "$(event "gh pr edit 123 --body 'mention --add-reviewer $MARKER'")"
check "compound command" silent "$(event "gh pr edit 123 --add-reviewer $MARKER && true")"
check "shell expansion" silent "$(event 'gh pr edit 123 --add-reviewer $PERSON')"
check "empty value" silent "$(event 'gh pr edit 123 --add-reviewer=')"
check "unknown extra flag" silent "$(event "gh pr edit 123 --add-reviewer $MARKER --unknown")"
check "flag in echo text" silent "$(event "echo gh pr edit 123 --add-reviewer $MARKER")"

# Not a completed Bash call → silent.
check "failure event" silent "$(event "gh pr edit 123 --add-reviewer $MARKER" PostToolUseFailure)"
check "interrupted call" silent "$(event "gh pr edit 123 --add-reviewer $MARKER" PostToolUse true)"
check "interrupted field missing" silent "$(jq -nc --arg cmd "gh pr edit 123 --add-reviewer $MARKER" \
  '{hook_event_name:"PostToolUse",tool_name:"Bash",tool_input:{command:$cmd},tool_response:{stdout:""}}')"
check "other tool" silent "$(event "gh pr edit 123 --add-reviewer $MARKER" PostToolUse false Write)"
check "malformed JSON" silent "{\"tool_input\":{\"command\":\"gh pr edit 123 --add-reviewer $MARKER\""

# Bypass and a missing interpreter → silent, never a failure.
check "bypass" silent "$(event "gh pr edit 123 --add-reviewer $MARKER")" HOOK_BYPASS_REVIEW_ASK_REMINDER=1
check "no python" silent "$(event "gh pr edit 123 --add-reviewer $MARKER")" HOOK_PYTHON=/nonexistent/python3

echo "review-ask-reminder: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  printf '  ✗ %s\n' "${FAIL_DETAILS[@]}"
  exit 1
fi
exit 0

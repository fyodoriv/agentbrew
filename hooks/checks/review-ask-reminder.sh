#!/bin/bash
# agentbrew/hooks/checks/review-ask-reminder.sh
#
# **Hook**: review-ask-reminder
# **Event**: PostToolUse on Bash
# **Verdict**: warn (a reminder as additionalContext; never blocks)
# **Bypass**: HOOK_BYPASS_REVIEW_ASK_REMINDER=1
#
# A review ask has two parts: the reviewers on the PR, and a chat message that
# asks them. Reviewer requests alone are easy to miss. After an agent adds a
# reviewer with `gh pr edit <n> --add-reviewer <login>` (or `--add-reviewer=`),
# this hook reminds it to check the request and draft the chat ask.
#
# The decision comes from the reviewed adapter `lib/review_ask_event.py`
# (#857), which uses the bounded classifier in `lib/pr-command-target.py`
# (#851). It reminds only for a PostToolUse event that was not interrupted.
# Claude Code sends a failed call to PostToolUseFailure instead. The reminder
# still asks the agent to check the request, so it never treats an unknown
# result as a success. Compound commands, shell expansions, quoted text, other
# flags and other `gh` commands stay silent.
#
# The hook never sends a message. It does not cover MCP reviewer tools.

set -uo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="review-ask-reminder"

if [ "${HOOK_BYPASS_REVIEW_ASK_REMINDER:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_REVIEW_ASK_REMINDER=1"
fi

INPUT="$(read_hook_stdin)"
# Cheap filter first: most Bash calls never name the flag, so skip Python.
case "$INPUT" in
  *--add-reviewer*) ;;
  *) verdict_bypass "$HOOK_ID" "no reviewer flag" ;;
esac

# shellcheck disable=SC2016
REMINDER="$(printf '%s' "$INPUT" | hook_python -c '
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("review_ask_event", sys.argv[1])
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)
try:
    event = json.load(sys.stdin)
except ValueError:
    event = None
print(adapter.reminder(event) or "")
' "$__HOOK_LIB_DIR/review_ask_event.py" 2>/dev/null)" || REMINDER=""

[ -n "$REMINDER" ] || verdict_allow "$HOOK_ID" "not a plain reviewer request"

CONTEXT="$REMINDER A review ask has two parts: the reviewers on the PR, and a chat message that asks them. Check the request with gh pr view <n> --json reviewRequests. Then show the user a draft of the chat ask. Send nothing without their approval. Bypass: HOOK_BYPASS_REVIEW_ASK_REMINDER=1."

log_decision "$HOOK_ID" "warn" "reviewer added"
hook_jq -nc --arg ctx "$CONTEXT" \
  '{hookSpecificOutput: {hookEventName: "PostToolUse", additionalContext: $ctx}}' || true
exit 0

#!/bin/bash
# At each Stop, save one row of numbers for every chat file that changed, before
# Orca deletes the file. The sweep runs on its own and ends; the Stop never waits.
# **Source rule**: docs/observability.md "Chat facts" (issue #2943: Orca deletes the chat files of removed workspaces)
set -euo pipefail

# A chat file lives for hours after its last stop, so one sweep in 10 minutes
# loses no row. Check first: a skipped stop then loads no library.
lock="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/chat-facts.lock"
if [ "${HOOK_BYPASS_CHAT_FACTS:-0}" != 1 ] && [ -f "$lock" ] && [ -n "$(find "$lock" -mmin -10 2>/dev/null)" ]; then
  exit 0
fi

hook_dir="${BASH_SOURCE[0]%/*}"
if [ -d "$hook_dir/lib" ]; then lib="$hook_dir/lib"; else lib="$hook_dir/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$lib/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$lib/verdict.sh"

readonly HOOK_ID="chat-facts"
export HOOK_EVENT_NAME=Stop
[ "${HOOK_BYPASS_CHAT_FACTS:-0}" != 1 ] || verdict_bypass "$HOOK_ID" "disabled"

# log_decision reads INPUT in the sourced verdict library.
# shellcheck disable=SC2034
INPUT="$(read_hook_stdin)" || INPUT=""
if [ "${CHAT_FACTS_FOREGROUND:-0}" = 1 ]; then
  hook_python -S "$lib/chat-facts.py" sweep || verdict_bypass "$HOOK_ID" "sweep failed"
else
  (hook_python -S "$lib/chat-facts.py" sweep </dev/null >/dev/null 2>&1 &)
fi
verdict_allow "$HOOK_ID" "chat facts saved"

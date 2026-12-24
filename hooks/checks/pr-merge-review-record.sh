#!/bin/bash
# agentbrew/hooks/checks/pr-merge-review-record.sh
#
# **Hook**: pr-merge-review-record
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: revamp/STORIES.md "The S05 review rule"
#
# Refuse an agent merge in the owner's guarded repositories unless
# `pr-review.mjs ready` passes for that head. It fails closed.
#
# **Bypass**: `HOOK_BYPASS_PR_MERGE_REVIEW_RECORD=1` in the agent's environment.

set -euo pipefail

hook_dir="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || hook_dir=.
hook_dir="$(CDPATH='' cd -- "${hook_dir:-/}" && pwd)"
if [ -d "$hook_dir/lib" ]; then lib="$hook_dir/lib"; else lib="$hook_dir/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$lib/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$lib/verdict.sh"

readonly HOOK_ID="pr-merge-review-record"
if [ "${HOOK_BYPASS_PR_MERGE_REVIEW_RECORD:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_PR_MERGE_REVIEW_RECORD=1"
fi

input="$(read_hook_stdin)"
export HOOK_EVENT_NAME HOOK_TOOL_NAME
HOOK_EVENT_NAME="$(json_get "$input" '.hook_event_name')"
HOOK_TOOL_NAME="$(json_get "$input" '.tool_name')"
[ "$HOOK_EVENT_NAME" = PreToolUse ] && [ "$HOOK_TOOL_NAME" = Bash ] ||
  verdict_bypass "$HOOK_ID" "not a Bash pre-tool event"

screen="$(json_get "$input" '.tool_input.command')"
screen="${screen//\'/}"
screen="${screen//\"/}"
screen="${screen//\\/}"
case "$screen" in
  *gh*pr*merge* | *gh*api*pulls/*/merge*) ;;
  *) verdict_allow "$HOOK_ID" "no pull request merge to check" ;;
esac

if ! decision="$(printf '%s' "$input" | hook_python -S "$lib/merge-guard.py" 2>/dev/null)"; then
  decision=""
fi

case "$decision" in
  allow) verdict_allow "$HOOK_ID" "every guarded merge has its review record" ;;
  block$'\n'*) verdict_block "$HOOK_ID" "${decision#block$'\n'}" ;;
  *) verdict_block "$HOOK_ID" "The review record check could not run. Check the hook Python installation." ;;
esac

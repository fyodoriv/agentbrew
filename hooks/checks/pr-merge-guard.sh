#!/bin/bash
# agentbrew/hooks/checks/pr-merge-guard.sh
#
# **Hook**: pr-merge-guard
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: docs/hook-protocol.md "Pull request merge guard"
#
# Refuse `gh pr merge` with `--admin`, without all checks passed, or without
# an Agent review after the last commit. Refuse a repeat `gh pr comment`
# within 24 hours. A merge fails closed; a comment fails open.
#
# **Bypass**: `HOOK_BYPASS_PR_MERGE_GUARD=1` in the agent's environment.

set -euo pipefail

hook_dir="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || hook_dir=.
hook_dir="$(CDPATH='' cd -- "${hook_dir:-/}" && pwd)"
if [ -d "$hook_dir/lib" ]; then lib="$hook_dir/lib"; else lib="$hook_dir/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$lib/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$lib/verdict.sh"

readonly HOOK_ID="pr-merge-guard"
if [ "${HOOK_BYPASS_PR_MERGE_GUARD:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_PR_MERGE_GUARD=1"
fi

INPUT="$(read_hook_stdin)"
# Most Bash calls name no gh: end them before the jq calls below.
screen="${INPUT//\'/}"
screen="${screen//\"/}"
screen="${screen//\\/}"
case "$screen" in
  *gh*) ;;
  *) verdict_allow "$HOOK_ID" "no gh command to check" ;;
esac
export HOOK_EVENT_NAME HOOK_TOOL_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"
[ "$HOOK_EVENT_NAME" = PreToolUse ] && [ "$HOOK_TOOL_NAME" = Bash ] ||
  verdict_bypass "$HOOK_ID" "not a Bash pre-tool event"

screen="$(json_get "$INPUT" '.tool_input.command')"
screen="${screen//\'/}"
screen="${screen//\"/}"
screen="${screen//\\/}"
merge=0
case "$screen" in
  *gh*pr*merge* | *gh*api*merge* | *merge*gh*api*) merge=1 ;;
  *gh*pr*comment*) ;;
  *) verdict_allow "$HOOK_ID" "no pull request merge or comment to check" ;;
esac

if ! decision="$(printf '%s' "$INPUT" | hook_python -S "$lib/pr-merge-guard.py" 2>/dev/null)"; then
  decision=""
fi

case "$decision" in
  allow) verdict_allow "$HOOK_ID" "the merge and comment rules pass" ;;
  block$'\n'*) verdict_block "$HOOK_ID" "${decision#block$'\n'}" ;;
  *)
    [ "$merge" = 1 ] || verdict_allow "$HOOK_ID" "the comment check could not run"
    verdict_block "$HOOK_ID" "The merge check could not run. Check the hook Python installation."
    ;;
esac

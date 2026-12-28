#!/bin/bash
# agentbrew/hooks/checks/no-git-add-all.sh
#
# **Hook**: no-git-add-all
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: docs/shared-rules.md "Git and delivery"
#
# Block broad staging by git add and git commit in shared checkouts.
# Allow named files and interactive patch selection.
#
# **Bypass**: `HOOK_BYPASS_NO_GIT_ADD_ALL=1` for the rare case where
# add-all IS the right move (initial commit of a fresh repo, e.g.).

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Resolve lib/ — sibling in source layout (agentbrew/hooks/checks/foo.sh → ../lib/),
# subdir in deploy layout (~/.claude/codeassist/hooks-scripts/foo.sh → ./lib/).
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="no-git-add-all"

if [ "${HOOK_BYPASS_NO_GIT_ADD_ALL:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_NO_GIT_ADD_ALL=1"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"
export HOOK_TOOL_NAME
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"

# Only fire on Bash
if [ "$HOOK_TOOL_NAME" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Bash"
fi

COMMAND="$(json_get "$INPUT" '.tool_input.command')"
if [ -z "$COMMAND" ]; then
  verdict_bypass "$HOOK_ID" "no command to check"
fi

if [[ "$COMMAND" == *git* ]]; then
  cwd="$(json_get "$INPUT" '.cwd')"
  scratchpad="$(json_get "$INPUT" '.scratchpad_dir')"
  decision="$(hook_python "$__HOOK_LIB_DIR/git-staging.py" --broad-staging "$cwd" "$scratchpad" <<<"$COMMAND")" ||
    verdict_block "$HOOK_ID" "Could not check Git arguments. Check the hook Python installation."
  if [ "$decision" = block ]; then
    verdict_block "$HOOK_ID" "Broad staging can include other agents' edits. Stage named files with git add -- <files>, then run git commit without -a or --all."
  fi
fi

verdict_allow "$HOOK_ID" "no add-all pattern detected"

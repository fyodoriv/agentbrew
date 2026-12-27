#!/bin/bash
# agentbrew/hooks/checks/git-grep-option-order.sh
#
# **Hook**: git-grep-option-order
# **Event**: PreToolUse on Bash
# **Verdict**: mutate
#
# `git grep PATTERN -A8 -- path` fails with "unable to resolve revision: -A8":
# git reads everything after the pattern as a revision (issue 2914).
#
# **Rewrites**: moves -A, -B, -C and --*context= to right after `grep`.
# The command then does what it says. Nothing is refused.
#
# **Silent on**: options already before the pattern, words after `--`,
# quoted text, comments, and any command with a heredoc.
#
# **Bypass**: `HOOK_BYPASS_GIT_GREP_OPTION_ORDER=1`

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
source "$__HOOK_LIB_DIR/stdin-json.sh"
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="git-grep-option-order"

if [ "${HOOK_BYPASS_GIT_GREP_OPTION_ORDER:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_GIT_GREP_OPTION_ORDER=1"
fi

INPUT="$(read_hook_stdin)"
if [ "$(json_get "$INPUT" '.tool_name')" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "not Bash"
fi
# Start Python only for a command that can hold the mistake.
case "$(json_get "$INPUT" '.tool_input.command')" in
  *git*grep*-[ABC]* | *git*grep*context=*) ;;
  *) verdict_bypass "$HOOK_ID" "no git grep context option" ;;
esac

# A rewriter that fails must not stop the command.
if ! REWRITE="$(printf '%s' "$INPUT" | hook_python -S "$__HOOK_LIB_DIR/git-grep-option-order.py")" || [ -z "$REWRITE" ]; then
  verdict_allow "$HOOK_ID" "nothing to move"
fi
verdict_mutate "$HOOK_ID" "moved context options before the pattern" "$REWRITE"

#!/bin/bash
set -euo pipefail

HOOK_DIR="${BASH_SOURCE[0]%/*}"
if [[ -d "$HOOK_DIR/lib" ]]; then
  HOOK_LIB="$HOOK_DIR/lib"
else
  HOOK_LIB="$HOOK_DIR/../lib"
fi
# shellcheck source=../lib/stdin-json.sh
source "$HOOK_LIB/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$HOOK_LIB/verdict.sh"

if [[ "${HOOK_BYPASS_OWNER_TEXT_WARNINGS:-0}" == 1 ]]; then
  verdict_bypass owner-text-warnings "HOOK_BYPASS_OWNER_TEXT_WARNINGS=1"
fi

result="$(hook_python "$HOOK_LIB/owner-text-warnings.py" 2>/dev/null)" || result=""
case "$result" in
  id)
    HOOK_EVENT_NAME=Stop verdict_warn owner-text-warnings-stop \
      'Add the title after each issue, PR, or task number in the final reply.'
    ;;
  scope|owner|scope,owner)
    message=""
    if [[ "$result" == *scope* ]]; then
      message='Name the mutable state owner and lifecycle scope, such as browser-page scope.'
    fi
    if [[ "$result" == *owner* ]]; then
      message="${message:+$message }Use the same owner module for globalThis and Symbol.for access."
    fi
    HOOK_EVENT_NAME=PostToolUse verdict_warn owner-text-warnings "$message"
    ;;
esac

#!/bin/bash
# Bypass: HOOK_BYPASS_SKILL_SCOPED_LIMITS=1.
# Test: bash hooks/checks/skill-scoped-limits.test.sh.
set -euo pipefail
__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="skill-scoped-limits"
if [ "${HOOK_BYPASS_SKILL_SCOPED_LIMITS:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_SKILL_SCOPED_LIMITS=1"
fi

INPUT="$(read_hook_stdin)"
if ! REASON="$(hook_python "$__HOOK_LIB_DIR/skill-scoped-limits.py" <<<"$INPUT")"; then
  verdict_bypass "$HOOK_ID" "could not evaluate skill limits"
fi
if [ -n "$REASON" ]; then
  verdict_block "$HOOK_ID" "$REASON"
fi
verdict_allow "$HOOK_ID" "no active limit matched"

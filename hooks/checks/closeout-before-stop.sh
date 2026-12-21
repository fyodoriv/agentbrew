#!/bin/bash
set -euo pipefail

hook_dir="${BASH_SOURCE[0]%/*}"
if [ -d "$hook_dir/lib" ]; then lib="$hook_dir/lib"; else lib="$hook_dir/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$lib/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$lib/verdict.sh"

readonly HOOK_ID="closeout-before-stop"
export HOOK_EVENT_NAME=Stop
[ "${HOOK_BYPASS_CLOSEOUT_BEFORE_STOP:-0}" != 1 ] || verdict_bypass "$HOOK_ID" "disabled"

INPUT="$(read_hook_stdin)"
if ! reason="$(hook_python -S "$lib/closeout-before-stop.py" <<<"$INPUT" 2>/dev/null)"; then
  verdict_bypass "$HOOK_ID" "closeout evidence unavailable"
fi
[ -n "$reason" ] || verdict_allow "$HOOK_ID" "no new closeout reminder"
verdict_block "$HOOK_ID" "$reason"

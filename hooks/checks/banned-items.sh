#!/bin/bash
# Owner policy for literal commands and supported configuration edits.
set -euo pipefail
dir="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || dir=.
lib="$dir/lib"
[ -d "$lib" ] || lib="$dir/../lib"
# shellcheck source=../lib/stdin-json.sh
source "$lib/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$lib/verdict.sh"

readonly HOOK_ID=banned-items
if [ "${HOOK_BYPASS_BANNED_ITEMS:-0}" = 1 ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_BANNED_ITEMS=1"
fi

INPUT="$(read_hook_stdin)"
if ! finding="$(hook_python -B "$lib/banned-items.py" <<<"$INPUT")"; then
  verdict_bypass "$HOOK_ID" "could not classify tool input"
fi
if [ -n "$finding" ]; then
  verdict_block "$HOOK_ID" "$finding"
fi
verdict_allow "$HOOK_ID" "no banned item matched"

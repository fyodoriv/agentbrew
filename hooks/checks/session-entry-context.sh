#!/bin/bash
# Bypass: HOOK_BYPASS_SESSION_ENTRY_CONTEXT=1
# Test-only: SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS lengthens the 0.75 s deadline (max 30).
set -euo pipefail

[ "${HOOK_BYPASS_SESSION_ENTRY_CONTEXT:-0}" = "1" ] && exit 0

hook_dir="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || hook_dir=.
hook_dir="$(CDPATH='' cd -- "$hook_dir" && pwd)"
if [ -d "$hook_dir/lib" ]; then lib="$hook_dir/lib"; else lib="$hook_dir/../lib"; fi
exec /usr/bin/env -i HOME="${HOME:-}" PATH=/usr/bin:/bin \
  SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS="${SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS:-}" \
  /usr/bin/perl "$lib/session-entry-context.pl"

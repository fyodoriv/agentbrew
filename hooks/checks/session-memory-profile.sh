#!/bin/bash
# agentbrew/hooks/checks/session-memory-profile.sh
# SessionStart: put a short shared memory profile in the new chat, with no tool call.
# Silent unless shared memory is enabled. A dead server gives one line.
# **Source rule**: templates/AGENTS.md "Shared memory"
# Bypass: HOOK_BYPASS_SESSION_MEMORY_PROFILE=1
# Test-only: SESSION_MEMORY_PROFILE_URL points at a loopback fixture server.
set -euo pipefail

[ "${HOOK_BYPASS_SESSION_MEMORY_PROFILE:-0}" = "1" ] && exit 0

hook_dir="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || hook_dir=.
hook_dir="$(CDPATH='' cd -- "$hook_dir" && pwd)"
if [ -d "$hook_dir/lib" ]; then lib="$hook_dir/lib"; else lib="$hook_dir/../lib"; fi
exec /usr/bin/env -i HOME="${HOME:-}" PATH=/usr/bin:/bin \
  AGENTBREW_DIR="${AGENTBREW_DIR:-}" \
  SESSION_MEMORY_PROFILE_URL="${SESSION_MEMORY_PROFILE_URL:-}" \
  /usr/bin/perl "$lib/session-memory-profile.pl"

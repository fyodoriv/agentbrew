#!/bin/bash
# SessionStart. Read the private summary only. All meter and HTTP work is detached.
set -uo pipefail
[ "${HOOK_BYPASS_RESET_WATCH:-0}" != 1 ] || exit 0
[ -z "${ORCA_AGENT_SESSION_SPAWN_TOKEN:-}${ORCA_WORKER_ID:-}${AGENTBREW_WORKER:-}" ] || exit 0
case "${CLAUDE_CODE_ENTRYPOINT:-}" in sdk*) exit 0 ;; esac
skill="$HOME/.config/agentbrew/installed-skills/quota-sprint/scripts/next_reset.py"
state="$HOME/.local/state/agentbrew/quota-sprint/next-reset.json"
[ -r "$skill" ] || exit 0
command -v "${HOOK_PYTHON:-python3}" >/dev/null 2>&1 || exit 0
lib="${BASH_SOURCE[0]%/*}/lib"
[ -d "$lib" ] || lib="${BASH_SOURCE[0]%/*}/../lib"
# shellcheck source=../lib/stdin-json.sh
source "$lib/stdin-json.sh"
# An empty line on a fresh answer means there is nothing to say.
if [ -s "$state" ] && hook_jq -c '
  if (.checked | type) != "number" or now < .checked or now - .checked >= 21600 or .failed
  then error("refresh")
  elif .answer.state == "announced" and (.line | type) == "string" and .line != ""
  then {hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:.line}}
  else empty end' "$state" 2>/dev/null; then
  exit 0
fi
hook_python -B "$skill" --json </dev/null >/dev/null 2>&1 &
exit 0

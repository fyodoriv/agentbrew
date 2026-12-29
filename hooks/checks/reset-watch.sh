#!/bin/bash
# **Source rule**: quota-sprint "Announced early resets" (#3155)
# SessionStart. Read the private summary only. All meter and HTTP work is detached.
set -uo pipefail
[ "${HOOK_BYPASS_RESET_WATCH:-0}" != 1 ] || exit 0
[ -z "${ORCA_WORKER_ID:-}${AGENTBREW_WORKER:-}" ] || exit 0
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
# shellcheck disable=SC2016 # jq owns the time variables.
if [ -s "$state" ] && hook_jq -c '
  now as $now | ($now - (.checked // 0)) as $age |
  (if $age >= 0 and $age < 86400 and .answer.state == "announced"
      and (.answer.ready == null or $now < .answer.ready + 86400)
      and (.answer.scheduled_for == null or $now < .answer.scheduled_for)
      and (.line | type) == "string" and .line != ""
   then {hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:
     (if .answer.ready and $now >= .answer.ready + 21600
      then "Codex reset unconfirmed after six hours. Use the weekly date."
      else .line end)}}
   else empty end),
  (if $now >= (.retry // 0) and ($age < 0 or $age >= 21600 or .error or .failed)
   then error("refresh") else empty end)' "$state" 2>/dev/null; then
  exit 0
fi
hook_python -B "$skill" --json </dev/null >/dev/null 2>&1 &
exit 0

#!/bin/bash
# Fixture for reset-watch.sh. Never use the installed skill or a live endpoint.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
export HOME="$root"
unset BASH_ENV ENV ORCA_WORKER_ID AGENTBREW_WORKER \
  HOOK_BYPASS_RESET_WATCH CLAUDE_CODE_ENTRYPOINT
skill="$HOME/.config/agentbrew/installed-skills/quota-sprint/scripts"
state="$HOME/.local/state/agentbrew/quota-sprint"
mkdir -p "$skill" "$state"
run_hook() { bash "$here/reset-watch.sh" <<<'{"source":"startup"}'; }
test -s "$here/reset-watch.sh"
test -z "$(run_hook)"
cat > "$skill/next_reset.py" <<'PY'
import pathlib
pathlib.Path.home().joinpath("started").touch()
PY
file="$state/next-reset.json"
printf '{"checked":%s,"line":"Codex reset announced.","answer":{"state":"announced"}}\n' "$(date +%s)" > "$file"
run_hook | jq -e '.hookSpecificOutput.additionalContext == "Codex reset announced."' >/dev/null
test ! -f "$HOME/started"
test -z "$(HOOK_BYPASS_RESET_WATCH=1 run_hook)"
test -z "$(ORCA_WORKER_ID=synthetic run_hook)"
test -z "$(HOOK_PYTHON="$root/missing" run_hook)"
printf '{"checked":%s,"line":"expired","answer":{"state":"announced","ready":1}}\n' "$(date +%s)" > "$file"
test -z "$(run_hook)"
printf '{"checked":%s,"line":"passed","answer":{"state":"announced","scheduled_for":1}}\n' "$(date +%s)" > "$file"
test -z "$(run_hook)"
# A 25-hour day ends more than 24 hours after its first hour.
printf '{"checked":%s,"line":"long day","answer":{"state":"announced","ready":%s,"scheduled_for":%s}}\n' \
  "$(date +%s)" "$(($(date +%s)-86500))" "$(($(date +%s)+100))" > "$file"
run_hook | jq -e '.hookSpecificOutput.additionalContext | test("unconfirmed")' >/dev/null
printf '{"checked":%s,"retry":%s,"error":"HTTP 429","line":"cached","answer":{"state":"announced"}}\n' \
  "$(($(date +%s)-25000))" "$(($(date +%s)+300))" > "$file"
run_hook | jq -e '.hookSpecificOutput.additionalContext == "cached"' >/dev/null
printf '{"checked":%s,"line":"","answer":{"state":"none"}}\n' "$(date +%s)" > "$file"
test -z "$(run_hook)"
printf '{"checked":1,"line":"obsolete","answer":{"state":"announced"}}\n' > "$file"
test -z "$(run_hook)"
for _ in {1..100}; do
  [ ! -f "$HOME/started" ] || break
  sleep 0.02
done
test -f "$HOME/started"
echo "reset-watch.sh: fresh, stale, missing and bypass cases passed"

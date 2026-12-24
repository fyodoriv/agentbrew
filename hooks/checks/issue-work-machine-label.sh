#!/bin/bash
# agentbrew/hooks/checks/issue-work-machine-label.sh
#
# **Hook**: issue-work-machine-label
# **Event**: PostToolUse on Bash
# **Verdict**: warn (context only, and only when the label could not be added)
# **Source rule**: CONTRIBUTING.md "from-work-machine" (issue 2682)
#
# On a corporate machine, adds the from-work-machine label to each issue that an
# agent just opened with `gh issue create` in one of the owner's repos. It runs
# after the create, so the label can never stop the filing. It reads the issue URL
# that gh printed. Role, owner and label rules live in lib/work-machine-label.sh.
# Off by default; on by itself on a corporate machine (manifest enableOnCorporate).
# Bypass: HOOK_BYPASS_ISSUE_WORK_MACHINE_LABEL=1.
# Test: bash issue-work-machine-label.test.sh

set -euo pipefail
__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="issue-work-machine-label"
if [ "${HOOK_BYPASS_ISSUE_WORK_MACHINE_LABEL:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_ISSUE_WORK_MACHINE_LABEL=1"
fi

INPUT="$(read_hook_stdin)"
[ "$(json_get "$INPUT" '.tool_name')" = "Bash" ] || verdict_bypass "$HOOK_ID" "not Bash"
CMD="$(json_get "$INPUT" '.tool_input.command')"
grep -qE '(^|[^[:alnum:]_-])gh[[:space:]][^;&|]*issue[[:space:]]+(create|new)([[:space:]]|$)' <<<"$CMD" \
  || verdict_allow "$HOOK_ID" "no issue create"
bash "$__HOOK_LIB_DIR/work-machine-label.sh" corporate || verdict_allow "$HOOK_ID" "not a corporate machine"

OUT="$(hook_jq -r '[.tool_response.stdout?, (.tool_response|strings)?] | map(select(.)) | join("\n")' <<<"$INPUT" 2>/dev/null || true)"
# gh prints the new issue URL alone on a line.
URLS="$(grep -E '^https://github\.com/[^/[:space:]]+/[^/[:space:]]+/issues/[0-9]+[[:space:]]*$' <<<"$OUT" | tr -d ' \r' | head -5 || true)"
[ -n "$URLS" ] || verdict_allow "$HOOK_ID" "no issue URL in the output"

NOTES=""
while IFS= read -r url; do
  note="$(bash "$__HOOK_LIB_DIR/work-machine-label.sh" label "$url" </dev/null || true)"
  [ -z "$note" ] || NOTES="${NOTES:+$NOTES }$note"
done <<<"$URLS"
[ -z "$NOTES" ] || verdict_warn "$HOOK_ID" "$NOTES"
verdict_allow "$HOOK_ID" "labelled"

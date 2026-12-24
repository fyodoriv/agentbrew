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

# verdict_warn hands the note to the agent only when it knows the event.
export HOOK_EVENT_NAME=PostToolUse

INPUT="$(read_hook_stdin)"
[ "$(json_get "$INPUT" '.tool_name')" = "Bash" ] || verdict_bypass "$HOOK_ID" "not Bash"
CMD="$(json_get "$INPUT" '.tool_input.command')"
grep -qE '(^|[^[:alnum:]_-])gh[[:space:]][^;&|]*issue[[:space:]]+(create|new)([[:space:]]|$)' <<<"$CMD" \
  || verdict_allow "$HOOK_ID" "no issue create"
bash "$__HOOK_LIB_DIR/work-machine-label.sh" corporate || verdict_allow "$HOOK_ID" "not a corporate machine"

OUT="$(hook_jq -r '[.tool_response.stdout?, (.tool_response|strings)?] | map(select(.)) | join("\n")' <<<"$INPUT" 2>/dev/null || true)"
# gh prints the new issue URL alone on a line. Last first: the create usually
# prints after a list or search, and the time budget must reach the new issue.
URLS="$(grep -E '^https://github\.com/[^/[:space:]]+/[^/[:space:]]+/issues/[0-9]+[[:space:]]*$' <<<"$OUT" \
  | tr -d ' \r' | awk '!seen[$0]++ { url[++n] = $0 } END { while (n) print url[n--] }' || true)"
if [ -z "$URLS" ]; then
  # A command that runs gh, not one that only quotes it (grep, echo).
  runs='(^|[;&|(]|(^|[[:space:]])(do|then|else)[[:space:]])[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*gh([[:space:]]+(-R|--repo)[[:space:]]+[^[:space:]]+)?[[:space:]]+issue[[:space:]]+(create|new)([[:space:]]|$)'
  if grep -qE "$runs" <<<"$CMD" && ! grep -qE -- '--(help|web)' <<<"$CMD"; then
    verdict_warn "$HOOK_ID" "gh issue create printed no issue URL, so no from-work-machine label was added. If it filed an issue in your own repo, run: gh issue edit <url> --add-label from-work-machine"
  fi
  verdict_allow "$HOOK_ID" "no issue URL in the output"
fi

# Stop before the 15 s hook timeout, which would drop the rest without a word.
BUDGET="${ISSUE_LABEL_BUDGET_SECONDS:-10}"
START=$SECONDS
NOTES=""
LEFT=""
while IFS= read -r url; do
  if [ $((SECONDS - START)) -ge "$BUDGET" ]; then
    LEFT="$LEFT $url"
    continue
  fi
  note="$(bash "$__HOOK_LIB_DIR/work-machine-label.sh" label --new-only "$url" </dev/null || true)"
  [ -z "$note" ] || NOTES="${NOTES:+$NOTES }$note"
done <<<"$URLS"
[ -z "$LEFT" ] || NOTES="${NOTES:+$NOTES }from-work-machine label not checked (hook time limit); add it by hand if new:$LEFT"
[ -z "$NOTES" ] || verdict_warn "$HOOK_ID" "$NOTES"
verdict_allow "$HOOK_ID" "labelled"

#!/bin/bash
set -euo pipefail

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export HOOK_DECISIONS_LOG="$tmp/log"
source "$(dirname "$0")/verdict.sh"

message=$'Check "file" at a\\b.\nThen retry.'
for event in PreToolUse PostToolUse UserPromptSubmit SessionStart Stop ''; do
  (HOOK_EVENT_NAME="$event" verdict_warn fixture "$message") >"$tmp/out" 2>"$tmp/err"
  [[ "$(cat "$tmp/err")" == "[hook fixture WARN] $message" ]]
  if [[ "$event" == Stop || -z "$event" ]]; then
    [[ ! -s "$tmp/out" ]]
  else
    jq -se --arg event "$event" --arg text "[hook fixture WARN] $message" '
      . == [{hookSpecificOutput: {hookEventName: $event, additionalContext: $text}}]
    ' "$tmp/out" >/dev/null || { echo "$event: expected one warning context" >&2; exit 1; }
  fi
  tail -1 "$tmp/log" | jq -e --arg message "$message" '.decision == "warn" and .reason == $message' >/dev/null
done

(HOOK_EVENT_NAME=PreToolUse DOTFILES_JQ=/usr/bin/false verdict_warn fixture retry) >"$tmp/out" 2>"$tmp/err"
[[ ! -s "$tmp/out" ]]
grep -qF '[hook fixture WARN] retry' "$tmp/err"
# A check that prints its own block JSON skips verdict_block, so it must ask for
# the report-only week itself (#2724).
for check in "$(dirname "$0")"/../checks/*.sh; do
  [[ "$check" == *.test.sh ]] && continue
  if grep -q 'decision: "block"' "$check" && ! grep -q '__verdict_report_only' "$check"; then
    echo "$check: blocks without asking for its report-only week" >&2
    exit 1
  fi
done

echo 'Warning context, diagnostics and non-blocking fallback passed'

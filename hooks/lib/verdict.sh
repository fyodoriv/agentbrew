#!/bin/bash
# shellcheck shell=bash
# agentbrew/hooks/lib/verdict.sh
#
# Helpers for emitting the canonical Claude Code hook verdict shape.
#
# Claude Code interprets hook outcomes by exit code + stderr + stdout JSON:
#   exit 0 + empty stdout         → allow (hook didn't fire / passed)
#   exit 2 + stderr message       → block (stderr shown to agent)
#   exit 0 + stdout JSON          → advise or mutate on supported events
#
# Discipline: every hook calls verdict_allow / verdict_block / verdict_mutate
# instead of `exit` directly, so we get consistent telemetry logging.
# The log_decision call writes a JSON line to ~/.cache/agentbrew/hook-decisions.jsonl
# (event-source-of-truth for what hooks fired + their outcomes).
# The log is best effort: each verdict prints its message first, and a failed
# log write never changes the exit code or hides the message (#2096).

set -euo pipefail

# Resolve the log-decision lib once at source time. Hook scripts source this
# file from .../hooks/lib/verdict.sh, so __VERDICT_LIB_DIR is the lib dir.
__VERDICT_LIB_DIR="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || __VERDICT_LIB_DIR=.
__VERDICT_LIB_DIR="$(CDPATH='' cd -- "${__VERDICT_LIB_DIR:-/}" && pwd)"
# shellcheck source=./log-decision.sh
source "$__VERDICT_LIB_DIR/log-decision.sh"

# Allow the tool call. Logs the decision then exits 0.
#
# Usage: verdict_allow "hookId" "reason (optional)"
verdict_allow() {
  local hook_id="$1"
  local reason="${2:-allowed}"
  log_decision "$hook_id" "allow" "$reason" || true
  exit 0
}

# Report-only week (docs/hook-protocol.md "Report-only week"). True when the
# hook has a row in HOOK_REPORT_ONLY_FILE (hook, since, until; UTC days) and
# today is inside since..until. Then verdict_block logs `would-block` and lets
# the call run. A missing, unreadable or malformed file enforces the block.
#
# Usage: __verdict_report_only "hookId"
__verdict_report_only() {
  local file="${HOOK_REPORT_ONLY_FILE:-${HOME}/.config/agentbrew/hook-report-only.tsv}"
  [ -f "$file" ] && [ -r "$file" ] || return 1
  local today
  today="$(date -u +%Y-%m-%d 2>/dev/null)" || return 1
  awk -F'\t' -v id="$1" -v today="$today" '
    function day(s) { return s ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ }
    NR == 1 { if ($0 != "hook\tsince\tuntil") { bad = 1; exit }; next }
    $1 == id && NF == 3 && day($2) && day($3) && $2 <= today && today <= $3 { found = 1 }
    END { exit !(found && !bad) }' "$file" 2>/dev/null
}

# Block the tool call. Prints a human-readable message to stderr (which
# Claude Code surfaces to the agent), logs the decision, exits 2.
#
# Convention: stderr message format is "<hook id>: <rule violation> — <fix>".
# Multi-line OK; agent sees the whole message.
#
# In the hook's report-only week it logs `would-block` and exits 0 instead.
#
# Usage: verdict_block "hookId" "violation message + how to fix"
verdict_block() {
  local hook_id="$1"
  local message="$2"
  if __verdict_report_only "$hook_id"; then
    log_decision "$hook_id" "would-block" "$message" || true
    exit 0
  fi
  echo "[hook $hook_id] $message" >&2
  log_decision "$hook_id" "block" "$message" || true
  exit 2
}

# Keep stderr for diagnostics. Stop context would start another turn.
# Usage: verdict_warn "hookId" "warning message"
verdict_warn() {
  local hook_id="$1"
  local message="$2"
  local warning="[hook $hook_id WARN] $message"
  printf '%s\n' "$warning" >&2
  case "${HOOK_EVENT_NAME:-}" in
    PreToolUse|PostToolUse|UserPromptSubmit|SessionStart)
      "${DOTFILES_JQ:-jq}" -nc --arg event "$HOOK_EVENT_NAME" --arg hint "$warning" \
        '{hookSpecificOutput: {hookEventName: $event, additionalContext: $hint}}' || true
      ;;
  esac
  log_decision "$hook_id" "warn" "$message" || true
  exit 0
}

# Mutate the tool input (PostToolUse only). Writes the canonical JSON
# decision to stdout for Claude Code to interpret. The new_value must
# match the tool_input shape Claude Code expects.
#
# Usage: verdict_mutate "hookId" "reason" '<json-rewrite-payload>'
#   echo '{"decision":"approve","rewrite":{"new_string":"..."}}' | verdict_mutate
verdict_mutate() {
  local hook_id="$1"
  local reason="$2"
  local rewrite_json="$3"
  printf '%s\n' "$rewrite_json"
  log_decision "$hook_id" "mutate" "$reason" || true
  exit 0
}

# Bypass the hook entirely (env var said skip, or matcher didn't apply).
# Logs the decision with a documented reason then exits 0. Useful at the
# top of a script when guarding against irrelevant tool calls.
#
# Usage: verdict_bypass "hookId" "reason (e.g. tool not gh pr create)"
verdict_bypass() {
  local hook_id="$1"
  local reason="$2"
  log_decision "$hook_id" "bypass" "$reason" || true
  exit 0
}

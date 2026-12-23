#!/bin/bash
# shellcheck shell=bash
# agentbrew/hooks/lib/local-judge.sh
#
# Shared runner for the opt-in, warn-only `local-judge` hooks (issue #1389).
# Calls local-judge.pl (Ollama structured outputs on loopback, 3s hard
# deadline, fail-open) and records the call without prompt or reply text:
#   - HOOK_LATENCY_MS is set so verdict_allow / verdict_warn log `latencyMs`
#     in ~/.cache/agentbrew/hook-decisions.jsonl.
#   - One privacy-safe row is appended to
#     ${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/judge-perf/YYYY-MM.jsonl:
#     {"project","ts","sid","ev":"judge","key":"judge:<id>","ms","model","outcome"}
#     It stays out of perf/YYYY-MM.jsonl so tool-time reports never count
#     judge latency as tool time. Set AGENTBREW_JUDGE_PERF_LOG=0 to skip it.
#
# Usage from a hook script:
#   source "$__HOOK_LIB_DIR/local-judge.sh"
#   local_judge_run "my-judge-id" "$RUBRIC" "$TEXT"
#   # Sets LOCAL_JUDGE_VERDICT (ALLOW|BLOCK), LOCAL_JUDGE_OUTCOME
#   # (allow|block|fail-open), LOCAL_JUDGE_REASON, LOCAL_JUDGE_MS,
#   # LOCAL_JUDGE_MODEL, and HOOK_LATENCY_MS. Always returns 0.

__LOCAL_JUDGE_LIB_DIR="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || __LOCAL_JUDGE_LIB_DIR=.
__LOCAL_JUDGE_LIB_DIR="$(CDPATH='' cd -- "${__LOCAL_JUDGE_LIB_DIR:-/}" && pwd)"

LOCAL_JUDGE_VERDICT="ALLOW"
LOCAL_JUDGE_OUTCOME="fail-open"
LOCAL_JUDGE_REASON="fail-open: not-run"
LOCAL_JUDGE_MS=0
LOCAL_JUDGE_MODEL="${AGENTBREW_JUDGE_MODEL:-qwen3:4b}"

__local_judge_record_perf() {
  [ "${AGENTBREW_JUDGE_PERF_LOG:-1}" = "0" ] && return 0
  local project="" dir="${PWD:-}"
  while [ -n "$dir" ] && [ "$dir" != "/" ]; do
    if [ -e "$dir/.git" ]; then
      project="${dir##*/}"
      break
    fi
    dir="${dir%/*}"
  done
  [ -n "$project" ] || project="${PWD##*/}"
  project="${project//[^A-Za-z0-9._-]/_}"
  [ -n "$project" ] || project="unknown"

  local redact="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/redact-patterns.txt"
  if [ -f "$redact" ]; then
    local re
    shopt -s nocasematch
    while IFS= read -r re || [ -n "$re" ]; do
      [ -n "$re" ] || continue
      if [[ "$project" =~ $re ]]; then
        project="redacted"
        break
      fi
    done <"$redact"
    shopt -u nocasematch
  fi

  local perf_dir="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/judge-perf"
  local month ts
  month="$(date -u +%Y-%m 2>/dev/null)" || return 0
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || return 0
  case "$month" in
    [0-9][0-9][0-9][0-9]-[0-9][0-9]) ;;
    *) return 0 ;;
  esac
  local sid="${HOOK_SESSION_ID:-}"
  if [ -z "$sid" ] && [ -n "${INPUT:-}" ]; then
    sid="$(json_get "$INPUT" '.session_id' 2>/dev/null || true)"
  fi
  sid="$(printf '%s' "$sid" | tr -cd 'A-Za-z0-9_-' | cut -c1-64)"

  (umask 077
  mkdir -p "$perf_dir" 2>/dev/null || return 0
  hook_jq -nc \
    --arg project "$project" \
    --arg ts "$ts" \
    --arg sid "$sid" \
    --arg key "judge:$1" \
    --argjson ms "${LOCAL_JUDGE_MS:-0}" \
    --arg model "$LOCAL_JUDGE_MODEL" \
    --arg outcome "$LOCAL_JUDGE_OUTCOME" \
    '{project:$project, ts:$ts, sid:$sid, ev:"judge", key:$key, ms:$ms, model:$model, outcome:$outcome}' \
    >>"$perf_dir/$month.jsonl" 2>/dev/null) || true
}

local_judge_run() {
  local judge_id="$1" rubric="$2" text="$3"
  local row="" fields=""
  if [ ! -r "$__LOCAL_JUDGE_LIB_DIR/local-judge.pl" ]; then
    LOCAL_JUDGE_VERDICT="ALLOW"
    LOCAL_JUDGE_OUTCOME="fail-open"
    LOCAL_JUDGE_REASON="fail-open: runner-missing"
    LOCAL_JUDGE_MS=0
    return 0
  fi

  row="$(printf '%s' "$text" | hook_jq -Rsc --arg judge "$judge_id" --arg rubric "$rubric" \
    '{judge:$judge, rubric:$rubric, text:.}' 2>/dev/null \
    | /usr/bin/perl "$__LOCAL_JUDGE_LIB_DIR/local-judge.pl" 2>/dev/null || true)"

  if [ -n "$row" ]; then
    fields="$(hook_jq -r 'select(type == "object") | [.verdict // "ALLOW", .outcome // "fail-open", (.ms // 0 | tostring), .model // "unknown", .reason // ""] | join("\t")' <<<"$row" 2>/dev/null || true)"
  fi
  if [ -z "$fields" ]; then
    LOCAL_JUDGE_VERDICT="ALLOW"
    LOCAL_JUDGE_OUTCOME="fail-open"
    LOCAL_JUDGE_REASON="fail-open: runner-error"
    LOCAL_JUDGE_MS=0
  else
    LOCAL_JUDGE_VERDICT="${fields%%$'\t'*}"
    local rest="${fields#*$'\t'}"
    LOCAL_JUDGE_OUTCOME="${rest%%$'\t'*}"
    rest="${rest#*$'\t'}"
    LOCAL_JUDGE_MS="${rest%%$'\t'*}"
    rest="${rest#*$'\t'}"
    LOCAL_JUDGE_MODEL="${rest%%$'\t'*}"
    LOCAL_JUDGE_REASON="${rest#*$'\t'}"
    case "$LOCAL_JUDGE_VERDICT" in
      ALLOW|BLOCK) ;;
      *) LOCAL_JUDGE_VERDICT="ALLOW"; LOCAL_JUDGE_OUTCOME="fail-open" ;;
    esac
  fi

  case "$LOCAL_JUDGE_MS" in ''|*[!0-9]*) LOCAL_JUDGE_MS=0 ;; esac
  HOOK_LATENCY_MS="$LOCAL_JUDGE_MS"
  __local_judge_record_perf "$judge_id"
  return 0
}

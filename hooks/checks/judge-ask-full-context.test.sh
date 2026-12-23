#!/bin/bash
# Fixture for hooks/checks/judge-ask-full-context.sh.
set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_DIR/../lib/stdin-json.sh"
SCRIPT="$__HOOK_DIR/judge-ask-full-context.sh"
STUB="$__HOOK_DIR/../fixtures/judge-ollama-stub.pl"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/judge-ask-context.XXXXXX")"
SERVER_PID=""
cleanup() {
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

export HOOK_DECISIONS_LOG="$TMP/decisions.jsonl"
export HOOK_REPORT_ONLY_FILE=/dev/null
export XDG_STATE_HOME="$TMP/state"
unset AGENTBREW_JUDGE_OLLAMA_URL AGENTBREW_JUDGE_MODEL AGENTBREW_JUDGE_TIMEOUT_MS HOOK_BYPASS_JUDGE_ASK_FULL_CONTEXT

PASS=0
FAIL=0
check() {
  if [ "$2" = "$3" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    echo "FAIL: $1 (expected [$2], got [$3])" >&2
  fi
}

start_stub() {
  stop_stub
  rm -f "$TMP/port" "$TMP/calls"
  /usr/bin/perl "$STUB" "$TMP/port" "$TMP/calls" "$1" "${2:-}" &
  SERVER_PID=$!
  for _ in $(seq 1 40); do
    [ -s "$TMP/port" ] && break
    sleep 0.05
  done
  export AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:$(head -n 1 "$TMP/port")"
}

stop_stub() {
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
  [ -z "$SERVER_PID" ] || wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=""
}

calls() {
  if [ -f "$TMP/calls" ]; then wc -l <"$TMP/calls" | tr -d ' '; else echo 0; fi
}

ask_event() {
  local session="$1" question="$2" opt_desc="$3"
  hook_jq -nc --arg s "$session" --arg q "$question" --arg d "$opt_desc" \
    '{hook_event_name:"PreToolUse",session_id:$s,tool_name:"AskUserQuestion",tool_input:{questions:[{question:$q,header:"Choice",multiSelect:false,options:[{label:"Approve",description:$d},{label:"Not yet",description:"Keep the draft as it is"}]}]}}'
}

# 1. Unexplained jargon + recorded BLOCK: exit 0, emits PreToolUse additionalContext.
start_stub block "zorp config is not explained"
OUT="$(ask_event s1 "Should we rotate the zorp config before enabling HMR?" "Rotate the zorp config" | /bin/bash "$SCRIPT" 2>"$TMP/err")"
check "BLOCK exits 0" "0" "$?"
grep -q 'WARN.*Ask needs full context' <<<"$OUT"
check "BLOCK warns on stderr" "0" "$?"
check "BLOCK emits PreToolUse additionalContext" "true" "$(hook_jq -se --arg event PreToolUse -f "$__HOOK_DIR/../../scripts/assert-warning-context.jq" <<<"$OUT" >/dev/null && echo true || echo false)"
check "BLOCK called model once" "1" "$(calls)"

# 2. Full-context ask + recorded ALLOW: exit 0, no warning.
start_stub allow "every term and option is explained"
OUT="$(ask_event s2 "Merge PR #12 now that all checks passed? Merging publishes the fix to main." "Merge PR #12 into main" | /bin/bash "$SCRIPT" 2>"$TMP/err")"
check "ALLOW silent" "0:" "$?:$OUT$(cat "$TMP/err")"

# 3. Other tools and empty questions never call the model.
start_stub block
OUT="$(hook_jq -nc '{hook_event_name:"PreToolUse",session_id:"s3",tool_name:"Bash",tool_input:{command:"git status"}}' | /bin/bash "$SCRIPT")"
OUT2="$(hook_jq -nc '{hook_event_name:"PreToolUse",session_id:"s3",tool_name:"AskUserQuestion",tool_input:{questions:[]}}' | /bin/bash "$SCRIPT")"
OUT3="$(ask_event s3 "Approve?" "Approve" | HOOK_BYPASS_JUDGE_ASK_FULL_CONTEXT=1 /bin/bash "$SCRIPT")"
check "non-ask and bypass make zero model calls" "0" "$(calls)"
stop_stub

# 4. Dead model server never blocks the question.
export AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:9"
OUT="$(ask_event s4 "Approve?" "Approve" | /bin/bash "$SCRIPT" 2>"$TMP/err")"
RC=$?
check "dead server allows question silently" "0:" "$RC:$OUT"
check "dead server prints no warning" "" "$(cat "$TMP/err")"

if [ "$FAIL" -gt 0 ]; then
  echo "judge-ask-full-context.test.sh: $FAIL failed, $PASS passed" >&2
  exit 1
fi
echo "judge-ask-full-context.test.sh: $PASS passed"

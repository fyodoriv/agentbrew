#!/bin/bash
# Fixture for hooks/checks/judge-plain-language-stop.sh.
set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_DIR/../lib/stdin-json.sh"
SCRIPT="$__HOOK_DIR/judge-plain-language-stop.sh"
STUB="$__HOOK_DIR/../fixtures/judge-ollama-stub.pl"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/judge-plain-stop.XXXXXX")"
SERVER_PID=""
cleanup() {
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

export HOOK_DECISIONS_LOG="$TMP/decisions.jsonl"
export HOOK_REPORT_ONLY_FILE=/dev/null
export XDG_STATE_HOME="$TMP/state"
unset AGENTBREW_JUDGE_OLLAMA_URL AGENTBREW_JUDGE_MODEL AGENTBREW_JUDGE_TIMEOUT_MS HOOK_BYPASS_JUDGE_PLAIN_LANGUAGE_STOP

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

LONG_REPLY="The deployment pipeline finished running all of the integration tests across every supported agent configuration on the staging cluster before it finally reported the results to the team."
SHORT_REPLY="Fixed the bug in hooks/manifest.yaml. All checks pass."

# 1. Short reply: pre-filter passes, zero model calls.
start_stub block
OUT="$(hook_jq -nc --arg m "$SHORT_REPLY" '{hook_event_name:"Stop",session_id:"s1",last_assistant_message:$m,stop_hook_active:false}' | /bin/bash "$SCRIPT" 2>"$TMP/err")"
check "short reply exits 0 with empty stdout" "" "$OUT"
check "short reply prints no warning" "" "$(cat "$TMP/err")"
check "short reply makes zero model calls" "0" "$(calls)"

# 2. Long reply + recorded BLOCK: warns on stderr, empty stdout on Stop, exits 0.
start_stub block "sentence is 36 words; split it into two steps"
OUT="$(hook_jq -nc --arg m "$LONG_REPLY" '{hook_event_name:"Stop",session_id:"s2",last_assistant_message:$m,stop_hook_active:false}' | /bin/bash "$SCRIPT" 2>"$TMP/err")"
check "long reply BLOCK still exits 0 with empty stdout" "" "$OUT"
check "long reply BLOCK warns once" "1" "$(grep -c 'WARN.*Plain-language check' "$TMP/err" || true)"
check "long reply BLOCK called model once" "1" "$(calls)"
check "decision log records warn with latencyMs" "true" "$(hook_jq -s 'any(.[]; .hookId == "judge-plain-language-stop" and .decision == "warn" and (.latencyMs | type == "number"))' "$HOOK_DECISIONS_LOG")"

# 3. Long reply + recorded ALLOW: silent allow.
start_stub allow "long technical name needs one sentence"
OUT="$(hook_jq -nc --arg m "$LONG_REPLY" '{hook_event_name:"Stop",session_id:"s3",last_assistant_message:$m,stop_hook_active:false}' | /bin/bash "$SCRIPT" 2>"$TMP/err")"
check "long reply ALLOW is silent" "" "$OUT$(cat "$TMP/err")"
check "long reply ALLOW called model once" "1" "$(calls)"

# 4. Transcript fallback when last_assistant_message is absent.
TRANSCRIPT="$TMP/transcript.jsonl"
hook_jq -nc --arg m "$LONG_REPLY" '{type:"assistant",message:{content:[{type:"text",text:$m}]}}' >"$TRANSCRIPT"
start_stub block "split the run-on sentence"
OUT="$(hook_jq -nc --arg t "$TRANSCRIPT" '{hook_event_name:"Stop",session_id:"s4",transcript_path:$t,stop_hook_active:false}' | /bin/bash "$SCRIPT" 2>"$TMP/err")"
check "transcript fallback warns" "1" "$(grep -c 'WARN.*Plain-language check' "$TMP/err" || true)"

# 5. stop_hook_active and bypass env var skip the model.
start_stub block
OUT="$(hook_jq -nc --arg m "$LONG_REPLY" '{hook_event_name:"Stop",session_id:"s5",last_assistant_message:$m,stop_hook_active:true}' | /bin/bash "$SCRIPT" 2>"$TMP/err")"
OUT2="$(hook_jq -nc --arg m "$LONG_REPLY" '{hook_event_name:"Stop",session_id:"s5",last_assistant_message:$m,stop_hook_active:false}' | HOOK_BYPASS_JUDGE_PLAIN_LANGUAGE_STOP=1 /bin/bash "$SCRIPT" 2>"$TMP/err2")"
check "stop_hook_active and bypass env skip model" "0" "$(calls)"
stop_stub

# 6. Dead model server fails open with exit 0 and no warning.
export AGENTBREW_JUDGE_OLLAMA_URL="http://127.0.0.1:9"
OUT="$(hook_jq -nc --arg m "$LONG_REPLY" '{hook_event_name:"Stop",session_id:"s6",last_assistant_message:$m,stop_hook_active:false}' | /bin/bash "$SCRIPT" 2>"$TMP/err")"
RC=$?
check "dead server exits 0 silently" "0:" "$RC:$OUT"
check "dead server prints no warning" "" "$(cat "$TMP/err")"
check "dead server logs fail-open allow" "true" "$(hook_jq -s 'any(.[]; .sessionId == "s6" and .decision == "allow" and (.reason | contains("fail-open")))' "$HOOK_DECISIONS_LOG")"

if [ "$FAIL" -gt 0 ]; then
  echo "judge-plain-language-stop.test.sh: $FAIL failed, $PASS passed" >&2
  exit 1
fi
echo "judge-plain-language-stop.test.sh: $PASS passed"

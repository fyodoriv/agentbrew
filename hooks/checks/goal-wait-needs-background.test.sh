#!/bin/bash
# Test fixture for checks/goal-wait-needs-background.sh
#
# Builds a state folder and fake transcripts, pipes Stop fixture JSON to the
# hook, and asserts the exit code and the block counter.
# Run: `bash goal-wait-needs-background.test.sh`.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/goal-wait-needs-background.sh"
PASS=0
FAIL=0
FAIL_DETAILS=()

ROOT="$(mktemp -d)" || { echo "mktemp failed" >&2; exit 2; }
[ -n "$ROOT" ] && [ -d "$ROOT" ] || { echo "no temp folder" >&2; exit 2; }
trap 'rm -rf "$ROOT"' EXIT
export RUN_GOAL_STATE_DIR="$ROOT/state"
mkdir -p "$RUN_GOAL_STATE_DIR"

expect() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" = "$expected" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected $expected, got $actual")
  fi
}
# run <session> <transcript> [env assignment] [last_assistant_message]
run() {
  jq -cn --arg s "$1" --arg p "$2" --arg m "${4:-}" \
    '{hook_event_name:"Stop",session_id:$s,transcript_path:$p} + (if $m == "" then {} else {last_assistant_message:$m} end)' |
    env "${3:-X=1}" bash "$SCRIPT" >/dev/null 2>&1
  echo $?
}
say() { jq -cn --arg t "$2" '{type:"assistant",message:{content:[{type:"text",text:$t}]}}' >>"$1"; }
bg_launch() {
  jq -cn --arg id "$2" '{type:"assistant",message:{content:[{type:"tool_use",id:$id,name:"Bash",input:{command:"sleep 1200",run_in_background:true}}]}}' >>"$1"
  jq -cn --arg id "$2" '{type:"user",message:{content:[{type:"tool_result",tool_use_id:$id,content:"Command running in background with ID: b1abc. Output is being written to: /tmp/x"}]}}' >>"$1"
}
bg_done() {
  jq -cn --arg id "$2" '{type:"user",message:{content:("<task-notification><tool-use-id>" + $id + "</tool-use-id><status>completed</status></task-notification>")}}' >>"$1"
}
blocks() { cat "$RUN_GOAL_STATE_DIR/$1.waitblocks" 2>/dev/null || echo none; }

WAIT="$ROOT/wait.jsonl"
say "$WAIT" "PR 482: 8 gate jobs still queued. Waiting on CI."

expect "no contract allows" 0 "$(run s0 "$WAIT")"

touch "$RUN_GOAL_STATE_DIR/s1.contract.md"
expect "waiting on CI with nothing in the background blocks" 2 "$(run s1 "$WAIT")"
expect "the first block is counted" 1 "$(blocks s1)"
expect "a second identical Stop blocks again" 2 "$(run s1 "$WAIT")"
expect "after two blocks the hook gives up" 0 "$(run s1 "$WAIT")"
expect "the counter stays at the limit" 2 "$(blocks s1)"

touch "$RUN_GOAL_STATE_DIR/s2.contract.md"
RUNNING="$ROOT/running.jsonl"
say "$RUNNING" "Checks are running."
bg_launch "$RUNNING" tu_sleep
say "$RUNNING" "Waiting on CI: one background sleep runs, no GitHub calls."
printf '1\n' >"$RUN_GOAL_STATE_DIR/s2.waitblocks"
expect "a running background sleep allows" 0 "$(run s2 "$RUNNING")"
expect "a running background sleep clears the counter" none "$(blocks s2)"

touch "$RUN_GOAL_STATE_DIR/s3.contract.md"
ENDED="$ROOT/ended.jsonl"
bg_launch "$ENDED" tu_old
bg_done "$ENDED" tu_old
say "$ENDED" "The checks are still pending."
expect "a finished background sleep no longer allows a wait" 2 "$(run s3 "$ENDED")"

# A foreground Bash call is not background work, even with the same text.
touch "$RUN_GOAL_STATE_DIR/s4.contract.md"
FG="$ROOT/fg.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",id:"tu_fg",name:"Bash",input:{command:"gh pr checks 1"}}]}}' >>"$FG"
jq -cn '{type:"user",message:{content:[{type:"tool_result",tool_use_id:"tu_fg",content:"Command running in background with ID: fake"}]}}' >>"$FG"
say "$FG" "Waiting for the hosted checks."
expect "a foreground call that prints a background line does not count" 2 "$(run s4 "$FG")"

touch "$RUN_GOAL_STATE_DIR/s5.contract.md"
for text in \
  "All checks passed; merged PR 482." \
  "Goal check 3/5 ✅ the build is green." \
  "Waiting on your answer to the question above." \
  "I will check CI later." \
  "The circuit is waiting for the build-up of charge." \
  "Waiting for the pipeline owner to reply." \
  "Waiting on the gatekeeper." \
  "I am waiting for a checkup slot."; do
  T="$ROOT/other.jsonl"; : >"$T"; say "$T" "$text"
  expect "no CI wait allows: $text" 0 "$(run s5 "$T")"
done

touch "$RUN_GOAL_STATE_DIR/s6.contract.md"
for text in \
  "Still waiting for CI." \
  "CI is queued." \
  "The gate jobs are still running." \
  "waiting on the workflow run"; do
  T="$ROOT/w6.jsonl"; : >"$T"; say "$T" "$text"
  rm -f "$RUN_GOAL_STATE_DIR/s6.waitblocks"
  expect "a CI wait blocks: $text" 2 "$(run s6 "$T")"
done

touch "$RUN_GOAL_STATE_DIR/s7.contract.md"
QUIET="$ROOT/quiet.jsonl"
say "$QUIET" "Done for now."
expect "the host's last_assistant_message wins over the transcript" 2 "$(run s7 "$QUIET" X=1 "Waiting on CI for PR 9.")"

# Bypass on a fresh session with no blocks yet: without the bypass it blocks.
touch "$RUN_GOAL_STATE_DIR/s9.contract.md"
expect "bypass allows a fresh blocking case" 0 "$(run s9 "$WAIT" HOOK_BYPASS_GOAL_WAIT_NEEDS_BACKGROUND=1)"
expect "bypass writes no counter" none "$(blocks s9)"
expect "the same case blocks without the bypass" 2 "$(run s9 "$WAIT")"

# The block message names the exact next step.
touch "$RUN_GOAL_STATE_DIR/s10.contract.md"
MSG="$(jq -cn --arg p "$WAIT" '{hook_event_name:"Stop",session_id:"s10",transcript_path:$p}' | bash "$SCRIPT" 2>&1 >/dev/null)"
for want in "run_in_background: true" "sleep 1200" "never calls GitHub" "Host forbids polling" "never enable auto-merge"; do
  case "$MSG" in *"$want"*) PASS=$((PASS + 1)) ;; *) FAIL=$((FAIL + 1)); FAIL_DETAILS+=("block message names: $want") ;; esac
done

# A corrupt counter reads as zero blocks.
touch "$RUN_GOAL_STATE_DIR/s11.contract.md"
printf 'x\n' >"$RUN_GOAL_STATE_DIR/s11.waitblocks"
expect "a corrupt counter still blocks" 2 "$(run s11 "$WAIT")"
expect "a corrupt counter is reset to one block" 1 "$(blocks s11)"

# No assistant text at all: nothing waits.
touch "$RUN_GOAL_STATE_DIR/s12.contract.md"
TOOLS="$ROOT/tools.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",id:"tu_x",name:"Read",input:{file_path:"/x"}}]}}' >"$TOOLS"
expect "a transcript with no assistant text allows" 0 "$(run s12 "$TOOLS")"
touch "$RUN_GOAL_STATE_DIR/s8.contract.md"
expect "a missing transcript allows" 0 "$(run s8 "$ROOT/missing.jsonl")"
expect "an unsafe session id allows" 0 "$(run '../s1' "$WAIT")"

echo "goal-wait-needs-background: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  printf '  %s\n' "${FAIL_DETAILS[@]}"
  exit 1
fi

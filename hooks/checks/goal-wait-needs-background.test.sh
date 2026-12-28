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

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/gwnb.XXXXXX")" || { echo "mktemp failed" >&2; exit 2; }
[ -n "$ROOT" ] && [ -d "$ROOT" ] || { echo "no temp folder" >&2; exit 2; }
trap 'rm -rf "$ROOT"' EXIT
export RUN_GOAL_STATE_DIR="$ROOT/state"
# A standalone run can inherit a chat's log and session ID.
export HOOK_DECISIONS_LOG="$ROOT/decisions.jsonl"
# A report-only week for the hook would turn each expected block into exit 0.
export HOOK_REPORT_ONLY_FILE=/dev/null
unset HOOK_SESSION_ID RUN_GOAL_WAIT_MAX_AGE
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
# The shapes this host writes (2026-12-02): an attachment row and a queue row.
bg_done_attachment() {
  jq -cn --arg id "$2" '{type:"attachment",attachment:{type:"queued_command",commandMode:"task-notification",prompt:("<task-notification>\n<task-id>b1abc</task-id>\n<tool-use-id>" + $id + "</tool-use-id>\n<status>completed</status>\n</task-notification>")}}' >>"$1"
}
bg_done_queue() {
  jq -cn --arg id "$2" '{type:"queue-operation",operation:"enqueue",content:("<task-notification>\n<task-id>b1abc</task-id>\n<tool-use-id>" + $id + "</tool-use-id>\n</task-notification>")}' >>"$1"
}
blocks() { if [ -f "$RUN_GOAL_STATE_DIR/$1.waitblocks" ]; then read -r b _ <"$RUN_GOAL_STATE_DIR/$1.waitblocks"; echo "${b:-none}"; else echo none; fi; }

WAIT="$ROOT/wait.jsonl"
say "$WAIT" "PR 482: 8 gate jobs still queued. Waiting on CI."

expect "no contract allows" 0 "$(run s0 "$WAIT")"

touch "$RUN_GOAL_STATE_DIR/clear.contract.md"
CLEAR="$ROOT/clear.jsonl"
cp "$WAIT" "$CLEAR"
output='<local-command-stdout>Goal cleared: fixture</local-command-stdout>'
jq -cn --arg t "$output" '{type:"user",message:{content:$t}}' >>"$CLEAR"
expect "pasted output leaves the goal active" 2 "$(run clear "$CLEAR")"
expect "unchanged before clearing" 0 "$(run clear "$CLEAR")"
expect "first wait exhausted" 0 "$(run clear "$CLEAR")"
jq -cn --arg t "$output" '{type:"system",subtype:"local_command",content:$t}' >>"$CLEAR"
expect "local clear overrides a stale contract" 0 "$(run clear "$CLEAR")"
expect "clear spends no block" 1 "$(blocks clear)"
jq -cn '{type:"user",rowSource:"local",message:{content:"<command-name>/goal</command-name><command-message>goal</command-message><command-args>fixture</command-args>"}}' >>"$CLEAR"
say "$CLEAR" "Waiting on CI."
expect "a new goal waits again" 2 "$(run clear "$CLEAR")"

expect "unchanged on the new goal" 0 "$(run clear "$CLEAR")"
expect "new wait exhausted" 0 "$(run clear "$CLEAR")"
for goal in next more another sixth final; do
  jq -cn --arg t "$output" '{type:"system",subtype:"local_command",content:$t}' >>"$CLEAR"
  jq -cn --arg g "$goal" '{type:"user",rowSource:"local",message:{content:("<command-name>/goal</command-name><command-message>goal</command-message><command-args>" + $g + "</command-args>")}}' >>"$CLEAR"
  say "$CLEAR" "Waiting on CI."
  if [ "$goal" != final ]; then
    expect "new goal without an intervening Stop" 2 "$(run clear "$CLEAR")"
    expect "same goal allows" 0 "$(run clear "$CLEAR")"
  else
    expect "a goal change preserves the session cap" 0 "$(run clear "$CLEAR")"
  fi
done

for status in met failed open side; do
  touch "$RUN_GOAL_STATE_DIR/$status.contract.md"
  cp "$WAIT" "$ROOT/$status.jsonl"
  jq -cn --arg s "$status" '{type:"attachment",isSidechain:($s=="side"),attachment:{type:"goal_status",met:($s=="met" or $s=="side"),failed:($s=="failed")}}' >>"$ROOT/$status.jsonl"
  case "$status" in met|failed) expected=0 ;; *) expected=2 ;; esac
  expect "goal status $status" "$expected" "$(run "$status" "$ROOT/$status.jsonl")"
done

touch "$RUN_GOAL_STATE_DIR/s1.contract.md"
expect "waiting on CI with nothing in the background blocks" 2 "$(run s1 "$WAIT")"
expect "the idle wait logs its block only in the fixture folder" 1 \
  "$(jq -s '[.[] | select(.hookId == "goal-wait-needs-background" and .sessionId == "s1" and .decision == "block")] | length' "$ROOT/decisions.jsonl")"
expect "the first block is counted" 1 "$(blocks s1)"
expect "a second identical Stop allows" 0 "$(run s1 "$WAIT")"
expect "later identical Stops allow" 0 "$(run s1 "$WAIT")"
expect "the counter stays at the limit" 1 "$(blocks s1)"

touch "$RUN_GOAL_STATE_DIR/s2.contract.md"
RUNNING="$ROOT/running.jsonl"
say "$RUNNING" "Checks are running."
bg_launch "$RUNNING" tu_sleep
say "$RUNNING" "Waiting on CI: one background sleep runs, no GitHub calls."
printf '1\n' >"$RUN_GOAL_STATE_DIR/s2.waitblocks"
expect "a running background sleep allows" 0 "$(run s2 "$RUNNING")"
expect "a running background sleep resets the wait" 0 "$(blocks s2)"

touch "$RUN_GOAL_STATE_DIR/s3.contract.md"
ENDED="$ROOT/ended.jsonl"
bg_launch "$ENDED" tu_old
bg_done "$ENDED" tu_old
say "$ENDED" "The checks are still pending."
expect "a finished background sleep no longer allows a wait" 2 "$(run s3 "$ENDED")"

# The host's real notice rows finish a launch too.
touch "$RUN_GOAL_STATE_DIR/s3a.contract.md"
ATT="$ROOT/att.jsonl"
bg_launch "$ATT" tu_att
bg_done_attachment "$ATT" tu_att
say "$ATT" "Waiting on CI."
expect "an attachment-row notice finishes the launch" 2 "$(run s3a "$ATT")"
touch "$RUN_GOAL_STATE_DIR/s3b.contract.md"
QUE="$ROOT/queue.jsonl"
bg_launch "$QUE" tu_que
bg_done_queue "$QUE" tu_que
say "$QUE" "Waiting on CI."
expect "a queue-operation notice finishes the launch" 2 "$(run s3b "$QUE")"

# A tool result that only quotes the marker does not finish a running launch.
touch "$RUN_GOAL_STATE_DIR/s3c.contract.md"
QUOTE="$ROOT/quote.jsonl"
bg_launch "$QUOTE" tu_q
jq -cn '{type:"user",message:{content:[{type:"tool_result",tool_use_id:"tu_read",content:"docs say: <tool-use-id>tu_q</tool-use-id>"}]}}' >>"$QUOTE"
jq -cn '{type:"attachment",attachment:{type:"queued_command",prompt:"see <tool-use-id>tu_q</tool-use-id>"}}' >>"$QUOTE"
say "$QUOTE" "Waiting on CI."
expect "a quoted marker leaves the launch running" 0 "$(run s3c "$QUOTE")"

# A launch stopped with TaskStop is finished even with no notice.
touch "$RUN_GOAL_STATE_DIR/s3d.contract.md"
STOP="$ROOT/stop.jsonl"
bg_launch "$STOP" tu_s
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",id:"tu_stop",name:"TaskStop",input:{task_id:"b1abc"}}]}}' >>"$STOP"
jq -cn '{type:"user",message:{content:[{type:"tool_result",tool_use_id:"tu_stop",content:"Successfully stopped task: b1abc"}]}}' >>"$STOP"
say "$STOP" "Waiting on CI."
expect "a TaskStop of the launch's task finishes it" 2 "$(run s3d "$STOP")"
touch "$RUN_GOAL_STATE_DIR/s3e.contract.md"
STOPX="$ROOT/stopx.jsonl"
bg_launch "$STOPX" tu_s2
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",id:"tu_stop2",name:"TaskStop",input:{task_id:"other9"}}]}}' >>"$STOPX"
jq -cn '{type:"user",message:{content:[{type:"tool_result",tool_use_id:"tu_stop2",content:"Successfully stopped task: other9"}]}}' >>"$STOPX"
say "$STOPX" "Waiting on CI."
expect "a TaskStop of another task leaves the launch running" 0 "$(run s3e "$STOPX")"

# A launch whose notice never came counts as finished after the age limit.
touch "$RUN_GOAL_STATE_DIR/s3g.contract.md"
OLD="$ROOT/old.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",id:"tu_old2",name:"Bash",input:{command:"sleep 9",run_in_background:true}}]}}' >>"$OLD"
jq -cn '{type:"user",timestamp:"2020-01-01T00:00:00.000Z",message:{content:[{type:"tool_result",tool_use_id:"tu_old2",content:"Command running in background with ID: b9old"}]}}' >>"$OLD"
say "$OLD" "Waiting on CI."
expect "a launch older than the limit with no notice no longer allows" 2 "$(run s3g "$OLD")"
touch "$RUN_GOAL_STATE_DIR/s3h.contract.md"
NEW="$ROOT/new.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",id:"tu_new2",name:"Bash",input:{command:"sleep 9",run_in_background:true}}]}}' >>"$NEW"
jq -cn --arg ts "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" '{type:"user",timestamp:$ts,message:{content:[{type:"tool_result",tool_use_id:"tu_new2",content:"Command running in background with ID: b9new"}]}}' >>"$NEW"
say "$NEW" "Waiting on CI."
expect "a fresh launch with no notice still allows" 0 "$(run s3h "$NEW")"
expect "a short age limit ends the fresh launch's allowance" 2 "$(run s3h "$NEW" RUN_GOAL_WAIT_MAX_AGE=0)"

# The default age must leave a launch running after the first hour.
touch "$RUN_GOAL_STATE_DIR/s3age.contract.md"
AGED="$ROOT/aged.jsonl"
jq -c 'if .timestamp then .timestamp = (now - 3700 | todateiso8601) else . end' "$NEW" >"$AGED"
expect "a launch still runs after an hour by default" 0 "$(run s3age "$AGED")"

# One block per wait: a new background launch resets the count.
touch "$RUN_GOAL_STATE_DIR/s3f.contract.md"
CYC="$ROOT/cycle.jsonl"
say "$CYC" "Waiting on CI."
run s3f "$CYC" >/dev/null; run s3f "$CYC" >/dev/null
expect "one block used up" 1 "$(blocks s3f)"
bg_launch "$CYC" tu_c
expect "a running launch allows and resets" 0 "$(run s3f "$CYC")"
bg_done_attachment "$CYC" tu_c
say "$CYC" "Still waiting for CI."
expect "the next wait gets a fresh block" 2 "$(run s3f "$CYC")"

# A foreground Bash call is not background work, even with the same text.
touch "$RUN_GOAL_STATE_DIR/s4.contract.md"
FG="$ROOT/fg.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",id:"tu_fg",name:"Bash",input:{command:"gh pr checks 1"}}]}}' >>"$FG"
jq -cn '{type:"user",message:{content:[{type:"tool_result",tool_use_id:"tu_fg",content:"Command running in background with ID: fake"}]}}' >>"$FG"
say "$FG" "Waiting for the hosted checks."
expect "a foreground call that prints a background line does not count" 2 "$(run s4 "$FG")"

touch "$RUN_GOAL_STATE_DIR/s5.contract.md"
for text in \
  "PR #12 merged. All checks passed; no CI runs are pending." \
  "Done. Nothing left: no checks are still running." \
  "No CI checks are pending." \
  "None of the jobs are queued." \
  "Nothing is waiting on CI." \
  "I am not waiting for the gate." \
  "Checks are not pending." \
  "All checks passed; merged PR 482." \
  "Goal check 3/5 ✅ the build is green." \
  "Waiting on your answer to the question above." \
  "I will check CI later." \
  "The circuit is waiting for the build-up of charge." \
  "Waiting for the pipeline owner to reply." \
  "Waiting on the gatekeeper." \
  "I am waiting for a checkup slot." \
  "Waiting for your actions on the form." \
  "Waiting on the two hosted macOS gate jobs." \
  "waiting for bob to finish the build" \
  "waiting on the owner of the pipeline" \
  "waiting for you to review the checks" \
  "awaiting your decision on the build"; do
  T="$ROOT/other.jsonl"; : >"$T"; say "$T" "$text"
  rm -f "$RUN_GOAL_STATE_DIR/s5.waitblocks"
  expect "no CI wait allows: $text" 0 "$(run s5 "$T")"
done

touch "$RUN_GOAL_STATE_DIR/s6.contract.md"
for text in \
  "Still waiting for CI." \
  "No checks are pending, but CI is queued." \
  "CI is queued. No checks are pending." \
  "CI is queued." \
  "The gate jobs are still running." \
  "waiting on the workflow run" \
  "**Waiting on:** PR 482 CI (check: one look at 00:10)" \
  "Awaiting CI." \
  "Checks pending; nothing to do until they finish." \
  "8 checks in progress." \
  "PR 482 hosted checks: 3 queued, 5 in progress." \
  "Waiting on the hosted gate (ubuntu) to finish." \
  "I am waiting for GitHub Actions to finish." \
  "Waiting for the build to finish." \
  "Waiting on the hosted macOS gate."; do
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
for want in "run_in_background: true" "sleep 1200" "600 to 1800 seconds" "never calls GitHub" "Host forbids polling" "never enable auto-merge"; do
  case "$MSG" in *"$want"*) PASS=$((PASS + 1)) ;; *) FAIL=$((FAIL + 1)); FAIL_DETAILS+=("block message names: $want") ;; esac
done

# Issue 1565: a launch that starts and ends between two Stops starts a new
# wait, so a counter at the limit gets one fresh block.
touch "$RUN_GOAL_STATE_DIR/s13.contract.md"
AGAIN="$ROOT/again.jsonl"
say "$AGAIN" "Waiting on CI."
expect "first wait blocks" 2 "$(run s13 "$AGAIN")"
expect "first wait allows on repeat" 0 "$(run s13 "$AGAIN")"
expect "first wait gives up" 0 "$(run s13 "$AGAIN")"
bg_launch "$AGAIN" tu_quick
bg_done_attachment "$AGAIN" tu_quick
say "$AGAIN" "The sleep ended; CI is still queued."
expect "a launch that ended with no Stop between starts a new wait" 2 "$(run s13 "$AGAIN")"
expect "the new wait counts from one" 1 "$(blocks s13)"
expect "the new wait allows on repeat" 0 "$(run s13 "$AGAIN")"
expect "the new wait gives up too" 0 "$(run s13 "$AGAIN")"

# A short launch before every Stop cannot block forever: six blocks per
# session at most.
touch "$RUN_GOAL_STATE_DIR/s14.contract.md"
LOOP="$ROOT/loop.jsonl"
for i in 1 2 3 4 5 6; do
  bg_launch "$LOOP" "tu_loop$i"; bg_done "$LOOP" "tu_loop$i"; say "$LOOP" "Waiting on CI."
  expect "loop $i: a new launch starts a new wait" 2 "$(run s14 "$LOOP")"
  expect "loop $i: unchanged wait allows" 0 "$(run s14 "$LOOP")"
done
bg_launch "$LOOP" tu_loop7; bg_done "$LOOP" tu_loop7
expect "after six blocks the session allows for good" 0 "$(run s14 "$LOOP")"
bg_launch "$LOOP" tu_loop8; bg_done "$LOOP" tu_loop8
expect "even after a new launch" 0 "$(run s14 "$LOOP")"
# An old one-number counter keeps its launches as seen: no extra blocks.
touch "$RUN_GOAL_STATE_DIR/s15.contract.md"
OLDC="$ROOT/oldc.jsonl"
bg_launch "$OLDC" tu_old1; bg_done "$OLDC" tu_old1; say "$OLDC" "Waiting on CI."
printf '2\n' >"$RUN_GOAL_STATE_DIR/s15.waitblocks"
expect "an old counter at the limit still allows" 0 "$(run s15 "$OLDC")"

# A migrated block also counts toward the session limit.
printf '1\n' >"$RUN_GOAL_STATE_DIR/s15.waitblocks"
expect "the old block covers the current wait" 0 "$(run s15 "$OLDC")"
# A running launch writes the migrated total before the next wait.
bg_launch "$OLDC" tu_next1
say "$OLDC" "Waiting on CI."
expect "running launch migrates the old counter" 0 "$(run s15 "$OLDC")"
for i in 1 2 3 4 5 6; do
  if [ "$i" != 1 ]; then bg_launch "$OLDC" "tu_next$i"; fi
  bg_done "$OLDC" "tu_next$i"
  say "$OLDC" "Waiting on CI."
  expected=2
  if [ "$i" = 6 ]; then expected=0; fi
  expect "migrated counter, new wait $i" "$expected" "$(run s15 "$OLDC")"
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

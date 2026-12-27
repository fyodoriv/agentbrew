#!/bin/bash
# Test fixture for checks/poll-loop-hint.sh
#
# A command that can sleep over 60 seconds in the foreground is moved to the
# background (updatedInput). It is refused when the hook cannot move it.
# A shorter until/while sleep loop exits 0 with the hint as PreToolUse
# additionalContext; every other case exits 0 and prints nothing.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/poll-loop-hint.sh"
HOOK_DECISIONS_LOG="${HOOK_DECISIONS_LOG:-$(mktemp "${TMPDIR:-/tmp}/poll-loop-hint-log.XXXXXX")}"
export HOOK_DECISIONS_LOG
PASS=0
FAIL=0
FAIL_DETAILS=()

# run_case <label> <expect: hint|silent> <command> [run_in_background]
run_case() {
  local label="$1" expect="$2" cmd="$3" bg="${4:-false}" out rc=0
  out="$(jq -nc --arg cmd "$cmd" --argjson bg "$bg" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$cmd,run_in_background:$bg}}' |
    bash "$SCRIPT" 2>/dev/null)" || rc=$?
  if [ "$rc" != 0 ]; then
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected exit 0, got $rc"); return
  fi
  if [ "$expect" = hint ]; then
    if printf '%s' "$out" | jq -e '.hookSpecificOutput.hookEventName == "PreToolUse"
        and (.hookSpecificOutput.additionalContext | test("run_in_background") and test("ci-watch-fail-fast.sh <run-id>") and test("wait <pid>") and test("poll interval"))
        and (.hookSpecificOutput | has("permissionDecision") | not)' >/dev/null 2>&1; then
      PASS=$((PASS + 1))
    else
      FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected hint JSON, got '$out'")
    fi
  else
    if [ -z "$out" ]; then PASS=$((PASS + 1)); else
      FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected silence, got '$out'"); fi
  fi
}

# run_moved <label> <command> [tool timeout ms]
# The whole tool input comes back with run_in_background and a time limit of at
# most 7200000 ms, and no permission decision, so the normal permission check still runs.
run_moved() {
  local label="$1" cmd="$2" ms="${3:-}" input out rc=0
  input="$(jq -nc --arg cmd "$cmd" --arg ms "$ms" \
    '{command:$cmd,description:"d"} + (if $ms == "" then {} else {timeout:($ms|tonumber)} end)')"
  out="$(jq -nc --argjson i "$input" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:$i}' |
    bash "$SCRIPT" 2>/dev/null)" || rc=$?
  if [ "$rc" = 0 ] && printf '%s' "$out" | jq -e --argjson i "$input" \
      '.hookSpecificOutput | .hookEventName == "PreToolUse"
        and .updatedInput == ($i + {run_in_background:true, timeout:.updatedInput.timeout})
        and .updatedInput.timeout >= 1800000 and .updatedInput.timeout <= 7200000
        and (has("permissionDecision") | not)
        and (.additionalContext | test("background") and test("completion notice") and test("cd and export"))' >/dev/null 2>&1; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected a move to the background, got rc=$rc, out: $out")
  fi
}

# run_block <label> <command> [tool timeout ms]
run_block() {
  local label="$1" cmd="$2" ms="${3:-}" err rc=0
  err="$(jq -nc --arg cmd "$cmd" --arg ms "$ms" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:({command:$cmd} + (if $ms == "" then {} else {timeout:($ms|tonumber)} end))}' |
    bash "$SCRIPT" 2>&1 >/dev/null)" || rc=$?
  # Native parity links the fixture's lib to the real hook's lib.
  # Compare the files and exclude only the installation path from the limit.
  local watcher guidance
  watcher="${err#*bash }"
  watcher="${watcher%% <run-id>*}"
  guidance="${err/"$watcher"/ci-watch-fail-fast.sh}"
  if [ "$rc" = 2 ] && [ "${#guidance}" -lt 400 ] && [[ "$err" == *"timeout to 60000 ms or less"* && "$err" == *"run_in_background: true"* &&
    "$watcher" == /*/ci-watch-fail-fast.sh && "$watcher" -ef "${SCRIPT%/*}/../lib/ci-watch-fail-fast.sh" &&
    "$err" == *"bash $watcher <run-id>"* && "$err" == *"No step ran"* && "$err" == *"wait separately"* &&
    "$err" != *"$cmd"* ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected refusal and separate wait guidance, got rc=$rc, stderr: $err")
  fi
}

# G15: interpreter data is not a wait. Only the actual wait needs to move.
run_case "isolated interpreter data" silent "python3 -I -c 'label = \"sleep 90\"'"
run_case "independent steps without a wait" silent "true && true"
run_moved "long wait between steps" "true && sleep 90 && true"
run_case "separate background wait" silent "sleep 90" true

# Loops with no fixed end, or over 60 seconds in total → refused.
run_block "until loop with sleep" 'until gh pr view 5 --json state | grep -q MERGED; do sleep 10; done'
run_block "while loop with sleep" 'while ! curl -sf localhost:3000; do sleep 2; done; echo up'
run_block "multi-line loop after cd" $'cd ~/x && until tail -3 log | grep -E "done|fail"; do\n  sleep 30\ndone'
run_block "while true with sleep later in body" 'while true; do test -f out.txt && break; echo waiting; sleep 5; done'
run_block "sleep after an inner for loop ends" 'while true; do for f in *.log; do wc -l "$f"; done; sleep 5; done'
run_block "do on its own line" $'until make\ndo sleep 5\ndone'
run_moved "for over a seq" 'for i in $(seq 1 40); do gh pr checks 5 && break; sleep 30; done'
run_moved "for over a brace range" $'for i in {1..10}\ndo\n  sleep 10\ndone'
run_moved "for over words" 'for i in 1 2 3; do sleep 1m; done'
run_moved "C-style for" 'for ((i=0; i<30; i++)); do sleep 5; done'
run_block "one long sleep in a for over a variable" 'for pr in $PRS; do sleep 300; done'
run_block "2>&1 is not a background job" 'until make 2>&1; do sleep 5; done && echo ok'
run_block "a tool timeout over 60 seconds" 'until test -f x; do sleep 5; done' 600000

# A tool timeout of 60 seconds or less caps the call → hint.
out="$(jq -nc '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"until test -f x; do sleep 5; done",timeout:60000}}' | bash "$SCRIPT" 2>/dev/null)"; rc=$?
if [ "$rc" = 0 ] && printf '%s' "$out" | jq -e '.hookSpecificOutput.additionalContext | test("run_in_background")' >/dev/null 2>&1; then
  PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("capped tool timeout: rc=$rc out='$out'"); fi

# Detached watchers are never refused.
run_case "loop detached with &" hint '(until test -f x; do sleep 5; done; echo ok) > log 2>&1 &'
run_case "nohup loop" hint 'nohup ./watch.sh & while true; do sleep 100; done'
run_case "detached for loop" silent 'for i in $(seq 100); do sleep 60; done >log &'

run_block "sleep in a case arm" 'while true; do case "$(cat st)" in ok) break;; *) sleep 30;; esac; done'
run_block "sleep infinity" 'for i in 1; do sleep infinity; done'
run_block "endless C-style for" 'for ((;;)); do sleep 1; done'
run_moved "seq with a step over the limit" 'for i in $(seq 0 10 100); do sleep 10; done'
run_case "seq with a step at the limit" silent 'for i in $(seq 0 10 50); do sleep 10; done'
run_moved "C-style <= over the limit" 'for ((i=1; i<=13; i++)); do sleep 5; done'
run_case "C-style < at the limit" silent 'for ((i=1; i<13; i++)); do sleep 5; done'
run_case "stepped loop at the limit" silent 'for ((i=0; i<60; i+=10)); do sleep 10; done'
run_case "multiline stepped loop at the limit" silent $'for ((i=0; i<60; i+=10)); do\n  sleep 10\ndone'
run_moved "multiline stepped loop over the limit" $'for ((i=0; i<61; i+=10)); do\n  sleep 10\ndone'
run_case "stepped inclusive limit" silent 'for ((i=5; i<=55; i+=10)); do sleep 10; done'
run_moved "stepped loop partial final step" 'for ((i=0; i<61; i+=10)); do sleep 10; done'
run_moved "stepped loop plus another sleep" 'for ((i=0; i<60; i+=10)); do sleep 10; done; sleep 1'
run_moved "counter changes inside loop" 'for ((i=0; i<60; i+=10)); do sleep 10; i=0; done'
run_moved "different step variable" 'for ((i=0; i<60; j+=10)); do sleep 10; done'

# The hook fails open: a missing parser never refuses, and the parser has a
# time limit.
BROKEN="$(mktemp -d "${TMPDIR:-/tmp}/poll-loop-hint.XXXXXX")"
HOOKS_DIR="$(dirname "$(dirname "$SCRIPT")")"
cp "$SCRIPT" "$BROKEN/"
# Copy the shell libraries only. `lib` can be a symlink to the real folder, so
# a copy of the folder followed by `rm` would delete the real parser.
mkdir "$BROKEN/lib"
cp "$HOOKS_DIR"/lib/*.sh "$BROKEN/lib/"
out="$(jq -nc '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"until x; do sleep 5; done"}}' |
  bash "$BROKEN/poll-loop-hint.sh" 2>/dev/null)"; rc=$?
rm -rf "$BROKEN"
if [ "$rc" = 0 ] && [ -z "$out" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("missing parser: rc=$rc out='$out'"); fi

# A command that never ends on stdin stands in for one that is slow to parse.
started=$SECONDS
{ (sleep 4; echo x) 2>/dev/null | perl "$HOOKS_DIR/lib/shell-code-only.pl" --sleep-seconds >/dev/null; } 2>/dev/null
rc=$?
if [ "$rc" != 0 ] && [ $((SECONDS - started)) -le 6 ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("parser time limit: rc=$rc"); fi

# A long sleep outside a loop costs the same time (issue 2719).
run_moved "single long sleep" 'sleep 600; gh pr checks 1'
run_moved "long sleep after cd" 'cd ~/x && sleep 2m && tail log'
run_moved "short sleeps that add up" 'sleep 45; gh pr checks 1; sleep 45'
run_block "sleep infinity without a loop" 'sleep infinity'
run_moved "long sleep after a loop ends" 'while read -r f; do echo "$f"; done < list.txt; sleep 90'
run_moved "long sleep with a tool timeout over 60 seconds" 'sleep 90' 600000
run_case "long sleep capped by the tool timeout" silent 'timeout 30 sleep 600'
run_case "long sleep detached with &" silent 'sleep 600 &'
run_case "long sleep in the background" silent 'sleep 600; gh pr checks 1' true
run_case "long sleep as text" silent 'echo "sleep 600"'

# The hook keeps the refusal when it cannot move the call safely.
# A test run in the background has its own limits, so a person must split it.
run_block "wait then a test run" 'sleep 90 && npm test'
run_block "test run inside a wait loop" 'until npx vitest run src/a.test.ts; do sleep 30; done'
export CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1
run_block "background tasks switched off" 'sleep 90; gh pr checks 1'
unset CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
# A report-only week moves nothing: the call runs as written.
report="$(mktemp "${TMPDIR:-/tmp}/poll-loop-hint-report.XXXXXX")"
printf 'hook\tsince\tuntil\npoll-loop-hint\t2000-01-01\t2999-01-01\n' >"$report"
export HOOK_REPORT_ONLY_FILE="$report"
run_case "report-only week" silent 'sleep 90'
unset HOOK_REPORT_ONLY_FILE
rm -f "$report"

# A moved call gets a time limit that fits the wait, plus 1800 s for the rest.
run_limit() { # <label> <command> <expected timeout ms> [tool timeout ms]
  local got
  got="$(jq -nc --arg cmd "$2" --arg ms "${4:-}" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:({command:$cmd} + (if $ms == "" then {} else {timeout:($ms|tonumber)} end))}' |
    bash "$SCRIPT" 2>/dev/null | jq -r '.hookSpecificOutput.updatedInput.timeout')"
  if [ "$got" = "$3" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$1: expected timeout $3, got '$got'"); fi
}
run_limit "short wait" 'sleep 90' 1890000
run_limit "an hour of waiting" 'sleep 3600; git log -1' 5400000
run_limit "the longest wait that fits" 'sleep 5400; git log -1' 7200000
run_limit "a longer limit of the call stays" 'sleep 90' 7000000 7000000
run_block "a wait that does not fit" 'sleep 5401; git log -1'
run_block "a loop that does not fit" 'for i in $(seq 100); do sleep 60; done'
run_block "a for loop over a command" 'for f in $(ls); do sleep 90; done'
run_block "a sleep from a variable" 'sleep 90; sleep "$REST"'
# The watcher has its own limit, which the move cannot fit.
run_block "wait then the CI watcher" 'sleep 90; bash hooks/lib/ci-watch-fail-fast.sh 1'
# OpenCode only renames run_in_background, so the wait would stay in the foreground.
export CLAUDE_HOOKS_HOST=opencode
run_block "OpenCode cannot move a call" 'sleep 90'
unset CLAUDE_HOOKS_HOST

# Short loops and short sleeps → allowed.
run_case "short for loop" silent 'for i in 1 2 3; do curl -sf localhost:3000 && break; sleep 5; done'
run_case "for loop at the limit" silent 'for i in $(seq 12); do sleep 5; done'
run_case "single short sleep" silent 'sleep 60; echo wake'
run_case "rate-limited for over a variable" silent 'for f in $FILES; do upload "$f"; sleep 2; done'
run_case "rate-limited while read" hint 'while IFS= read -r f; do echo "$f"; sleep 1; done < list.txt'

# Loops without sleep → silent.
run_case "plain until without sleep" silent 'until make build; do git pull; done'
run_case "while read loop" silent 'git branch | while read -r b; do echo "$b"; done'
run_case "sleep with no loop" silent 'sleep 5 && echo hi'
run_case "sleep after the while loop ends" silent 'while read -r f; do echo "$f"; done < list.txt; sleep 2'
run_case "sleep after a multi-line until ends" silent $'until make; do git pull\ndone\nsleep 2'
run_case "sleep in a for loop after a while ends" silent 'while read -r f; do echo "$f"; done; for n in 1 2; do sleep 1; done'

# Loop words that are only text → silent.
run_case "loop inside double quotes" silent 'echo "until x; do sleep 1; done"'
run_case "loop inside single quotes" silent "printf '%s\\n' 'while true; do sleep 1; done'"
run_case "loop inside a heredoc body" silent $'cat > notes.md <<\'EOF\'\nuntil ready; do sleep 5; done\nEOF\necho saved'
run_case "loop inside a dash heredoc" silent $'cat <<-EOF\n\twhile true; do sleep 1; done\n\tEOF'
run_case "loop in a comment" silent 'ls # until x; do sleep 1; done'
run_case "words as arguments" silent 'grep -n "until" file.txt; echo while sleep'

# Already backgrounded: the agent gets a completion notice → silent.
run_case "loop with run_in_background" silent 'until test -f done.flag; do sleep 5; done' true

# Non-Bash tool → silent.
out="$(printf '%s' '{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/a.sh","content":"until x; do sleep 1; done"}}' | bash "$SCRIPT" 2>/dev/null)"; rc=$?
if [ "$rc" = 0 ] && [ -z "$out" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("non-Bash tool: rc=$rc out='$out'"); fi

# Bypass env var → silent even on a real poll loop.
out="$(jq -nc --arg cmd 'until x; do sleep 1; done' '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$cmd}}' |
  HOOK_BYPASS_POLL_LOOP_HINT=1 bash "$SCRIPT" 2>/dev/null)"; rc=$?
if [ "$rc" = 0 ] && [ -z "$out" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("bypass env var: rc=$rc out='$out'"); fi

echo ""
echo "poll-loop-hint.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0

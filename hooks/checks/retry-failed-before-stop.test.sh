#!/bin/bash
# Test fixture for checks/retry-failed-before-stop.sh
#
# Stop hook: blocks once when a tool call in this turn failed and was never
# retried with success. Silent otherwise, on stop_hook_active, and on bypass.
# Run: `bash retry-failed-before-stop.test.sh`

set -uo pipefail

HERE="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")"
SCRIPT="$HERE/retry-failed-before-stop.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
DOTFILES_JQ="$(command -v jq)"
export DOTFILES_JQ
export HOME="$TMP/home" XDG_STATE_HOME="$TMP/state"
mkdir -p "$HOME" "$XDG_STATE_HOME"
unset HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP
PASS=0
FAIL=0
FAIL_DETAILS=()

check() { # $1 label, $2 condition result (0 = pass)
  if [ "$2" = "0" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$1")
  fi
}

user() { printf '{"type":"user","message":{"role":"user","content":"%s"}}\n' "$1"; }
call() { # $1 id, $2 tool, $3 input json
  printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"%s","name":"%s","input":%s}]}}\n' "$1" "$2" "$3"
}
result() { # $1 id, $2 is_error, $3 text
  printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"%s","is_error":%s,"content":"%s"}]}}\n' "$1" "$2" "$3"
}
run_hook() { # $1 transcript file, $2 stop_hook_active
  printf '{"hook_event_name":"Stop","session_id":"s","transcript_path":"%s","stop_hook_active":%s}' "$1" "$2" | bash "$SCRIPT" 2>/dev/null
}

# Fixture: an old-turn failure, then a new turn whose Chrome call failed and was never retried.
T1="$TMP/never-retried.jsonl"
{
  user "old turn"
  call o1 OldTool '{}'
  result o1 true "old failure"
  user "find gifts"
  call a1 mcp__claude-in-chrome__tabs_context_mcp '{}'
  result a1 true "Claude in Chrome is not connected"
  call a2 Read '{"file_path":"/x/notes.md"}'
  result a2 false "ok"
  call a3 Bash '{"command":"git push"}'
  result a3 true "The user doesn't want to proceed with this tool use. The tool use was rejected"
} >"$T1"

OUT="$(run_hook "$T1" false)"
REASON="$(printf '%s' "$OUT" | jq -r '.reason // ""' 2>/dev/null)"
check "Test 1a never retried → block ($OUT)" "$(printf '%s' "$OUT" | jq -e '.decision=="block"' >/dev/null 2>&1 && echo 0 || echo 1)"
check "Test 1b reason names the tool" "$(case "$REASON" in (*"mcp__claude-in-chrome__tabs_context_mcp"*"Retry"*) echo 0 ;; (*) echo 1 ;; esac)"
check "Test 1c old turn ignored" "$(case "$REASON" in (*OldTool*) echo 1 ;; (*) echo 0 ;; esac)"
check "Test 1d user denial ignored" "$(case "$REASON" in (*"git push"*) echo 1 ;; (*) echo 0 ;; esac)"

# Fixture: failure followed by success of the same tool.
T2="$TMP/retried.jsonl"
{
  user "find gifts"
  call b1 mcp__claude-in-chrome__navigate '{"url":"https://a.example.com"}'
  result b1 false "Error: request timed out"
  call b2 mcp__claude-in-chrome__navigate '{"url":"https://a.example.com"}'
  result b2 false "navigated"
} >"$T2"
OUT="$(run_hook "$T2" false)"
check "Test 2 retried with success → allow ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

# A successful search can quote a failure without failing itself (issue 1988).
T3="$TMP/search.jsonl"
{
  user "search the log"
  call c1 Bash '{"command":"grep -n upstream deploy.log"}'
  result c1 false "412: deploy step 3: upstream timed out after 30s"
} >"$T3"
OUT="$(run_hook "$T3" false)" && [ -z "$OUT" ]
check "Test 3a successful Bash search → allow ($OUT)" "$?"

{
  user "fetch the page"
  call c2 WebFetch '{"url":"https://b.example.com"}'
  result c2 false "Error: request timed out"
} >"$T3"
OUT="$(run_hook "$T3" false)"
check "Test 3b successful WebFetch → allow ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

{
  user "check the server"
  call c3 mcp__example__status '{}'
  result c3 false "MCP server not connected"
} >"$T3"
OUT="$(run_hook "$T3" false)"
check "Test 3c MCP text failure → block ($OUT)" "$(printf '%s' "$OUT" | jq -es '.[0] | .decision=="block" and (.reason|contains("mcp__example__status"))' >/dev/null 2>&1 && echo 0 || echo 1)"

{
  user "search the log"
  call c4 Bash '{"command":"grep -n upstream deploy.log"}'
  result c4 true "No such file or directory"
} >"$T3"
OUT="$(run_hook "$T3" false)"
check "Test 3d explicit Bash failure → block ($OUT)" "$(printf '%s' "$OUT" | jq -es '.[0] | .decision=="block" and (.reason|contains("Bash"))' >/dev/null 2>&1 && echo 0 || echo 1)"

# A fresh transcript for each: T1's calls are already reported.
cp "$T1" "$TMP/active.jsonl"
OUT="$(run_hook "$TMP/active.jsonl" true)"
check "Test 4 stop_hook_active → allow ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

cp "$T1" "$TMP/bypass.jsonl"
OUT="$(HOOK_BYPASS_RETRY_FAILED_BEFORE_STOP=1 run_hook "$TMP/bypass.jsonl" false)"
check "Test 5 bypass → allow ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

T6="$TMP/clean.jsonl"
{
  user "go"
  call d1 Read '{"file_path":"/x"}'
  result d1 false "fine"
} >"$T6"
OUT="$(run_hook "$T6" false)"
check "Test 6 no failures → allow ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

OUT="$(run_hook "$TMP/missing.jsonl" false)"
check "Test 7 missing transcript → allow ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

# A reminder can name the tool without copying its input into the next turn.
T8="$TMP/private-input.jsonl"
{
  user "check an outcome"
  call e1 Query '{"value":"fixture-private-input-1112"}'
  result e1 true "connection refused"
} >"$T8"
OUT="$(run_hook "$T8" false)"
check "Test 8 private input stays out of the safe follow-up" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Query") and contains("safe to repeat") and (contains("fixture-private-input-1112")|not))' >/dev/null 2>&1 && echo 0 || echo 1)"

# A different successful action through the same tool leaves the failure open.
T9="$TMP/another-action.jsonl"
{
  user "check two outcomes"
  call f1 Query '{"value":"first"}'
  result f1 true "not connected"
  call f2 Query '{"value":"second"}'
  result f2 false "ok"
} >"$T9"
OUT="$(run_hook "$T9" false)"
check "Test 9 success for another input leaves the failure open" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Query"))' >/dev/null 2>&1 && echo 0 || echo 1)"

T10="$TMP/later-denial.jsonl"
{
  user "check an outcome"
  call g1 Query '{"value":"first"}'
  result g1 true "connection refused"
  call g2 Query '{"value":"first"}'
  result g2 true "user denied"
} >"$T10"
OUT="$(run_hook "$T10" false)"
check "Test 10 a later denial resolves the same action" "$([ -z "$OUT" ] && echo 0 || echo 1)"

T11="$TMP/no-user-turn.jsonl"
{
  call h1 Query '{"value":"first"}'
  result h1 true "connection refused"
} >"$T11"
OUT="$(run_hook "$T11" false)"
check "Test 11 no current user turn allows stop" "$([ -z "$OUT" ] && echo 0 || echo 1)"

T12="$TMP/service-denial.jsonl"
{
  user "check an outcome"
  call i1 Query '{"value":"first"}'
  result i1 true "connection refused"
  call i2 Query '{"value":"first"}'
  result i2 true "Error: permission denied"
} >"$T12"
OUT="$(run_hook "$T12" false)"
check "Test 12 a service permission error stays unresolved" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Query"))' >/dev/null 2>&1 && echo 0 || echo 1)"

T13="$TMP/missing-input.jsonl"
{
  user "check an outcome"
  printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"j1","name":"Query"}]}}'
  result j1 true "connection refused"
  printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"j2","name":"Query"}]}}'
  result j2 false "ok"
} >"$T13"
OUT="$(run_hook "$T13" false)"
check "Test 13 missing input cannot prove the same action" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Query"))' >/dev/null 2>&1 && echo 0 || echo 1)"

T14="$TMP/invalid-label.jsonl"
{
  user "check an outcome"
  call k1 'Query\n' '{}'
  result k1 true "connection refused"
} >"$T14"
OUT="$(run_hook "$T14" false)"
check "Test 14 malformed label uses the safe placeholder" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("unnamed tool") and (contains("\n")|not))' >/dev/null 2>&1 && echo 0 || echo 1)"

T15="$TMP/unknown-tool-identity.jsonl"
{
  user "check an outcome"
  printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"l1","input":{"value":"first"}}]}}'
  result l1 true "connection refused"
  printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"l2","input":{"value":"first"}}]}}'
  result l2 false "ok"
} >"$T15"
OUT="$(run_hook "$T15" false)"
check "Test 15 missing names cannot prove identical tools" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("unnamed tool"))' >/dev/null 2>&1 && echo 0 || echo 1)"

T16="$TMP/missing-call-id.jsonl"
{
  user "check an outcome"
  call '' Query '{}'
  result '' true "connection refused"
} >"$T16"
OUT="$(run_hook "$T16" false)"
check "Test 16 missing IDs cannot correlate a call and result" "$([ -z "$OUT" ] && echo 0 || echo 1)"

T17="$TMP/duplicate-ids.jsonl"
{
  user "check an outcome"
  call m1 Query '{}'
  result m1 true "connection refused"
  result m1 false "ok"
  call m2 Query '{}'
  call m2 Read '{}'
  result m2 true "connection refused"
} >"$T17"
OUT="$(run_hook "$T17" false)"
check "Test 17 duplicate calls or results do not establish an outcome" "$([ -z "$OUT" ] && echo 0 || echo 1)"

# Issue 1984: a task notice or a compaction summary does not start a new turn,
# so a failure before it stays open.
for shape in origin plain compact; do
  T18="$TMP/after-$shape.jsonl"
  {
    user "check an outcome"
    call n1 Query '{}'
    result n1 true "connection refused"
    case "$shape" in
      origin) printf '%s\n' '{"type":"user","origin":{"kind":"task-notification"},"message":{"role":"user","content":"<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n</task-notification>"}}' ;;
      plain) printf '%s\n' '{"type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n</task-notification>"}}' ;;
      compact) printf '%s\n' '{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"This session is being continued from a previous conversation."}}' ;;
    esac
  } >"$T18"
  OUT="$(run_hook "$T18" false)"
  check "Test 18 ($shape) a failure before the row stays open" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Query"))' >/dev/null 2>&1 && echo 0 || echo 1)"
done

T19="$TMP/prompt-after-notice.jsonl"
{
  user "check an outcome"
  call p1 Query '{}'
  result p1 true "connection refused"
  printf '%s\n' '{"type":"user","origin":{"kind":"task-notification"},"message":{"role":"user","content":"<task-notification>\n<task-id>b1</task-id>\n</task-notification>"}}'
  user "next request"
} >"$T19"
OUT="$(run_hook "$T19" false)"
check "Test 19 a real prompt after a notice starts a new turn ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

# A failure and its prompt can both precede the old tail window (issue 1989).
T20="$TMP/long-turn.jsonl"
{
  user "deploy"
  call q1 mcp__deploy__run '{}'
  result q1 false "MCP server not connected"
  awk 'BEGIN { for (i = 0; i < 2000; i++) print "{\"type\":\"attachment\",\"attachment\":{\"type\":\"hook_success\"}}" }'
} >"$T20"
OUT="$(run_hook "$T20" false)"
printf '%s' "$OUT" | jq -es '.[0] | .decision=="block" and (.reason|contains("mcp__deploy__run"))' >/dev/null
check "Test 20a failure before 2000 attachments → block ($OUT)" "$?"

# Its own transcript: 20a's call is already reported for $T20.
T20B="$TMP/long-turn-retried.jsonl"
cp "$T20" "$T20B"
{
  call q2 mcp__deploy__run '{}'
  result q2 false "ok"
} >>"$T20B"
OUT="$(run_hook "$T20B" false)" && [ -z "$OUT" ]
check "Test 20b matching retry after 2000 attachments → allow ($OUT)" "$?"

T21="$TMP/no-prompt.jsonl"
{
  call r1 Query '{}'
  result r1 true "connection refused"
} >"$T21"
OUT="$(run_hook "$T21" false)" && [ -z "$OUT" ]
check "Test 21 failure without a known turn → allow ($OUT)" "$?"

# Copied api-request-blob rows repeat a call id. They must not hide a failure (#2524).
T_BLOB="$TMP/blob.jsonl"
{
  user "go"
  call z1 Bash '{"command":"make check"}'
  result z1 true "Exit code 2"
  call z1 Bash '{"command":"make check"}' | jq -c '{type:"api-request-blob",hash:"h",sessionId:"s",message}'
  result z1 true "Exit code 2" | jq -c '{type:"api-request-blob",hash:"h",sessionId:"s",message}'
} >"$T_BLOB"
OUT="$(run_hook "$T_BLOB" false)"
check "copied rows keep the block for a failed call ($OUT)" "$(printf '%s' "$OUT" | jq -e '.decision=="block"' >/dev/null 2>&1 && echo 0 || echo 1)"

# Issue 2551: a good result can exit non-zero. No retry of it can succeed, so
# each failed call is reported once. A new failure still blocks.
T22="$TMP/expected-nonzero.jsonl"
{
  user "run the leak check"
  call s1 Bash '{"command":"./count-findings.sh diff.txt"}'
  result s1 true "Exit code 1"
} >"$T22"
OUT="$(run_hook "$T22" false)"
check "Test 22a first stop reports the failure ($OUT)" "$(printf '%s' "$OUT" | jq -e '.decision=="block"' >/dev/null 2>&1 && echo 0 || echo 1)"
{
  call s2 Bash '{"command":"./count-findings.sh diff.txt || true"}'
  result s2 false "0"
} >>"$T22"
OUT="$(run_hook "$T22" false)" && [ -z "$OUT" ]
check "Test 22b a later stop stays quiet about the same call ($OUT)" "$?"
{
  call s3 Query '{}'
  result s3 true "connection refused"
} >>"$T22"
OUT="$(run_hook "$T22" false)"
check "Test 22c a new failure blocks and names only itself ($OUT)" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Query") and (contains("Bash")|not))' >/dev/null 2>&1 && echo 0 || echo 1)"

# The reported list stays short, and a half-written entry hides no other one.
T23="$TMP/long-list.jsonl"
{
  user "run many checks"
  call t1 Bash '{"command":"false"}'
  result t1 true "Exit code 1"
} >"$T23"
STATE="$XDG_STATE_HOME/agentbrew/retry-failed-before-stop/$(printf '%s' "$T23" | cksum | tr -c '0-9\n' '-')"
awk 'BEGIN { for (i = 0; i < 500; i++) print "old" i; printf "half-writ" }' >"$STATE"
OUT="$(run_hook "$T23" false)"
check "Test 23a a new failure blocks past a half-written entry ($OUT)" "$(printf '%s' "$OUT" | jq -e '.decision=="block"' >/dev/null 2>&1 && echo 0 || echo 1)"
check "Test 23b only the newest 200 ids stay" "$([ "$(grep -c . "$STATE")" = 200 ] && [ "$(tail -n 1 "$STATE")" = t1 ] && echo 0 || echo 1)"
OUT="$(run_hook "$T23" false)" && [ -z "$OUT" ]
check "Test 23c the reported call stays quiet ($OUT)" "$?"

# Report-only week (issue 2696): no block, one would-block row.
cp "$T1" "$TMP/week.jsonl"
printf 'hook\tsince\tuntil\nretry-failed-before-stop\t2000-01-01\t2999-01-01\n' >"$TMP/weeks.tsv"
OUT="$(HOOK_REPORT_ONLY_FILE="$TMP/weeks.tsv" HOOK_DECISIONS_LOG="$TMP/log.jsonl" run_hook "$TMP/week.jsonl" false)"
RC=$?
check "Test 24a report-only week does not block ($RC $OUT)" "$([ "$RC" = 0 ] && [ -z "$OUT" ] && echo 0 || echo 1)"
check "Test 24b it logs would-block for the session" "$(jq -es 'length == 1 and .[0].decision == "would-block" and .[0].sessionId == "s" and (.[0].reason | contains("mcp__claude-in-chrome__tabs_context_mcp"))' "$TMP/log.jsonl" >/dev/null 2>&1 && echo 0 || echo 1)"

# New IDs must still block. Only identical failed inputs get repeat advice.
REPEAT="$TMP/repeat.jsonl"
user "check" >"$REPEAT"
for id in first different again; do
  input='{"item":"sample"}'
  [ "$id" != different ] || input='{"item":"other"}'
  call "$id" Query "$input" >>"$REPEAT"
  result "$id" true "failed" >>"$REPEAT"
  OUT="$(run_hook "$REPEAT" false)"
  printf '%s' "$OUT" | jq -e --arg id "$id" '
    .decision == "block" and (.reason | contains("sample") | not) and
    ((.reason | contains("Do not repeat the unchanged call")) == ($id == "again"))
  ' >/dev/null
  check "failed action $id blocks with the right next step" "$?"
done

# Issue 2656: a guard refusal is not a failure to retry. No retry can succeed.
T25="$TMP/guard-refusal.jsonl"
n=0
for text in \
  "Subagent spawn denied by a plugin: This agent was not started: the weekly window is 95% used. Nobody can approve it in this session." \
  "PreToolUse:Bash hook error: [command hook 1]: BLOCKED: a full local test run" \
  "PreToolUse:mcp__example__wrap_up hook error: Not shown: you are a subagent"; do
  n=$((n + 1))
  {
    user "start a helper"
    call "u$n" Agent '{"prompt":"review"}'
    result "u$n" true "$text"
  } >"$T25"
  OUT="$(run_hook "$T25" false)" && [ -z "$OUT" ]
  check "Test 25a.$n only a guard refusal → allow ($OUT)" "$?"
done

# Issue 2746: auto mode or a permission rule refused the call. It never ran.
for text in \
  "Permission for this action was denied by the Claude Code auto mode classifier. Reason: fixture" \
  "Permission for this action has been denied. Reason: fixture" \
  "Permission for this command was denied by a built-in Claude Code safety check" \
  "Permission for this tool use was denied. It requires approval, and this session has no approval surface" \
  "Permission to use Bash has been denied." \
  "Permission to use Bash with command make check has been denied." \
  "Permission to use mcp__example__status has been denied." \
  "File is in a directory that is denied by your permission settings." \
  "<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>"; do
  n=$((n + 1))
  {
    user "run it"
    call "u$n" Bash '{"command":"make check"}'
    result "u$n" true "$text"
  } >"$T25"
  OUT="$(run_hook "$T25" false)" && [ -z "$OUT" ]
  check "Test 25a.$n only a permission refusal → allow ($OUT)" "$?"
done

# Only the start counts, and a refused retry resolves no earlier failure.
{
  user "run the checks"
  call w1 Bash '{"command":"make check"}'
  result w1 true "Exit code 1: Permission to use Bash has been denied."
  call w2 Bash '{"command":"make check"}'
  result w2 true "Permission to use Bash has been denied."
} >"$T25"
OUT="$(run_hook "$T25" false)"
check "Test 25c a real failure still blocks after a permission refusal ($OUT)" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Bash"))' >/dev/null 2>&1 && echo 0 || echo 1)"

{
  user "run the checks"
  call v1 Bash '{"command":"make check"}'
  result v1 true "Exit code 2: PreToolUse:Bash hook error: quoted in a log"
  call v2 Bash '{"command":"make check"}'
  result v2 true "PreToolUse:Bash hook error: [command hook 1]: identical call failed"
  call v3 Agent '{}'
  result v3 true "Subagent spawn denied by a plugin: Nobody can approve it."
} >"$T25"
OUT="$(run_hook "$T25" false)"
check "Test 25b a real failure still blocks after a refused retry ($OUT)" "$(printf '%s' "$OUT" | jq -e '.decision=="block" and (.reason|contains("Bash") and (contains("Agent")|not))' >/dev/null 2>&1 && echo 0 || echo 1)"

# Issues 2686 and 2936 (G03): this reminder repeated most of all blocks. A
# failed read changes nothing, so there is nothing to retry, whatever its exit
# code. A call that never ran is no failure either.
T_PROBE="$TMP/probe.jsonl"
probe() { # $1 expect (quiet|block), $2 command, $3 result text
  { user "look around"
    call p1 Bash "$(jq -nc --arg c "$2" '{command:$c}')"
    result p1 true "${3:-Exit code 1}"
  } >"$T_PROBE"
  rm -rf "$XDG_STATE_HOME/agentbrew/retry-failed-before-stop"
  local out; out="$(run_hook "$T_PROBE" false)"
  if [ "$1" = quiet ]; then check "probe stays quiet: $2 ($out)" "$([ -z "$out" ] && echo 0 || echo 1)"
  else check "still blocks: $2" "$(printf '%s' "$out" | jq -e '.decision=="block"' >/dev/null 2>&1 && echo 0 || echo 1)"; fi
}
probe quiet 'grep -rn "a > b" src'
probe quiet 'cd /x && rg -n "foo|bar" src 2>/dev/null | head -20'
probe quiet 'ls missing-dir 2>&1'
probe quiet 'git -C /x grep -n needle origin/main -- src'
probe quiet 'git merge-tree --write-tree HEAD origin/main'
probe quiet 'git show origin/main:no-such-file | head'
probe quiet 'gh pr checks 12 -R owner/repo' 'Exit code 8'
probe quiet 'diff -u a.txt b.txt; echo "rc=$?"; test -f c.txt'
probe quiet $'for f in a b; do\n  grep -c needle "$f"\ndone'
probe quiet "sed -n '1,40p' missing.txt"
probe quiet 'F=a.txt; if grep -q x "$F"; then echo yes; else cat "$F"; fi'
probe block 'make check'
probe quiet 'grep -n x missing.log' 'Exit code 2'
probe quiet 'gh pr view 12' 'error connecting to api.github.com'
probe quiet 'git log origin/missing' 'Exit code 128'
probe block 'grep -q x a.txt && ./deploy.sh'
probe block 'grep x a.txt > out.txt'
probe block 'cat a.txt | tee out.txt'
probe block 'ls $(rm -f a.txt)'
probe block 'echo `./deploy.sh`'
probe block 'grep x a.txt & ./deploy.sh'
probe block 'rg --pre ./run.sh x'
probe block 'sort -o out.txt a.txt'
probe block 'uniq a.txt out.txt'
probe block "sed -i 's/a/b/' a.txt"
probe block "sed -n 'w out.txt' a.txt"
probe block 'git -c core.pager=./run.sh log'
probe block 'git grep -O./run.sh x'
probe block 'git diff --output=out.txt'
probe block 'git push origin HEAD'
probe block 'gh pr merge 12'
probe block $'cat <<EOF | sh\n./deploy.sh\nEOF'
probe quiet './deploy.sh' 'Tool call skipped: the turn paused'
probe quiet 'make check' '<tool_use_error>Error: No such tool available: Bash</tool_use_error>'

# Issue 2936: the file and search tools only read. A failed change still blocks.
for tool in Read Grep Glob Edit; do
  { user "look around"
    call r1 "$tool" '{"file_path":"/x/missing.md"}'
    result r1 true "File does not exist."
  } >"$T_PROBE"
  rm -rf "$XDG_STATE_HOME/agentbrew/retry-failed-before-stop"
  OUT="$(run_hook "$T_PROBE" false)"
  if [ "$tool" != Edit ]; then check "failed $tool stays quiet ($OUT)" "$([ -z "$OUT" ] && echo 0 || echo 1)"
  else check "failed $tool blocks" "$(printf '%s' "$OUT" | jq -e '.decision=="block"' >/dev/null 2>&1 && echo 0 || echo 1)"; fi
done

echo ""
echo "retry-failed-before-stop.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0

#!/bin/bash
# Test fixture for checks/owner-review-pr-needs-ask.sh
#
# Stop hook: blocks when this session created or edited a PR marked for the
# owner's review and never asked the owner about it (AskUserQuestion naming the
# PR, or a final "Needed from you" line naming it). Gives up after three blocks.
# Run: `bash owner-review-pr-needs-ask.test.sh`

set -uo pipefail

HERE="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")"
SCRIPT="$HERE/owner-review-pr-needs-ask.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
DOTFILES_JQ="$(command -v jq)"
export DOTFILES_JQ
export HOME="$TMP/home" XDG_STATE_HOME="$TMP/state"
mkdir -p "$HOME" "$XDG_STATE_HOME"
unset HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK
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
result() { # $1 id, $2 text
  printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"%s","content":"%s"}]}}\n' "$1" "$2"
}
say() { printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"%s"}]}}\n' "$1"; }
run_hook() { # $1 transcript, $2 session id; prints "rc|stderr"
  local err rc
  err="$(printf '{"hook_event_name":"Stop","session_id":"%s","transcript_path":"%s","stop_hook_active":false}' "$2" "$1" | bash "$SCRIPT" 2>&1 >/dev/null)"
  rc=$?
  printf '%s|%s' "$rc" "$err"
}
CREATE='{"command":"gh pr create --title \"feat: jail\" --body \"Needs owner review (privacy). Draft only.\""}'

# 1. A marked PR, never asked → block, names the PR.
T1="$TMP/t1.jsonl"
{ user "port the jail"; call c1 Bash "$CREATE"; result c1 "https://github.com/o/r/pull/381"; say "Opened the PR."; } >"$T1"
OUT="$(run_hook "$T1" s1)"
check "Test 1a never asked → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"
check "Test 1b names the PR" "$(case "$OUT" in (*"#381"*AskUserQuestion*) echo 0 ;; (*) echo 1 ;; esac)"

# 2. Asked with AskUserQuestion naming the PR → allow.
T2="$TMP/t2.jsonl"
{ cat "$T1"; call q1 AskUserQuestion '{"questions":[{"question":"Approve PR #381 (jail stop guard)?","header":"PR 381","options":[{"label":"Approve","description":"merge"},{"label":"Reject","description":"change"}],"multiSelect":false}]}'; } >"$T2"
OUT="$(run_hook "$T2" s2)"
check "Test 2 asked with AskUserQuestion → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 3. A question about another PR does not count (#38 is not #381, #3810 is not #381).
T3="$TMP/t3.jsonl"
{ cat "$T1"; call q2 AskUserQuestion '{"questions":[{"question":"Approve #38 or #3810?"}]}'; } >"$T3"
OUT="$(run_hook "$T3" s3)"
check "Test 3 a question naming other PRs → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"

# 4. A PR without the owner-review marking → allow.
T4="$TMP/t4.jsonl"
{ user "fix"; call c2 Bash '{"command":"gh pr create --title \"fix: typo\" --body \"Summary\""}'; result c2 "https://github.com/o/r/pull/12"; } >"$T4"
OUT="$(run_hook "$T4" s4)"
check "Test 4 unmarked PR → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 5. Unattended hand-over: the last message names the PR in its Needed-from-you line → allow.
T5="$TMP/t5.jsonl"
{ cat "$T1"; say "Done.\n**Needed from you:** review PR #381 (privacy) and say approve or reject."; } >"$T5"
OUT="$(run_hook "$T5" s5)"
check "Test 5 Needed-from-you line names the PR → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 6. An older Needed-from-you line does not count once a later message drops it.
T6="$TMP/t6.jsonl"
{ cat "$T5"; say "All done."; } >"$T6"
OUT="$(run_hook "$T6" s6)"
check "Test 6 only the last message counts → block ($OUT)" "$([ "${OUT%%|*}" = 2 ] && echo 0 || echo 1)"

# 7. gh pr edit N with a marked body → the number comes from the command.
T7="$TMP/t7.jsonl"
{ user "mark it"; call e1 Bash '{"command":"gh pr edit 372 --title \"Needs owner review (privacy): render\""}'; result e1 "https://github.com/o/r/pull/372"; } >"$T7"
OUT="$(run_hook "$T7" s7)"
check "Test 7 gh pr edit marked → block naming #372 ($OUT)" "$(case "$OUT" in (2\|*"#372"*) echo 0 ;; (*) echo 1 ;; esac)"

# 8. Gives up after three blocks in one session, then allows.
for i in 1 2 3; do run_hook "$T1" s8 >/dev/null; done
OUT="$(run_hook "$T1" s8)"
check "Test 8 fourth stop after three blocks → allow ($OUT)" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

# 9. Bypass and a missing transcript allow.
OUT="$(HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK=1 run_hook "$T1" s9)"
check "Test 9a bypass → allow" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"
OUT="$(run_hook "$TMP/missing.jsonl" s9)"
check "Test 9b no transcript → allow" "$([ "${OUT%%|*}" = 0 ] && echo 0 || echo 1)"

echo ""
echo "owner-review-pr-needs-ask.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0

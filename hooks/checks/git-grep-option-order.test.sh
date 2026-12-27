#!/bin/bash
# Test fixture for checks/git-grep-option-order.sh
# Run: `bash git-grep-option-order.test.sh`
set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/git-grep-option-order.sh"
PASS=0
FAIL=0

# rewritten <command> -> the command the hook asks the host to run, or empty.
rewritten() {
  jq -n --arg command "$1" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$command,timeout:5000}}' |
    /bin/bash "$SCRIPT" 2>/dev/null |
    jq -r 'select(.hookSpecificOutput.updatedInput.timeout == 5000) | .hookSpecificOutput.updatedInput.command'
}

check() {
  local command="$1" expected="$2" actual
  actual="$(rewritten "$command")"
  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL %s\n  expected: %s\n  actual:   %s\n' "$command" "$expected" "$actual"
  fi
}
same() { check "$1" ""; }

# git refuses a context option after the pattern.
check 'git grep -n alpha -A8 -- src' 'git grep -A8 -n alpha -- src'
check 'git grep -n "fn run" -A20 HEAD -- src' 'git grep -A20 -n "fn run" HEAD -- src'
check 'git grep -n alpha HEAD -B2 -A 3' 'git grep -B2 -A 3 -n alpha HEAD'
check 'git -C ../wt grep alpha --context=4' 'git -C ../wt grep --context=4 alpha'
check 'git grep -e alpha HEAD -C3 -- src' 'git grep -C3 -e alpha HEAD -- src'
check 'git grep -n alpha -A2 | head -5' 'git grep -A2 -n alpha | head -5'
check 'cd x && git grep a -A1; git grep b -B1 2>&1' 'cd x && git grep -A1 a; git grep -B1 b 2>&1'
check 'out=$(git grep a -A1 -- src)' 'out=$(git grep -A1 a -- src)'
check 'git grep "a;b|c" -A1 -- src' 'git grep -A1 "a;b|c" -- src'

# Controls: these commands run as written.
same 'git grep -n -A8 alpha -- src'
same 'git grep -e alpha -A2 -- src'
same 'git grep -e -A2 -- src'
same 'git grep alpha -- -A2'
same 'git grep -n alpha | grep -A2 beta'
same 'grep -rn alpha -A2 src'
same 'echo "git grep alpha -A2"'
same "printf '%s' 'x; git grep alpha -A2'"
same 'git status # git grep alpha -A2'
same 'git log --grep alpha -A2'
same 'git grep "unclosed -A2'
same $'cat <<END\ngit grep alpha -A2\nEND'

# A bypass leaves the command alone.
HOOK_BYPASS_GIT_GREP_OPTION_ORDER=1 check 'git grep alpha -A2' ''

printf 'git-grep-option-order: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" = 0 ]

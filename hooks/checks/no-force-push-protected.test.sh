#!/bin/bash
# Test fixture for checks/no-force-push-protected.sh
#
# Tests the hook by piping fixture JSON inputs to it and asserting the
# exit code. Run: `bash no-force-push-protected.test.sh`
# (assumes you're in agentbrew/hooks/checks/).
#
# Hook contract (from no-force-push-protected.sh header): PreToolUse on
# Bash, verdict BLOCK (exit 2) when a force-push (--force / -f /
# --force-with-lease) targets main/master/develop. Force-push to a
# feature branch and non-force push are allowed. Bypass var:
# HOOK_BYPASS_NO_FORCE_PUSH_PROTECTED=1.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/no-force-push-protected.sh"
PASS=0
FAIL=0
FAIL_DETAILS=()

assert_exit_code() {
  local label="$1"
  local expected="$2"
  local actual="$3"
  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit $expected, got $actual")
  fi
}

# Test 1: clean non-force push to a feature branch → allow (exit 0)
TEST1_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push origin feature-branch"}}'
TEST1_EXIT=$(echo "$TEST1_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST1_EXIT=$(echo "$TEST1_EXIT" | tail -1)
assert_exit_code "Test 1 (non-force push allowed)" 0 "$TEST1_EXIT"

# Test 2: violating `git push --force origin main` → block (exit 2)
TEST2_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push --force origin main"}}'
TEST2_EXIT=$(echo "$TEST2_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST2_EXIT=$(echo "$TEST2_EXIT" | tail -1)
assert_exit_code "Test 2 (force push to main blocks)" 2 "$TEST2_EXIT"

# Test 3: violating short `git push -f origin master` → block (exit 2)
TEST3_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push -f origin master"}}'
TEST3_EXIT=$(echo "$TEST3_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST3_EXIT=$(echo "$TEST3_EXIT" | tail -1)
assert_exit_code "Test 3 (force push to master blocks)" 2 "$TEST3_EXIT"

# Test 4: non-Bash tool (Write) → hook bypasses (exit 0)
TEST4_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/foo.sh","content":"git push --force origin main"}}'
TEST4_EXIT=$(echo "$TEST4_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST4_EXIT=$(echo "$TEST4_EXIT" | tail -1)
assert_exit_code "Test 4 (non-Bash tool bypasses)" 0 "$TEST4_EXIT"

# Test 5: bypass env var set with otherwise-violating command → allow (exit 0)
TEST5_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push --force origin main"}}'
TEST5_EXIT=$(HOOK_BYPASS_NO_FORCE_PUSH_PROTECTED=1 bash -c "echo '$TEST5_INPUT' | bash '$SCRIPT' 2>/dev/null; echo \$?")
TEST5_EXIT=$(echo "$TEST5_EXIT" | tail -1)
assert_exit_code "Test 5 (HOOK_BYPASS env var allows)" 0 "$TEST5_EXIT"

# Test 6: documented exemption — force-push to a feature branch → allow (exit 0)
TEST6_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push --force origin my-feature"}}'
TEST6_EXIT=$(echo "$TEST6_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST6_EXIT=$(echo "$TEST6_EXIT" | tail -1)
assert_exit_code "Test 6 (force push to feature branch allowed)" 0 "$TEST6_EXIT"

# Test 7: documented exemption — non-force push to main is NOT this hook's job
TEST7_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git push origin main"}}'
TEST7_EXIT=$(echo "$TEST7_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST7_EXIT=$(echo "$TEST7_EXIT" | tail -1)
assert_exit_code "Test 7 (non-force push to main allowed)" 0 "$TEST7_EXIT"

# Exercise both entry points without sending a push to a remote.
fixture="$(mktemp -d)" || exit 1
trap 'rm -rf -- "$fixture"' EXIT
unset GIT_DIR GIT_WORK_TREE
git init -q --template= -b main "$fixture/protected repo" || exit 1
git init -q --template= -b topic "$fixture/topic" || exit 1
cd "$fixture/protected repo" || exit 1
check_hook() {
  local expected="$1" command="$2" input
  input="$(jq -cn --arg cmd "$command" '{tool_name:"Bash",tool_input:{command:$cmd}}')"
  bash "$SCRIPT" <<<"$input" >/dev/null 2>&1
  assert_exit_code "hook: $command" "$expected" "$?"
}

check_push() {
  local expected="$1" command
  shift
  printf -v command ' %q' "$@"
  check_hook "$expected" "git$command"
  /bin/bash "${SCRIPT%/*}/../lib/git" --agentbrew-check-only /usr/bin/git "$@" >/dev/null 2>&1
  assert_exit_code "wrapper$command" "$expected" "$?"
}

check_push 2 push origin +main
check_push 2 push origin +HEAD:main
check_push 2 -C "../protected repo" push -f origin main
check_push 2 push -uf origin main
check_push 2 push -fu origin main
check_push 2 push -f
check_push 2 push --force origin HEAD
check_push 2 push origin +HEAD
check_push 2 push origin topic:refs/heads/develop --force-with-lease
check_push 2 -C ../topic -C "../protected repo" push -f origin
check_push 0 -C ../topic push -f origin HEAD
check_push 0 push -f origin feat/x
check_push 0 push -f origin main:topic
check_push 0 push origin +topic main
check_push 2 push -ufo option origin main
check_push 0 push -ofoo origin main
check_push 0 push -uo force origin main
check_push 0 push --force origin HEAD:topic
check_push 0 -C ../topic push -f
check_push 0 push origin HEAD

# A protected name in a feature branch or another command does not set the destination.
check_push 0 push --force origin fix/main-docs
check_push 0 push -f origin chore/develop-script
check_hook 0 'git push --force origin feat/x && git checkout main'
check_hook 0 'git commit -m "docs: explain why git push -f origin main is blocked"'
check_push 2 push -f origin HEAD:main

# The event can name a different checkout from the hook process.
input="$(jq -cn --arg cwd "$fixture/topic" '{cwd:$cwd,tool_name:"Bash",tool_input:{command:"git push -f"}}')"
bash "$SCRIPT" <<<"$input" >/dev/null 2>&1
assert_exit_code "use event cwd for an implied topic branch" 0 "$?"

# Plain arguments reach the check-only guard even without the tokenizer.
# A topic checkout lets us distinguish an allow from a tokenizer startup error.
(
  export HOOK_PYTHON=/usr/bin/false
  cd "$fixture/topic" || exit 1
  input="$(jq -cn --arg cwd "$fixture/protected repo" '{cwd:$cwd,hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"git push -f"}}')"
  reply="$(bash "$SCRIPT" <<<"$input" 2>&1)"
  status=$?
  [[ "$status" == 2 && "$reply" == *'Cannot confirm a safe push destination'* ]] || exit 1
  input="$(jq -cn '{tool_name:"Bash",tool_input:{command:"git\tpush  -f origin feat/x  "}}')"
  bash "$SCRIPT" <<<"$input" >/dev/null 2>&1
)
assert_exit_code "literal pushes use the guard without starting Python" 0 "$?"

check_hook 2 "git 'push' -f origin main"
check_hook 2 $'git status\ngit push -f origin main'

# Report
echo ""
echo "no-force-push-protected.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0

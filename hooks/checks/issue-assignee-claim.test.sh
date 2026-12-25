#!/bin/bash
# Test fixture for checks/issue-assignee-claim.sh
#
# Runs the hook with the real task-claim script against a local bare remote.
# Run: `bash issue-assignee-claim.test.sh`.

set -uo pipefail

HERE="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")"
SCRIPT="$HERE/issue-assignee-claim.sh"
SKILL="$(cd "$HERE/../.." && pwd)/skill-plugins/workflow/task-claim"
PASS=0
FAIL=0
FAIL_DETAILS=()

FIXTURE_ROOT="$(mktemp -d)"
trap 'rm -rf "$FIXTURE_ROOT"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
unset TASK_CLAIM_SESSION

git init -q --bare -b main "$FIXTURE_ROOT/o/r.git"
git clone -q "$FIXTURE_ROOT/o/r.git" "$FIXTURE_ROOT/repo" 2>/dev/null
(cd "$FIXTURE_ROOT/repo" && git checkout -q -b main && printf 'task_backend: github-issues\n' >Agentfile.yaml &&
  git add Agentfile.yaml && git commit -qm init && git push -q -u origin main)
git init -q --bare -b main "$FIXTURE_ROOT/o/other.git"
git init -q "$FIXTURE_ROOT/files"
REPO="$FIXTURE_ROOT/repo"

# Usage: check "label" <session> "<command>" <expect_exit> <output_regex> [cwd] [agent_id] [skill_dir]
check() {
  local label="$1" session="$2" command="$3" want="$4" regex="$5" cwd="${6:-$REPO}" agent="${7:-}" skill="${8:-$SKILL}"
  local input out code
  input="$(jq -cn --arg s "$session" --arg c "$cwd" --arg x "$command" --arg a "$agent" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",session_id:$s,cwd:$c,tool_input:{command:$x}} + (if $a == "" then {} else {agent_id:$a} end)')"
  out="$(printf '%s' "$input" | TASK_CLAIM_SKILL_DIR="$skill" bash "$SCRIPT" 2>&1)"
  code=$?
  local matched=0
  if [ -n "$regex" ]; then grep -Eq -- "$regex" <<<"$out" && matched=1; else [ -z "$out" ] && matched=1; fi
  if [ "$code" = "$want" ] && [ "$matched" = 1 ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit $want output /$regex/, got exit $code: $out")
  fi
}

holder() { (cd "$REPO" && node "$SKILL/scripts/task-claim.mjs" status "$1" --remote "${2:-origin}"); }
expect_holder() {
  local label="$1" regex="$2" got
  got="$(holder "$3" "${4:-origin}")"
  if grep -Eq -- "$regex" <<<"$got"; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected /$regex/, got $got"); fi
}

CLAIM='gh issue edit 7 --add-assignee @me'
check "first session claims and passes" a "$CLAIM" 0 'you now hold #7 as session a\.'
expect_holder "the claim names the session" '^7: held by a ' 7
check "same session passes again in silence" a "$CLAIM" 0 ''
check "second session is blocked" b "$CLAIM" 2 'another session holds this issue \(7: held by a'
check "quoted flag and = form are blocked too" b "gh issue edit 7 --add-assignee='@me'" 2 'another session'
check "URL after a chained command is blocked" b \
  'true && gh issue edit https://github.com/o/r/issues/7 --add-assignee @me' 2 'another session'
check "a claim made under an explicit id passes with the prefix" b "TASK_CLAIM_SESSION=a $CLAIM" 0 ''
check "a subagent claims under its own name" p 'gh issue edit 8 --add-assignee @me' 0 'as session p\.one\.' "$REPO" one
check "a sibling subagent is blocked" p 'gh issue edit 8 --add-assignee @me' 2 'held by p\.one' "$REPO" two
check "a subagent passes on its parent's claim" a "$CLAIM" 0 '' "$REPO" sub
check "release by another session leaves the claim" b 'gh issue edit 7 --remove-assignee @me' 0 ''
expect_holder "still held" '^7: held by a ' 7
check "release by the holder frees it" a 'gh issue edit 7 --remove-assignee @me' 0 ''
expect_holder "free after release" '^7: free' 7
check "--repo claims on that repo" a 'gh issue edit 9 --repo o/other --add-assignee @me' 0 'you now hold #9'
expect_holder "claim is on the other repo" '^9: held by a ' 9 "$FIXTURE_ROOT/o/other.git"
expect_holder "not on origin" '^9: free' 9
check "a variable issue number is blocked" a 'gh issue edit "$n" --add-assignee @me' 2 'literal'
check "an unreachable remote is blocked" a 'gh issue edit 3 --repo o/missing --add-assignee @me' 2 'claim failed'
check "no session id is blocked" "" "$CLAIM" 2 'no session id'
check "assigning a person stays silent" b 'gh issue edit 8 --add-assignee octocat' 0 ''
check "a PR reviewer edit stays silent" b 'gh pr edit 8 --add-assignee @me' 0 ''
check "quoted text stays silent" b "echo 'gh issue edit 8 --add-assignee @me'" 0 ''
check "a file-backed repo stays silent" b 'gh issue edit 8 --add-assignee @me' 0 '' "$FIXTURE_ROOT/files"
check "skill not installed stays silent" b 'gh issue edit 8 --add-assignee @me' 0 '' "$REPO" "" "$FIXTURE_ROOT/missing"
out="$(printf '{"tool_input":{"command":"gh issue edit 8 --add-assignee @me"},"session_id":"b","cwd":"%s"}' "$REPO" |
  HOOK_BYPASS_ISSUE_ASSIGNEE_CLAIM=1 TASK_CLAIM_SKILL_DIR="$SKILL" bash "$SCRIPT" 2>&1)"
if [ "$?" = 0 ] && ! grep -q additionalContext <<<"$out"; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("bypass: expected silence, got $out"); fi

echo ""
echo "issue-assignee-claim.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0

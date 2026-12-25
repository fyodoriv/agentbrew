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

# The path names the host, so an issue URL of github.com matches the remote.
git init -q --bare -b main "$FIXTURE_ROOT/github.com/o/r.git"
git clone -q "$FIXTURE_ROOT/github.com/o/r.git" "$FIXTURE_ROOT/repo" 2>/dev/null
(cd "$FIXTURE_ROOT/repo" && git checkout -q -b main && printf 'task_backend: github-issues\n' >Agentfile.yaml &&
  git add Agentfile.yaml && git commit -qm init && git push -q -u origin main)
git init -q --bare -b main "$FIXTURE_ROOT/github.com/o/other.git"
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
expect_holder "claim is on the other repo" '^9: held by a ' 9 "$FIXTURE_ROOT/github.com/o/other.git"
expect_holder "not on origin" '^9: free' 9
check "a variable issue number is blocked" a 'gh issue edit "$n" --add-assignee @me' 2 'literal'
check "an unreachable remote is blocked" a 'gh issue edit 3 --repo o/missing --add-assignee @me' 2 'claim failed'
check "no session id is blocked" "" "$CLAIM" 2 'no session id'
check "assigning a person stays silent" b 'gh issue edit 8 --add-assignee octocat' 0 ''
check "a PR reviewer edit stays silent" b 'gh pr edit 8 --add-assignee @me' 0 ''
check "quoted text stays silent" b "echo 'gh issue edit 8 --add-assignee @me'" 0 ''
check "a file-backed repo stays silent" b 'gh issue edit 8 --add-assignee @me' 0 '' "$FIXTURE_ROOT/files"
check "skill not installed stays silent" b 'gh issue edit 8 --add-assignee @me' 0 '' "$REPO" "" "$FIXTURE_ROOT/missing"
free() {
  local n
  for n in "$@"; do expect_holder "#$n stays free" "^$n: free" "$n"; done
}

# Review point 1: a redirect number is not an issue.
check "another session holds #2" other 'gh issue edit 2 --add-assignee @me' 0 'you now hold #2'
check "2>&1 is not issue #2" r 'gh issue edit 20 --add-assignee @me 2>&1 | tail -1' 0 'you now hold #20 as'
check "other redirects are not issues" r \
  'gh issue edit 21 --add-assignee @me 2>/dev/null >out.txt 1>>log &>all <<<"5"' 0 'you now hold #21 as'
check "a quoted > stays text" r 'gh issue edit 22 --body "a 2> 3" --add-assignee @me' 0 'you now hold #22 as'
free 1 3 5

# Review point 2: loops and prefixes.
for command in 'for n in 30; do gh issue edit $n --add-assignee @me; done' \
  'while read n; do gh issue edit "$n" --add-assignee @me; done' \
  'echo 30 | xargs gh issue edit --add-assignee @me' \
  'sudo gh issue edit 30 --add-assignee @me' \
  '"$GH" issue edit 30 --add-assignee @me' \
  'gh issue edit 30 --add-assignee "$who"'; do
  check "refused: $command" r "$command" 2 'literal|on its own'
done
n=31
for form in 'if %s; then echo ok; fi' '{ %s; }' '! %s' 'timeout 30 %s' 'timeout -k 5 30s %s' 'env A=1 %s' \
  'for x in 1; do %s; done' 'bash -c "%s"' 'out="$(%s)"' 'out=`%s`'; do
  # shellcheck disable=SC2059 # the form is the format string
  command="$(printf -- "$form" "gh issue edit $n --add-assignee @me")"
  check "claims in: $command" r "$command" 0 "you now hold #$n as"
  n=$((n + 1))
done

# Review point 3: the repository from the URL, an earlier -R, and GH_REPO.
n=50
for form in 'gh issue edit https://github.com/o/other/issues/%s' 'gh -R o/other issue edit %s' \
  'gh issue -R o/other edit %s' 'gh issue edit %s -Ro/other' 'GH_REPO=o/other gh issue edit %s' \
  'env GH_REPO=o/other gh issue edit %s' 'export GH_REPO=o/other && gh issue edit %s'; do
  # shellcheck disable=SC2059
  command="$(printf -- "$form" "$n") --add-assignee @me"
  check "other repo: $command" r "$command" 0 "you now hold #$n as"
  expect_holder "claimed on o/other: $command" "^$n: held by r " "$n" "$FIXTURE_ROOT/github.com/o/other.git"
  free "$n"
  n=$((n + 1))
done
check "an issue URL of another host is refused" r 'gh issue edit https://ghe.example.com/o/other/issues/60 --add-assignee @me' 2 'cannot find the remote'
check "a variable repository is refused" r 'gh -R "$R" issue edit 60 --add-assignee @me' 2 'literal owner/repo'
check "URL and -R that differ are refused" r \
  'gh -R o/r issue edit https://github.com/o/other/issues/60 --add-assignee @me' 2 'different repositories'
check "a refused command claims nothing" r \
  'gh issue edit 61 --add-assignee @me && gh issue edit $x --add-assignee @me' 2 'literal'
check "a held second issue gives the first back" r 'gh issue edit 62 2 --add-assignee @me' 2 'another session'
free 60 61 62

# Review point 4: cd.
mkdir "$REPO/sub dir"
check "cd to a literal folder works" r 'cd "sub dir" && gh issue edit 70 --add-assignee @me' 0 'you now hold #70'
for command in 'cd "$WT" && gh issue edit 71 --add-assignee @me' 'cd - && gh issue edit 71 --add-assignee @me' \
  'cd /no/such/folder; gh issue edit 71 --add-assignee @me'; do
  check "unknown folder: $command" r "$command" 2 'Use a literal path'
done
check "unknown folder without an assignment stays silent" r 'cd "$WT" && gh issue list --assignee @me' 0 ''
free 71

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

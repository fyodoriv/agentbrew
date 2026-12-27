#!/bin/bash
# Test fixture for checks/gh-pr-body-file-shared-tmp.sh.
# Run: bash gh-pr-body-file-shared-tmp.test.sh
# The fixture sends literal shell commands to the hook.
# shellcheck disable=SC2016
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/gh-pr-body-file-shared-tmp.sh"
PASS=0
FAIL=0
LAST_STDERR=""
ROOT="$(mktemp -d)" || exit 2
trap 'rm -rf "$ROOT"' EXIT
export HOOK_DECISIONS_LOG="$ROOT/decisions.jsonl"
unset HOOK_SESSION_ID

# Set the hook's temp root and session ID to keep the cases machine-independent.
SANDBOX_TMP=/tmp/claude-501
SESSION_ID=874813e7-477c-46b2-a8a9-7c6f463b6fe0

check_in() { # hook-TMPDIR label expected-exit command
  local input got
  input=$(jq -nc --arg c "$4" --arg session "$SESSION_ID" '{session_id:$session,hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c}}')
  LAST_STDERR="$(TMPDIR="$1" bash "$SCRIPT" <<<"$input" 2>&1 >/dev/null)"
  got=$?
  if [ "$got" = "$3" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    echo "FAIL $2: expected $3, got $got"
  fi
}
check() { check_in "$SANDBOX_TMP" "$@"; }

# Blocked: a fixed name in a temp folder that every session shares.
check "the 2026-12 mixup: edit with \$TMPDIR/pr-body.md" 2 'gh pr edit 12 --body-file "$TMPDIR/pr-body.md"'
example="$(printf '%s\n' "$LAST_STDERR" | awk '/^Example: / {sub(/^Example: /, ""); print; exit}')"
if [[ "$LAST_STDERR" == *mktemp* && "$LAST_STDERR" == *"literal absolute path"* && "$LAST_STDERR" == *scratchpad* && -n "$example" ]]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  echo "FAIL block message names mktemp and the session scratchpad"
fi
check "the body option in the block message passes" 0 "gh pr edit 12 $example"
check_retry() {
  local operation="$1" flag="$2" retry
  check "shared path blocks" 2 "$operation $flag /tmp/fixture-marker"
  check "repeated shared path still blocks" 2 "$operation $flag /tmp/fixture-marker"
  retry="$(printf '%s\n' "$LAST_STDERR" | awk '/^Example: / {sub(/^Example: /, ""); print; exit}')"
  if [[ "$retry" == "$flag /"* && "$LAST_STDERR" != *fixture-marker* && "$LAST_STDERR" != *"gh pr edit"* ]]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    echo "FAIL retry must preserve the operation and omit the rejected path"
  fi
  check "retry with the suggested file option passes" 0 "$operation $retry"
}
check_retry "gh issue comment 12" --body-file
check_retry "gh release edit v1" --notes-file
check_retry "gh api repos/o/r/issues" --input
jq -es 'any(.[]; .hookId == "gh-pr-body-file-shared-tmp" and .decision == "block")' "$ROOT/decisions.jsonl" >/dev/null ||
  { echo "FAIL synthetic decisions need a private fixture log"; FAIL=$((FAIL + 1)); }
check "create with an unquoted path" 2 'gh pr create --title x --body-file $TMPDIR/pr-body.md'
check "--body-file= with \${TMPDIR}" 2 'gh pr create --title x --body-file=${TMPDIR}/pr-body.md'
check "\${TMPDIR:-/tmp} default form" 2 'gh pr create --body-file "${TMPDIR:-/tmp}/pr-body.md"'
check "\${TMPDIR} with no slash" 2 'gh pr create --body-file "${TMPDIR}pr-body.md"'
check "short flag -F" 2 'gh pr edit 12 -F "$TMPDIR/pr-body.md"'
check "single-quoted literal path" 2 "gh pr edit 12 --body-file '/tmp/claude-501/pr-body.md'"
check "literal sandbox path" 2 'gh pr edit 12 --body-file /tmp/claude-501/pr-body.md'
check "literal /private/tmp path" 2 'gh pr edit 12 --body-file /private/tmp/claude-501/pr-body.md'
check "literal /tmp path" 2 'gh pr create --body-file /tmp/pr-body.md'
check "literal /var/tmp path" 2 'gh pr create --body-file /var/tmp/pr-body.md'
check "literal macOS per-user temp path" 2 'gh pr create --body-file /var/folders/ab/cdefgh123456/T/pr-body.md'
check "doubled slash" 2 'gh pr create --body-file /tmp/claude-501//pr-body.md'
check "issue number in the name is still fixed" 2 'gh pr edit 12 --body-file "$TMPDIR/pr-body-2006.md"'
check "fixed subfolder" 2 'gh pr edit 12 --body-file "$TMPDIR/pr-2006/body.md"'
check "mktemp template that was never filled in" 2 'gh pr edit 12 --body-file "$TMPDIR/pr-body.XXXXXX.md"'
check "variable set in the same command" 2 'BODY="$TMPDIR/pr-body.md"; gh pr create --title x --body-file "$BODY"'
check "\${VAR} set in the same command" 2 'f=/tmp/pr-body.md && gh pr create --title x --body-file ${f}'
check "body read with cat" 2 'gh pr create --title x --body "$(cat "$TMPDIR/pr-body.md")"'
check "body read with cat, unquoted" 2 'gh pr edit 12 --body "$(cat /tmp/claude-501/pr-body.md)"'
check "title with & before the flag" 2 'gh pr create --title "a & b" --body-file "$TMPDIR/pr-body.md"'
check "backslash continuation" 2 'gh pr create --title x \
  --body-file "$TMPDIR/pr-body.md"'
check "after a heredoc that writes the file" 2 'cat > "$TMPDIR/pr-body.md" <<EOF
## Summary
EOF
gh pr create --title x --body-file "$TMPDIR/pr-body.md"'
check "after cd and an env prefix" 2 'cd repo && GH_HOST=github.com gh pr edit 12 --body-file "$TMPDIR/pr-body.md"'
check "repo flag before pr" 2 'gh -R o/r pr edit 12 --body-file "$TMPDIR/pr-body.md"'
check "--repo= before pr with -F" 2 'gh --repo=o/r pr create -F /tmp/pr-body.md'
check "--repo before pr with cat body" 2 'gh --repo o/r pr create --body "$(cat /tmp/pr-body.md)"'
check "repo flag between pr and edit" 2 'gh pr -R o/r edit 12 --body-file "$TMPDIR/pr-body.md"'
check_in /opt/agent-tmp "literal path under the hook's own TMPDIR" 2 'gh pr edit 12 --body-file /opt/agent-tmp/pr-body.md'
check_in /opt/agent-tmp/ "\$TMPDIR with a trailing slash" 2 'gh pr edit 12 --body-file "$TMPDIR/pr-body.md"'

check "PR comment" 2 'gh pr comment 12 --body-file "$TMPDIR/body.md"'
check "issue comment short flag with equals" 2 'gh issue comment 12 -R o/r -F=/tmp/body.md'
check "issue comment long flag" 2 'gh issue comment 12 --body-file /tmp/body.md'
check "issue creation" 2 'gh issue create -F/tmp/body.md'
check "release notes" 2 'gh release create v1 --notes-file=/tmp/notes.md'
check "release edit" 2 'gh release edit v1 -F /private/var/folders/ab/cdefgh123456/T/notes.md'
check "API input" 2 'gh api repos/o/r/issues --method POST --input /tmp/request.json'
check "API field is not a body-file flag" 0 'gh api repos/o/r/issues -F body=@/example/scratchpad/body.md'
check "quoted option example followed by a real flag" 2 'gh pr create --title "a & b" -F /tmp/body.md'
check "an option mentioned in a quoted title" 0 'gh pr create --title "use --body-file /tmp/example.md in the example"'
check "a second call can use an unsafe body" 2 'gh issue comment 12 -F /example/scratchpad/body.md; gh issue comment 12 -F /tmp/body.md'
check "random-looking file name" 2 'gh pr edit 12 --body-file /tmp/claude-501/tmp.Xk3LmQ9aZp'
check "random-looking directory" 2 'gh pr edit 12 --body-file /tmp/claude-501/tmp.Qw7ErT2y/pr-body.md'
check "mixed letters and digits in a fixed filename" 2 'gh pr edit 12 --body-file /tmp/prbody2006.md'
check "expansion inside a shared temp path" 2 'gh pr create --body-file "$TMPDIR/pr-body-$$.md"'
check "a fixed path through a directory variable" 2 'T=/tmp; gh pr create -F "$T/body.md"'
check "the caller can expand TMPDIR differently from the hook" 2 'gh pr create --body-file "$TMPDIR"'
check "another session scratchpad" 2 'gh pr create --body-file /tmp/claude-501/repo/374813e7-477c-46b2-a8a9-7c6f463b6fe0/scratchpad/body.md'
check_in /tmp/session-8f3a2b1c9d "per-session TMPDIR does not authorize expansion in another environment" 2 'gh pr create --body-file "$TMPDIR/body.md"'

# Allowed workflows.
check "absolute session scratchpad" 0 'gh pr create --body-file /example/scratchpad/agentbrew-2504-body.md'
check "this session scratchpad under the system temp root" 0 'gh pr create --body-file /private/tmp/claude-501/-Users-me-repo/874813e7-477c-46b2-a8a9-7c6f463b6fe0/scratchpad/pr-body.md'
check "same-call mktemp directory and write" 0 'T=$(mktemp -d); printf "%s\n" "## Summary" >"$T/b.md"; gh pr edit 12 --body-file "$T/b.md"'
check "same-call mktemp directory and tee" 0 'T=$(mktemp -d); printf x | tee $T/b.md; gh pr edit 12 -F "$T/b.md"'
check "same-call mktemp directory and cp" 0 'T=$(mktemp -d) && cp src $T/b.md && gh issue comment 12 -F "${T}/b.md"'
check "cp must write the requested file" 2 'T=$(mktemp -d); cp "$T/b.md" other; gh pr edit 12 -F "$T/b.md"'
check "same-call mktemp directory and heredoc" 0 'T="$(mktemp -d "${TMPDIR:-/tmp}/post.XXXXXXXX")" &&
cat >"${T}/b.md" <<EOF
## Summary
EOF
gh issue comment 12 -F "${T}/b.md"'
check "fresh directory without a write" 2 'T=$(mktemp -d); gh pr edit 12 --body-file "$T/b.md"'
check "directory from a dry run" 2 'T=$(mktemp -d -u); printf x >"$T/b.md"; gh pr edit 12 --body-file "$T/b.md"'
check "fresh directory with a write to a different file" 2 'T=$(mktemp -d); printf x >"$T/a.md"; gh pr edit 12 --body-file "$T/b.md"'
check "fresh directory reassigned to a shared directory" 2 'T=$(mktemp -d); T=/tmp; printf x >"$T/b.md"; gh pr edit 12 --body-file "$T/b.md"'
check "a later write does not qualify" 2 'T=$(mktemp -d); gh pr edit 12 -F "$T/b.md"; printf x >"$T/b.md"'
check "traversal leaves fresh directory" 2 'T=$(mktemp -d); printf x >"$T/../b.md"; gh pr edit 12 -F "$T/../b.md"'
check "relative path in the repo" 0 'gh pr create --title x --body-file pr-body.md'
check "absolute path outside temp folders" 0 'gh pr create --title x --body-file /Users/me/repo/.git/pr-body.md'
check "home path" 0 'gh pr create --title x --body-file ~/notes/pr-body.md'
check "variable set elsewhere" 0 'gh pr create --title x --body-file "$BODY_FILE"'
check "stdin body" 0 'printf "%s\n" "## Summary" | gh pr create --title x --body-file -'
check "inline body" 0 'gh pr create --title x --body "## Summary"'
check "inline body that reads a repo file" 0 'gh pr create --title x --body "$(cat pr-body.md)"'
check "gh pr edit with no body" 0 'gh pr edit 12 --add-label bug'
check "gh pr view" 0 'gh pr view 12'
check "quoted mention in an echo" 0 "echo 'gh pr edit 12 --body-file \$TMPDIR/pr-body.md'"
check "quoted mention after a separator" 0 'echo "example; gh issue comment 12 -F /tmp/body.md here"'
check "mention in a commit message" 0 'git commit -m "docs: gh pr edit --body-file $TMPDIR/pr-body.md is blocked"'
check "grep -F in a later command" 0 'gh pr edit 12 --add-label bug && git log --oneline | grep -F /tmp/pr-body.md'
check_in / "a TMPDIR of / does not make every path a temp path" 0 'gh pr create --title x --body-file /Users/me/repo/pr-body.md'

input=$(jq -nc '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:"gh pr edit 12 --body-file /tmp/pr-body.md"}}')
if HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP=1 bash "$SCRIPT" <<<"$input" >/dev/null 2>&1; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  echo "FAIL bypass env var: expected 0"
fi
input=$(jq -nc '{hook_event_name:"PreToolUse",tool_name:"Write",tool_input:{file_path:"/tmp/pr-body.md"}}')
if bash "$SCRIPT" <<<"$input" >/dev/null 2>&1; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  echo "FAIL non-Bash tool: expected 0"
fi

check "script heredoc is data" 0 $'cat > release.sh <<\'EOF\'\ngh pr create --body-file /tmp/pr-body.md\nEOF'
check "stdin PR example is data" 0 $'gh pr create --body-file - <<\'EOF\'\n## Summary\nFix the retry loop because requests time out.\ngh pr create --body-file /tmp/pr-body.md\nEOF'

echo "gh-pr-body-file-shared-tmp.sh: $PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]

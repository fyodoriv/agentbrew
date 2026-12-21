#!/bin/bash
# Test fixture for checks/gh-pr-body-file-shared-tmp.sh.
# Run: bash gh-pr-body-file-shared-tmp.test.sh
set -uo pipefail
SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/gh-pr-body-file-shared-tmp.sh"
PASS=0
FAIL=0
LAST_STDERR=""

# The hook reads its own TMPDIR to resolve `$TMPDIR` in a command. Each case
# sets it, so the result does not depend on the machine that runs the fixture.
SANDBOX_TMP=/tmp/claude-501

check_in() { # hook-TMPDIR label expected-exit command
  local input got
  input=$(jq -nc --arg c "$4" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c}}')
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
if [[ "$LAST_STDERR" == *mktemp* && "$LAST_STDERR" == *scratchpad* ]]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  echo "FAIL block message names mktemp and the session scratchpad"
fi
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

# Allowed: a path that only this session owns, or one the hook cannot read.
check "mktemp path in a variable" 0 'body="$(mktemp)"; printf "%s\n" "## Summary" >"$body"; gh pr edit 12 --body-file "$body"'
check "unquoted mktemp in a variable" 0 'body=$(mktemp -t pr-body); gh pr edit 12 --body-file $body'
check "mktemp inline" 0 'gh pr edit 12 --body-file "$(mktemp)"'
check "literal mktemp path" 0 'gh pr edit 12 --body-file /tmp/claude-501/tmp.Xk3LmQ9aZp'
check "literal mktemp template path" 0 'gh pr edit 12 --body-file "$TMPDIR/pr-body.a8Fk2Q"'
check "file in a mktemp -d folder" 0 'gh pr edit 12 --body-file /tmp/claude-501/tmp.Qw7ErT2y/pr-body.md'
check "session scratchpad" 0 'gh pr create --body-file /private/tmp/claude-501/-Users-me-repo/874813e7-477c-46b2-a8a9-7c6f463b6fe0/scratchpad/pr-body.md'
check "known limit: a fixed name that mixes letters and digits" 0 'gh pr edit 12 --body-file /tmp/prbody2006.md'
check "relative path in the repo" 0 'gh pr create --title x --body-file pr-body.md'
check "absolute path outside temp folders" 0 'gh pr create --title x --body-file /Users/me/repo/.git/pr-body.md'
check "home path" 0 'gh pr create --title x --body-file ~/notes/pr-body.md'
check "variable set elsewhere" 0 'gh pr create --title x --body-file "$BODY_FILE"'
check "expansion inside the name" 0 'gh pr create --title x --body-file "$TMPDIR/pr-body-$$.md"'
check "stdin body" 0 'printf "%s\n" "## Summary" | gh pr create --title x --body-file -'
check "inline body" 0 'gh pr create --title x --body "## Summary"'
check "inline body that reads a repo file" 0 'gh pr create --title x --body "$(cat pr-body.md)"'
check "gh pr edit with no body" 0 'gh pr edit 12 --add-label bug'
check "gh pr view" 0 'gh pr view 12'
check "gh pr comment is out of scope" 0 'gh pr comment 12 --body-file "$TMPDIR/pr-body.md"'
check "quoted mention in an echo" 0 "echo 'gh pr edit 12 --body-file \$TMPDIR/pr-body.md'"
check "mention in a commit message" 0 'git commit -m "docs: gh pr edit --body-file $TMPDIR/pr-body.md is blocked"'
check "grep -F in a later command" 0 'gh pr edit 12 --add-label bug && git log --oneline | grep -F /tmp/pr-body.md'
check_in / "a TMPDIR of / does not make every path a temp path" 0 'gh pr create --title x --body-file /Users/me/repo/pr-body.md'
check_in /tmp/session-8f3a2b1c9d "\$TMPDIR that is one session's own folder" 0 'gh pr edit 12 --body-file "$TMPDIR/pr-body.md"'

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

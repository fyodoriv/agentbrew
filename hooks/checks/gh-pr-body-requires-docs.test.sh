#!/bin/bash
# Test fixture for checks/gh-pr-body-requires-docs.sh

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/gh-pr-body-requires-docs.sh"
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

run_hook() {
  local exit_code
  exit_code=$(echo "$1" | bash "$SCRIPT" 2>/dev/null; echo $?)
  echo "$exit_code" | tail -1
}

pr_create() {
  printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh pr create --body \\"%s\\""}}' "$1"
}

assert_exit_code "Test 1 (## Docs section)" 0 "$(run_hook "$(pr_create '## Summary\\nWhy.\\n\\n## Docs\\n- README.md: new flag')")"
assert_exit_code "Test 2 (Docs: none with reason)" 0 "$(run_hook "$(pr_create '## Summary\\nWhy.\\n\\nDocs: none — internal refactor, no behavior change')")"
assert_exit_code "Test 3 (Docs: none with -- and a reason)" 0 "$(run_hook "$(pr_create 'Docs: none -- test-only change')")"
assert_exit_code "Test 4 (no docs line blocks)" 2 "$(run_hook "$(pr_create '## Summary\\nWhy.\\n\\n## Details\\n- a')")"
assert_exit_code "Test 5 (Docs: none without a reason blocks)" 2 "$(run_hook "$(pr_create '## Summary\\nWhy.\\n\\nDocs: none')")"
assert_exit_code "Test 6 (## Docs inside a longer heading blocks)" 2 "$(run_hook "$(pr_create '## Docs-free refactor\\nWhy.')")"
assert_exit_code "Test 7 (gh pr view passes)" 0 "$(run_hook '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"gh pr view 12"}}')"
assert_exit_code "Test 8 (not Bash passes)" 0 "$(run_hook '{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"x"}}')"

TEST9_EXIT=$(HOOK_BYPASS_GH_PR_BODY_REQUIRES_DOCS=1 bash -c "echo '$(pr_create 'no docs')' | bash '$SCRIPT' 2>/dev/null; echo \$?" | tail -1)
assert_exit_code "Test 9 (bypass env var)" 0 "$TEST9_EXIT"

# Build the payload with jq: macOS bash 3.2 brace-expands a {"a","b"} JSON
# literal nested in "$(...)", which splits it into several arguments.
body_file_input() {
  jq -nc --arg cmd "gh pr create --body-file $1" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$cmd}}'
}
BODY_FILE="$(mktemp)"
printf '## Summary\nWhy.\n\n## Docs\n- AGENTS.md: new gotcha\n' > "$BODY_FILE"
assert_exit_code "Test 10 (--body-file with ## Docs)" 0 "$(run_hook "$(body_file_input "$BODY_FILE")")"
printf '## Summary\nWhy.\n' > "$BODY_FILE"
assert_exit_code "Test 11 (--body-file without docs blocks)" 2 "$(run_hook "$(body_file_input "$BODY_FILE")")"
printf '%s\n' '## Summary' 'Read `C:\config`.' '## Docs' 'Updated.' > "$BODY_FILE"
assert_exit_code "body file keeps Docs after a Windows path" 0 "$(run_hook "$(body_file_input "$BODY_FILE")")"
printf '%s\n' '## Summary' 'Literal text: \n## Docs' > "$BODY_FILE"
assert_exit_code "body file needs a real Docs heading" 2 "$(run_hook "$(body_file_input "$BODY_FILE")")"
rm -f "$BODY_FILE"
body_dir="$(mktemp -d)"
trap 'rm -rf "$body_dir"' EXIT
printf '## Summary\nWhy.\n## Docs\nUpdated.\n' >"$body_dir/body.md"
printf '## Summary\nWhy.\n' >"$body_dir/nodocs.md"
check_body() {
  local input
  input="$(jq -nc --arg cwd "$body_dir" --arg cmd "gh pr create --body $3" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",cwd:$cwd,tool_input:{command:$cmd}}')"
  assert_exit_code "$1" "$2" "$(run_hook "$input")"
}
check_body "cat relative to hook cwd" 0 '"$(cat body.md)"'
check_body "cat missing Docs" 2 '"$(cat nodocs.md)"'
check_body "cat absolute path missing Docs" 2 "\"\$(cat $body_dir/nodocs.md)\""
check_body "variable body is unknown" 0 '"$BODY"'
check_body "missing file is unknown" 0 '"$(cat missing.md)"'
check_body "single quotes keep a literal variable" 2 "'\$BODY'"
check_body "compound command is unknown" 0 "\"\$(cat nodocs.md; touch $body_dir/ran)\""
assert_exit_code "never run body commands" 0 "$(test ! -e "$body_dir/ran"; echo $?)"

# Heredoc bodies span many lines; the hook must still read them.
heredoc_input() {
  jq -nc --arg cmd "$1" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$cmd}}'
}
HEREDOC_NO_DOCS=$'gh pr create --title "x" --body "$(cat <<\'EOF\'\n## Summary\nWhy.\n\n## Details\n- a\nEOF\n)"'
HEREDOC_DOCS=$'gh pr create --title "x" --body "$(cat <<\'EOF\'\n## Summary\nWhy.\n\n## Docs\n- README.md: x\nEOF\n)"'
assert_exit_code "Test 12 (heredoc body without docs blocks)" 2 "$(run_hook "$(heredoc_input "$HEREDOC_NO_DOCS")")"
assert_exit_code "Test 13 (heredoc body with ## Docs)" 0 "$(run_hook "$(heredoc_input "$HEREDOC_DOCS")")"

# A command that only mentions gh pr create in quoted text is not a PR command.
assert_exit_code "Test 14 (gh pr create inside echoed JSON passes)" 0 "$(run_hook "$(heredoc_input "echo '{\"command\":\"gh pr create --body x\"}' | bash hook.sh")")"
assert_exit_code "Test 15 (gh pr create inside a python string passes)" 0 "$(run_hook "$(heredoc_input $'python3 - <<\'PY\'\ns = \'gh pr create --body x\'\nPY')")"
assert_exit_code "Test 16 (after && with an env prefix still blocks)" 2 "$(run_hook "$(heredoc_input 'cd repo && GH_HOST=github.com gh pr create --body "## Summary"')")"
assert_exit_code "Test 17 (inside \$( ) still blocks)" 2 "$(run_hook "$(heredoc_input 'url=$(gh pr create --body "## Summary")')")"

assert_exit_code "script heredoc is data" 0 "$(run_hook "$(heredoc_input $'cat > release.sh <<\'EOF\'\ngh pr create --body "hi"\nEOF')")"
assert_exit_code "stdin PR example is data" 0 "$(run_hook "$(heredoc_input $'gh pr create --body-file - <<\'EOF\'\n## Summary\nFix the retry loop because requests time out.\ngh pr create --body "hi"\n## Docs\nUpdated.\nEOF')")"
assert_exit_code "stdin PR without Docs blocks" 2 "$(run_hook "$(heredoc_input $'gh pr edit 1 --body-file=- <<-"END"\n\t## Summary\n\tMissing section.\n\tEND')")"
assert_exit_code "real PR after script still blocks" 2 "$(run_hook "$(heredoc_input $'cat <<EOF\n## Docs\nEOF\ngh pr create --body "hi"')")"
assert_exit_code "script cannot override real body" 0 "$(run_hook "$(heredoc_input $'cat <<EOF\ngh pr create --body "hi"\nEOF\ngh pr create --body "## Docs"')")"
assert_exit_code "unrelated heredoc cannot supply Docs" 2 "$(run_hook "$(heredoc_input $'cat <<EOF\n## Docs\nEOF\ngh pr create --body-file - <<PR\n## Summary\nPR')")"

assert_exit_code "cat body example is data" 0 "$(run_hook "$(heredoc_input $'gh pr create --body "$(cat <<EOF\n## Docs\ngh pr create --body "hi"\nEOF\n)"')")"
assert_exit_code "flag after redirect still checks stdin" 2 "$(run_hook "$(heredoc_input $'gh pr create <<PR --body-file "-"\n## Summary\nPR')")"

# Global flags between gh and pr do not hide the PR command (#2381).
assert_exit_code "gh -R before pr without Docs blocks" 2 "$(run_hook "$(heredoc_input 'gh -R o/r pr create --body "## Summary"')")"
assert_exit_code "gh --repo= before pr without Docs blocks" 2 "$(run_hook "$(heredoc_input 'gh --repo=o/r pr edit 1 --body "## Summary"')")"
assert_exit_code "gh --repo before pr with stdin body blocks" 2 "$(run_hook "$(heredoc_input $'gh --repo o/r pr create --body-file - <<\'EOF\'\n## Summary\nNo docs.\nEOF')")"
assert_exit_code "gh pr -R between pr and create blocks" 2 "$(run_hook "$(heredoc_input 'gh pr -R o/r create --body "## Summary"')")"

check_file_heredoc() {
  local input
  input="$(jq -nc --arg cwd "$body_dir" --arg cmd "$3" \
    '{hook_event_name:"PreToolUse",tool_name:"Bash",cwd:$cwd,tool_input:{command:$cmd}}')"
  assert_exit_code "$1" "$2" "$(run_hook "$input")"
}

check_file_heredoc "same-command write replaces stale body without Docs" 0 \
  $'cat > nodocs.md <<\'EOF\'\n## Docs\nUpdated.\nEOF\ngh pr create --body-file nodocs.md'
check_file_heredoc "same-command write supplies body before file exists" 2 \
  $'cat > new.md <<EOF && gh pr create --body-file=new.md\n## Summary\nMissing section.\nEOF'
check_file_heredoc "same-command write replaces stale body with Docs" 2 \
  $'cat <<-"EOF" > "./body.md"\n\t## Summary\n\tEOF\ngh pr edit 1 --body-file=\'body.md\''
check_file_heredoc "quoted path with spaces and absolute read" 2 \
  $'cat > "new body.md" <<\'EOF\'\n## Summary\nEOF\n'"gh pr create --body-file \"$body_dir/new body.md\""
check_file_heredoc "unrelated write leaves the body file in use" 2 \
  $'cat > other.md <<EOF\n## Docs\nEOF\ngh pr create --body-file nodocs.md'
check_file_heredoc "later write leaves the body file in use" 2 \
  $'gh pr create --body-file nodocs.md\ncat > nodocs.md <<EOF\n## Docs\nEOF'
check_file_heredoc "last matching write supplies the body" 2 \
  $'cat > body.md <<EOF\n## Docs\nEOF\ncat > body.md <<EOF\n## Summary\nEOF\ngh pr create --body-file body.md'
check_file_heredoc "flags inside heredoc examples stay data" 2 \
  $'cat > new.md <<EOF\ngh pr create --body-file body.md\n## Summary\nEOF\ngh pr create --body-file new.md'
check_file_heredoc "quoted flag text cannot select a different file" 2 \
  $'cat > new.md <<EOF\n## Summary\nEOF\ncat > example.md <<EOF\n## Docs\nEOF\ngh pr create --title "Example --body-file example.md" --body-file new.md'
assert_exit_code "inspection does not write the body file" 0 "$(test ! -e "$body_dir/new.md"; echo $?)"

source "$(dirname "$SCRIPT")/../lib/gh-pr-body-forms.test.sh"
body_forms check_body_hook '## Summary
Why.'

echo ""
echo "gh-pr-body-requires-docs.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0

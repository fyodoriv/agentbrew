#!/bin/bash
# Test fixture for checks/no-binary-screenshots.sh
#
# Tests the hook by piping fixture JSON inputs to it and asserting the
# exit code. Run: `bash no-binary-screenshots.test.sh`
# (assumes you're in agentbrew/hooks/checks/).
#
# Hook contract (from no-binary-screenshots.sh header): PreToolUse on
# Bash, verdict BLOCK (exit 2) when `git add` stages a
# png/jpg/jpeg/gif/webp/bmp file outside the exempt locations
# (__storyshots__/, favicon, fixtures/, snapshots/). SVG and non-image
# files are allowed. Bypass var: HOOK_BYPASS_NO_BINARY_SCREENSHOTS=1.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/no-binary-screenshots.sh"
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

# Test 1: clean `git add <source-file>` (no image) → allow (exit 0)
TEST1_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git add src/index.ts"}}'
TEST1_EXIT=$(echo "$TEST1_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST1_EXIT=$(echo "$TEST1_EXIT" | tail -1)
assert_exit_code "Test 1 (clean git add source file)" 0 "$TEST1_EXIT"

# Test 2: violating `git add screenshots/dashboard.png` → block (exit 2)
TEST2_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git add screenshots/dashboard.png"}}'
TEST2_EXIT=$(echo "$TEST2_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST2_EXIT=$(echo "$TEST2_EXIT" | tail -1)
assert_exit_code "Test 2 (git add .png blocks)" 2 "$TEST2_EXIT"

# Test 3: non-Bash tool (Write) → hook bypasses (exit 0)
TEST3_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/foo.sh","content":"git add screenshots/dashboard.png"}}'
TEST3_EXIT=$(echo "$TEST3_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST3_EXIT=$(echo "$TEST3_EXIT" | tail -1)
assert_exit_code "Test 3 (non-Bash tool bypasses)" 0 "$TEST3_EXIT"

# Test 4: non git-add Bash command → hook bypasses (exit 0)
TEST4_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"echo hello.png"}}'
TEST4_EXIT=$(echo "$TEST4_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST4_EXIT=$(echo "$TEST4_EXIT" | tail -1)
assert_exit_code "Test 4 (non git-add bypasses)" 0 "$TEST4_EXIT"

# Test 5: bypass env var set with otherwise-violating command → allow (exit 0)
TEST5_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git add foo.png"}}'
TEST5_EXIT=$(HOOK_BYPASS_NO_BINARY_SCREENSHOTS=1 bash -c "echo '$TEST5_INPUT' | bash '$SCRIPT' 2>/dev/null; echo \$?")
TEST5_EXIT=$(echo "$TEST5_EXIT" | tail -1)
assert_exit_code "Test 5 (HOOK_BYPASS env var allows)" 0 "$TEST5_EXIT"

# Test 6: documented exemption — png under __storyshots__ → allow (exit 0)
TEST6_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git add src/components/__storyshots__/button.png"}}'
TEST6_EXIT=$(echo "$TEST6_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST6_EXIT=$(echo "$TEST6_EXIT" | tail -1)
assert_exit_code "Test 6 (__storyshots__ png allowed)" 0 "$TEST6_EXIT"

# Test 7: documented exemption — SVG is text, not a binary screenshot → allow
TEST7_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git add docs/architecture.svg"}}'
TEST7_EXIT=$(echo "$TEST7_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST7_EXIT=$(echo "$TEST7_EXIT" | tail -1)
assert_exit_code "Test 7 (svg allowed)" 0 "$TEST7_EXIT"

check_add() { # $1 label, $2 expected exit, $3 git add command
  local input rc
  input="$(jq -cn --arg cmd "$3" '{hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$cmd}}')"
  rc=$(printf '%s' "$input" | bash "$SCRIPT" >/dev/null 2>&1; echo $?)
  assert_exit_code "$1" "$2" "$(printf '%s' "$rc" | tail -1)"
}

check_add "Playwright __screenshots__ baselines are allowed" 0 \
  "git add web/visual/__screenshots__/us-75-today-linux.png web/visual/__screenshots__/us-75-setup-linux.png"
check_add "Playwright spec-snapshots baselines are allowed" 0 \
  "git add web/e2e/home.spec.ts-snapshots/home-chromium-linux.png"
check_add "an ad-hoc screenshot beside a baseline is still blocked" 2 \
  "git add web/visual/__screenshots__/a-linux.png docs/error.png"
check_add "a screenshots folder is still blocked" 2 "git add screenshots/x.png"

check_add "worktree add" 2 'git -C /repo add shot.png'
check_add "first add in chain" 2 'git add shot.png && git add README.md'
# shellcheck disable=SC2016 # Pass a literal shell variable to the hook.
check_add "later add with Git options" 2 'git add README.md; git -c color.ui=false -C "$wt" add "my shot.PNG"'
check_add "quoted command is data" 0 'echo "git add shot.png"'
check_add "unrelated command has an image" 0 'git add src/a.ts && echo shot.png'

check_add "image in commit message" 0 'git add src/a.ts && git commit -m "docs: replace diagram.png with svg"'
check_add "example in PR body" 0 'gh pr create --body "Run git add on the code; screenshot.png is attached in the PR"'
check_add "quoted baseline with spaces" 0 'git add "e2e/__screenshots__/home page.png"'
check_add "literal screenshot" 2 'git add shot.png'
check_add "PR body from stdin" 0 "gh pr create --body-file - <<'BODY'
git add shot.png
BODY"
check_add "add on heredoc opener line" 2 'cat <<EOF && git add shot.png
text
EOF'
check_add "resume after heredoc with unmatched quote" 2 "cat <<EOF
don't parse this
EOF
git add shot.png"
check_add "queued and tab-indented heredocs" 0 $'cat <<FIRST <<-SECOND\ngit add first.png\nFIRST\n\tgit add second.png\n\tSECOND'
check_add "here-string does not hide later add" 2 $'cat <<<END\ngit add shot.png\nEND'
check_add "quoted marker does not hide later add" 2 $'echo "<<END"\ngit add shot.png\nEND'
check_add "here-string input is data" 0 'git add src/a.ts <<< shot.png'
check_add "command substitution in expanding body" 2 $'cat <<EOF\n$(git add shot.png)\nEOF'
check_add "literal substitution in quoted body" 0 $'cat <<"EOF"\n$(git add shot.png)\nEOF'

scratch="$(mktemp -d)" || exit 1
trap 'rm -rf "$scratch"' EXIT
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null
cd "$scratch" || exit 1
git init -q || exit 1
mkdir -p src fixtures "my shots" || exit 1
touch src/a.ts fixtures/ok.png "my shots/window view.webp" || exit 1
check_add "whole tree" 2 "git add -A"
check_add "whole tree from subdirectory" 2 "git -C src add --all"
check_add "directory with spaces" 2 'git add -- "my shots"'
check_add "quoted worktree directory" 2 'git -C "my shots" add .'
check_add "source only" 0 'git add src/a.ts'
check_add "exempt and clean directories" 0 'git add fixtures src'
check_add "only untracked images with update" 0 'git add -u'
printf '%s\n' '#!/bin/sh' 'touch replayed' >run-me
chmod +x run-me
check_add "configuration is never replayed" 2 'git -c core.fsmonitor="./run-me" add .'
assert_exit_code "Git configuration ignored" "" "$(if [ -e replayed ]; then echo replayed; fi)"
assert_exit_code "index untouched" "" "$(git ls-files)"
printf '%s\n' 'my shots/' > .gitignore
check_add "ignored screenshot" 0 "git add ."
check_add "forced ignored screenshot" 2 "git add -f ."
git add -f -- "my shots/window view.webp" || exit 1
check_add "unchanged indexed screenshot" 0 "git add ."
echo change >> "my shots/window view.webp"
check_add "modified tracked screenshot" 2 "git add --update"

rm "my shots/window view.webp"
check_add "deleted screenshot" 0 "git add -A"
check_add "exempt directory from within" 0 "git -C fixtures add ."

# Report
echo ""
echo "no-binary-screenshots.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0

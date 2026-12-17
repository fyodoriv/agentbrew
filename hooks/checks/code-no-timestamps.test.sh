#!/bin/bash
# Test fixture for checks/code-no-timestamps.sh
#
# Tests the hook by piping fixture JSON inputs to it and asserting the
# exit code + stderr shape. Run: `bash code-no-timestamps.test.sh`
# (assumes you're in agentbrew/hooks/checks/).

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/code-no-timestamps.sh"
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

# Test 1: Write with no timestamps → allow (exit 0)
TEST1_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/foo.ts","content":"export const foo = 1;"}}'
TEST1_EXIT=$(echo "$TEST1_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST1_EXIT=$(echo "$TEST1_EXIT" | tail -1)
assert_exit_code "Test 1 (clean Write)" 0 "$TEST1_EXIT"

# Test 2: Write with `// 2026-05-27` → block (exit 2)
TEST2_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/foo.ts","content":"// 2026-05-27 added the foo\nexport const foo = 1;"}}'
TEST2_EXIT=$(echo "$TEST2_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST2_EXIT=$(echo "$TEST2_EXIT" | tail -1)
assert_exit_code "Test 2 (Write with // 2026-05-27)" 2 "$TEST2_EXIT"

# Test 3: Edit with `# 2026-05-27` in new_string → block
TEST3_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/tmp/foo.sh","old_string":"","new_string":"# 2026-05-27: refactor\nrun_thing"}}'
TEST3_EXIT=$(echo "$TEST3_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST3_EXIT=$(echo "$TEST3_EXIT" | tail -1)
assert_exit_code "Test 3 (Edit with # 2026-05-27)" 2 "$TEST3_EXIT"

# Test 4: Edit with /* 2024-11-15 */ → block
TEST4_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/tmp/foo.js","old_string":"","new_string":"/* 2024-11-15 */ function bar() {}"}}'
TEST4_EXIT=$(echo "$TEST4_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST4_EXIT=$(echo "$TEST4_EXIT" | tail -1)
assert_exit_code "Test 4 (Edit with /* 2024-11-15 */)" 2 "$TEST4_EXIT"

# Test 5: Year-only reference is allowed (no full date)
TEST5_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/foo.ts","content":"// 2026 refactor pass\nexport const foo = 1;"}}'
TEST5_EXIT=$(echo "$TEST5_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST5_EXIT=$(echo "$TEST5_EXIT" | tail -1)
assert_exit_code "Test 5 (year-only reference allowed)" 0 "$TEST5_EXIT"

# Test 6: Markdown file is exempt
TEST6_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/CHANGELOG.md","content":"## 2026-05-27\n- bug fixes"}}'
TEST6_EXIT=$(echo "$TEST6_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST6_EXIT=$(echo "$TEST6_EXIT" | tail -1)
assert_exit_code "Test 6 (markdown exempt)" 0 "$TEST6_EXIT"

# Test 7: Bash tool is not Write/Edit, hook bypasses
TEST7_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"echo hello"}}'
TEST7_EXIT=$(echo "$TEST7_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST7_EXIT=$(echo "$TEST7_EXIT" | tail -1)
assert_exit_code "Test 7 (non-Write/Edit tool bypasses)" 0 "$TEST7_EXIT"

# Test 8: Bypass env var honored
TEST8_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/foo.ts","content":"// 2026-05-27 dated comment"}}'
TEST8_EXIT=$(HOOK_BYPASS_CODE_NO_TIMESTAMPS=1 bash -c "echo '$TEST8_INPUT' | bash '$SCRIPT' 2>/dev/null; echo \$?")
TEST8_EXIT=$(echo "$TEST8_EXIT" | tail -1)
assert_exit_code "Test 8 (HOOK_BYPASS env var allows)" 0 "$TEST8_EXIT"

# Test 9: Empty content bypasses
TEST9_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/tmp/foo.ts","content":""}}'
TEST9_EXIT=$(echo "$TEST9_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST9_EXIT=$(echo "$TEST9_EXIT" | tail -1)
assert_exit_code "Test 9 (empty content bypasses)" 0 "$TEST9_EXIT"

# Tests 10-15: the false blocks from issue #1971 now pass.
run_hook() {
  echo "$1" | bash "$SCRIPT" 2>/dev/null
  echo $?
}

TEST10_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/changelog.test.ts","content":"const md = \"## 2026-05-27\\n- fixed the parser\";"}}'
assert_exit_code "Test 10 (test file with a dated fixture string)" 0 "$(run_hook "$TEST10_INPUT" | tail -1)"

TEST11_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/w/revamp/tests/acceptance-integrity.bats","old_string":"STORY_NOW=0","new_string":"STORY_NOW=1796650000 # 2026-12-07 13:26:40 UTC"}}'
assert_exit_code "Test 11 (bats file under tests/)" 0 "$(run_hook "$TEST11_INPUT" | tail -1)"

TEST12_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/w/src/legacy.ts","old_string":"// 2026-05-27 old note\nconst a = 1;","new_string":"// 2026-05-27 old note\nconst a = 2;"}}'
assert_exit_code "Test 12 (Edit keeps an existing dated comment)" 0 "$(run_hook "$TEST12_INPUT" | tail -1)"

TEST13_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/docs/blog/release.mdx","content":"{/* 2026-05-27 */}\n# Release"}}'
assert_exit_code "Test 13 (.mdx exempt)" 0 "$(run_hook "$TEST13_INPUT" | tail -1)"

TEST14_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/hooks/checks/code-no-timestamps.test.sh","content":"# 2026-05-27 fixture\necho ok"}}'
assert_exit_code "Test 14 (the hook's own test file)" 0 "$(run_hook "$TEST14_INPUT" | tail -1)"

TEST15_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/docs/notes.rst","content":"# 2026-05-27\nnotes"}}'
assert_exit_code "Test 15 (.rst exempt)" 0 "$(run_hook "$TEST15_INPUT" | tail -1)"

# Test 16: an Edit that adds a new date next to an existing one still blocks,
# and the message names the new line, not the kept one.
TEST16_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/w/src/legacy.ts","old_string":"// 2026-05-27 old note","new_string":"// 2026-05-27 old note\n// 2026-06-01 new note"}}'
TEST16_ERR="$(echo "$TEST16_INPUT" | bash "$SCRIPT" 2>&1 >/dev/null)"
TEST16_EXIT=$(run_hook "$TEST16_INPUT" | tail -1)
assert_exit_code "Test 16 (Edit adds a second dated comment)" 2 "$TEST16_EXIT"
case "$TEST16_ERR" in
  *"2:// 2026-06-01 new note"*) PASS=$((PASS + 1)) ;;
  *) FAIL=$((FAIL + 1)); FAIL_DETAILS+=("Test 16 message: expected the new line, got: $TEST16_ERR") ;;
esac

# Test 17: a new dated comment in plain source still blocks.
TEST17_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/x.ts","content":"// 2026-05-27 fix\nexport const x = 1;"}}'
assert_exit_code "Test 17 (new dated comment in src/x.ts)" 2 "$(run_hook "$TEST17_INPUT" | tail -1)"

# Test 18: a test-like word in a file name is not a test path.
TEST18_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/latest.ts","content":"// 2026-05-27 fix"}}'
assert_exit_code "Test 18 (src/latest.ts is not a test path)" 2 "$(run_hook "$TEST18_INPUT" | tail -1)"

# Tests 19-21: a date anywhere in a comment line blocks (issue #1972).
TEST19_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/x.ts","content":"  // Last updated 2026-05-27 by the agent\nexport const x = 1;"}}'
assert_exit_code "Test 19 (// Last updated <date>)" 2 "$(run_hook "$TEST19_INPUT" | tail -1)"

TEST20_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/y.ts","content":"  //2026-05-27 quick fix\nexport const y = 1;"}}'
assert_exit_code "Test 20 (//<date> with no blank)" 2 "$(run_hook "$TEST20_INPUT" | tail -1)"

TEST21_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Edit","tool_input":{"file_path":"/w/src/z.ts","old_string":"","new_string":"const z = 1; // As of 2026-05-27 the API returns a list"}}'
assert_exit_code "Test 21 (trailing // As of <date>)" 2 "$(run_hook "$TEST21_INPUT" | tail -1)"

# Tests 22-25: dated URLs, version strings and dates in code stay allowed.
TEST22_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/a.ts","content":"// See https://blog.example.com/2026-05-27/post\nexport const a = 1;"}}'
assert_exit_code "Test 22 (dated URL in a comment)" 0 "$(run_hook "$TEST22_INPUT" | tail -1)"

TEST23_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/b.py","content":"# pinned to release v2026-05-27\nimport os"}}'
assert_exit_code "Test 23 (version string in a comment)" 0 "$(run_hook "$TEST23_INPUT" | tail -1)"

TEST24_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/c.ts","content":"const url = \"https://example.com/api?day=2026-05-27\";"}}'
assert_exit_code "Test 24 (dated URL in code)" 0 "$(run_hook "$TEST24_INPUT" | tail -1)"

TEST25_INPUT='{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"/w/src/d.ts","content":"const area = width * parse(\"2026-05-27\");"}}'
assert_exit_code "Test 25 (multiplication before a date string)" 0 "$(run_hook "$TEST25_INPUT" | tail -1)"

# Test 26: the message names the line of a wider match.
TEST26_ERR="$(echo "$TEST19_INPUT" | bash "$SCRIPT" 2>&1 >/dev/null)"
case "$TEST26_ERR" in
  *"1:  // Last updated 2026-05-27 by the agent"*) PASS=$((PASS + 1)) ;;
  *) FAIL=$((FAIL + 1)); FAIL_DETAILS+=("Test 26 message: expected line 1, got: $TEST26_ERR") ;;
esac

# Report
echo ""
echo "code-no-timestamps.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0

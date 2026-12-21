#!/bin/bash
# Test fixture for checks/comment-proportionality.sh
#
# Tests the hook by piping fixture JSON inputs to it and asserting the
# exit code + stderr shape. Run: `bash comment-proportionality.test.sh`
# (assumes you're in agentbrew/hooks/checks/).
#
# comment-proportionality is a WARN hook (verdict_warn → exit 0); the
# meaningful signal is the "[hook ... WARN]" stderr line. It only fires on
# Write (not Edit), only on files with >= MIN_FILE_LINES (20) nonblank
# lines, and warns when comment lines exceed MAX_COMMENT_RATIO_PCT (50%).

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/comment-proportionality.sh"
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

assert_equals() {
  local label="$1"
  local expected="$2"
  local actual="$3"
  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected '$expected', got '$actual'")
  fi
}

assert_stderr_contains() {
  local label="$1"
  local needle="$2"
  local haystack="$3"
  if grep -q -- "$needle" <<<"$haystack"; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected stderr to contain '$needle'")
  fi
}

assert_stderr_excludes() {
  local label="$1"
  local needle="$2"
  local haystack="$3"
  if grep -q -- "$needle" <<<"$haystack"; then
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected stderr NOT to contain '$needle'")
  else
    PASS=$((PASS + 1))
  fi
}

# Run the hook once per case so the exit code and stderr come from the same
# run. Sets HOOK_RC, HOOK_ERR, and HOOK_REASON (the logged decision reason,
# which names the path the hook took when an assertion fails).
RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cp-test.XXXXXX")"
trap 'rm -rf "$RUN_DIR"' EXIT
run_hook() {
  local log="$RUN_DIR/decisions.jsonl"
  : >"$log"
  HOOK_RC=0
  echo "$1" | HOOK_DECISIONS_LOG="$log" bash "$SCRIPT" >"$RUN_DIR/out" 2>"$RUN_DIR/err" || HOOK_RC=$?
  HOOK_ERR="$(cat "$RUN_DIR/err")"
  HOOK_REASON="$(tail -1 "$log" | sed -n 's/.*"decision":"\([a-z]*\)","reason":"\([^"]*\)".*/\1: \2/p' | cut -c1-80)"
}

# Reusable fixtures.
# Comment-heavy: 14 comment lines + 6 code lines = 20 nonblank, ratio 70% (> 50%, >= 20 lines).
HEAVY='// c1\n// c2\n// c3\n// c4\n// c5\n// c6\n// c7\n// c8\n// c9\n// c10\n// c11\n// c12\n// c13\n// c14\nconst v1 = 1;\nconst v2 = 2;\nconst v3 = 3;\nconst v4 = 4;\nconst v5 = 5;\nconst v6 = 6;'
# Code-heavy: 4 comment lines + 16 code lines = 20 nonblank, ratio 20% (clears size gate, under threshold).
LIGHT='// c1\n// c2\n// c3\n// c4\nconst v1 = 1;\nconst v2 = 2;\nconst v3 = 3;\nconst v4 = 4;\nconst v5 = 5;\nconst v6 = 6;\nconst v7 = 7;\nconst v8 = 8;\nconst v9 = 9;\nconst v10 = 10;\nconst v11 = 11;\nconst v12 = 12;\nconst v13 = 13;\nconst v14 = 14;\nconst v15 = 15;\nconst v16 = 16;'
# Tiny: 5 comment + 2 code = 7 nonblank (< MIN_FILE_LINES), comment-heavy but too small to judge.
TINY='// a\n// b\n// c\n// d\n// e\nconst x = 1;\nconst y = 2;'

# Test 1: code-heavy file, large enough to judge → allow (exit 0, no WARN)
TEST1_INPUT="{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/repo/src/big.ts\",\"content\":\"$LIGHT\"}}"
run_hook "$TEST1_INPUT"
assert_exit_code "Test 1 (code-heavy file under threshold)" 0 "$HOOK_RC"
assert_stderr_excludes "Test 1 stderr (no warning)" "WARN" "$HOOK_ERR"

# Test 2: comment-heavy Write (70% comments) → warn (exit 0 + WARN)
TEST2_INPUT="{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/repo/src/big.ts\",\"content\":\"$HEAVY\"}}"
run_hook "$TEST2_INPUT"
jq -se --arg event PostToolUse -f "${SCRIPT%/*}/../../scripts/assert-warning-context.jq" "$RUN_DIR/out" >/dev/null || exit 1
assert_exit_code "Test 2 (over-commented Write → warn exits 0)" 0 "$HOOK_RC"
assert_stderr_contains "Test 2 stderr (warn path reached; hook logged $HOOK_REASON)" "WARN" "$HOOK_ERR"

# Test 3: Edit tool with comment-heavy new_string → bypass (hook is Write-only)
TEST3_INPUT="{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"/repo/src/big.ts\",\"new_string\":\"$HEAVY\"}}"
run_hook "$TEST3_INPUT"
assert_exit_code "Test 3 (Edit tool is not Write → bypass)" 0 "$HOOK_RC"
assert_stderr_excludes "Test 3 stderr (no warning)" "WARN" "$HOOK_ERR"

# Test 4: comment-heavy but file too small (< 20 nonblank) → bypass
TEST4_INPUT="{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/repo/src/small.ts\",\"content\":\"$TINY\"}}"
run_hook "$TEST4_INPUT"
assert_exit_code "Test 4 (file too small → bypass)" 0 "$HOOK_RC"
assert_stderr_excludes "Test 4 stderr (no warning)" "WARN" "$HOOK_ERR"

# Test 5: comment-heavy but markdown (out of scope) → bypass
TEST5_INPUT="{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/repo/notes.md\",\"content\":\"$HEAVY\"}}"
TEST5_EXIT=$(echo "$TEST5_INPUT" | bash "$SCRIPT" 2>/dev/null; echo $?)
TEST5_EXIT=$(echo "$TEST5_EXIT" | tail -1)
assert_exit_code "Test 5 (markdown out of scope)" 0 "$TEST5_EXIT"

# Test 6: bypass env var honored on violating content → exit 0
TEST6_INPUT="{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/repo/src/big.ts\",\"content\":\"$HEAVY\"}}"
TEST6_EXIT=$(HOOK_BYPASS_COMMENT_PROPORTIONALITY=1 bash -c "echo '$TEST6_INPUT' | bash '$SCRIPT' 2>/dev/null; echo \$?")
TEST6_EXIT=$(echo "$TEST6_EXIT" | tail -1)
assert_exit_code "Test 6 (HOOK_BYPASS env var allows)" 0 "$TEST6_EXIT"

# Test 7: jq killed once under memory pressure (exit 137) must not make
# json_get return empty, or the hook silently bypasses (issue #1790).
# Exit 5 (bad JSON) must not be retried: hooks fail open on bad input.
LIB_DIR="$(dirname "$SCRIPT")/../lib"
JQ_CALLS_FILE="$(mktemp "${TMPDIR:-/tmp}/cp-jq-calls.XXXXXX")"
TEST7_OUT=$(
  # shellcheck source=../lib/stdin-json.sh
  source "$LIB_DIR/stdin-json.sh"
  eval "real_$(declare -f hook_jq)"
  hook_jq() {
    local n
    n=$(($(wc -l <"$JQ_CALLS_FILE") + 1))
    echo call >>"$JQ_CALLS_FILE"
    if [ "$n" -eq 1 ]; then
      printf 'Wr'
      return 137
    fi
    real_hook_jq "$@"
  }
  json_get '{"tool_name":"Write"}' '.tool_name'
)
assert_equals "Test 7 (json_get retries a killed jq)" "Write" "$TEST7_OUT"
: >"$JQ_CALLS_FILE"
TEST7B_OUT=$(
  source "$LIB_DIR/stdin-json.sh"
  hook_jq() { echo call >>"$JQ_CALLS_FILE"; return 5; }
  json_get 'not json' '.tool_name'
)
TEST7B_CALLS=$(wc -l <"$JQ_CALLS_FILE" | tr -d ' ')
assert_equals "Test 7b (bad JSON stays empty)" "" "$TEST7B_OUT"
assert_equals "Test 7b (bad JSON is not retried: jq calls)" 1 "$TEST7B_CALLS"

# Test 7c: jq killed on both attempts must fail loudly, not return a false
# empty value that sends the hook down its bypass path (issue #2095).
: >"$JQ_CALLS_FILE"
TEST7C_ERR="$(mktemp "${TMPDIR:-/tmp}/cp-jq-err.XXXXXX")"
TEST7C_OUT=$(
  source "$LIB_DIR/stdin-json.sh"
  hook_jq() { echo call >>"$JQ_CALLS_FILE"; return 137; }
  json_get '{"tool_name":"Write"}' '.tool_name' 2>"$TEST7C_ERR"
)
TEST7C_EXIT=$?
TEST7C_CALLS=$(wc -l <"$JQ_CALLS_FILE" | tr -d ' ')
assert_equals "Test 7c (killed twice: exit)" 137 "$TEST7C_EXIT"
assert_equals "Test 7c (killed twice: jq calls)" 2 "$TEST7C_CALLS"
assert_equals "Test 7c (killed twice: no output)" "" "$TEST7C_OUT"
if grep -q 'json_get ERROR.*exit 137.*\.tool_name' "$TEST7C_ERR"; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("Test 7c (killed twice: stderr names the failure): got '$(cat "$TEST7C_ERR")'")
fi

# Test 7d: json_get_default and json_has pass the failure on instead of
# turning it into the default or "absent".
TEST7D_OUT=$(
  source "$LIB_DIR/stdin-json.sh"
  hook_jq() { return 137; }
  json_get_default '{}' '.tool_name' fallback 2>/dev/null && echo default-ok
  json_has '{}' '.tool_name' 2>/dev/null || echo "has=$?"
)
assert_equals "Test 7d (helpers pass the failure on)" "has=137" "$TEST7D_OUT"
rm -f "$JQ_CALLS_FILE" "$TEST7C_ERR"

# Test 8: a zero comment count must keep its column in the awk output.
CODE_ONLY=$(printf 'export const v%d = 1;\\n' {1..25})
run_hook "{\"hook_event_name\":\"PostToolUse\",\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"/repo/src/values.ts\",\"content\":\"$CODE_ONLY\"}}"
assert_exit_code "Test 8 (comment-free Write)" 0 "$HOOK_RC"
assert_equals "Test 8 (logged decision)" "allow: comment ratio 0% within threshold" "$HOOK_REASON"
assert_stderr_excludes "Test 8 stderr (no warning)" "WARN" "$HOOK_ERR"

# Report
echo ""
echo "comment-proportionality.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do
    echo "  ✗ $detail"
  done
  exit 1
fi
exit 0

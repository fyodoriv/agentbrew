#!/bin/bash
# Test fixture for checks/context-budget-measure.sh
#
# SessionStart hook: schedules throttled background capture; always allow.
# Run: `bash context-budget-measure.test.sh`

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/context-budget-measure.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0
FAIL_DETAILS=()

assert_exit_code() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit $expected, got $actual")
  fi
}

run_hook() { # $1 = input json
  local input="$1"
  local rc
  rc=$(printf '%s' "$input" | bash "$SCRIPT" >/dev/null 2>&1; echo $?)
  printf '%s' "$rc" | tail -1
}

# Test 1: SessionStart → allow (exit 0) even when agentbrew missing (bypass)
T1=$(run_hook '{"hook_event_name":"SessionStart"}')
assert_exit_code "Test 1 (SessionStart → allow)" 0 "$T1"

# Test 2: non-SessionStart event → bypass (exit 0), logged with its reason
T2=$(HOME="$TMP/t2" HOOK_DECISIONS_LOG="$TMP/t2/.cache/agentbrew/hook-decisions.jsonl" run_hook '{"hook_event_name":"Stop"}')
assert_exit_code "Test 2 (Stop → bypass)" 0 "$T2"
if grep -q '"reason":"event Stop is not SessionStart"' "$TMP/t2/.cache/agentbrew/hook-decisions.jsonl" 2>/dev/null; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("Test 2: expected a bypass for the Stop event")
fi

# Test 3: HOOK_BYPASS → allow
T3=$(HOOK_BYPASS_CONTEXT_BUDGET_MEASURE=1 bash -c "printf '%s' '{\"hook_event_name\":\"SessionStart\"}' | bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1)
assert_exit_code "Test 3 (HOOK_BYPASS → allow)" 0 "$T3"

# Test 4: empty stdin → allow (treat as SessionStart-compatible)
T4=$(run_hook '{}')
assert_exit_code "Test 4 (empty stdin → allow)" 0 "$T4"

# Test 5: low headroom in latest.json → warn (exit 0, stderr message)
METRICS_DIR="$TMP/.config/agentbrew/metrics"
mkdir -p "$METRICS_DIR"
cat > "$METRICS_DIR/latest.json" <<'JSON'
{
  "static": {
    "softTokenHeadroom": 1668,
    "projectedDeployedTokens": 6332,
    "topSections": [{ "heading": "Git and delivery", "tokens": 972 }]
  }
}
JSON
# Version-manager shims (Volta, asdf) find node under $HOME; pin the real binary first.
# Link only node: the real node dir can also hold a global agentbrew, which would
# hide the missing-CLI path this test guards.
NODE_BIN="$(node -p 'process.execPath' 2>/dev/null || true)"
if [ -n "$NODE_BIN" ]; then
  mkdir -p "$TMP/node-bin"
  ln -sf "$NODE_BIN" "$TMP/node-bin/node"
  export PATH="$TMP/node-bin:$PATH"
fi
export HOME="$TMP"
T5_RC=$(printf '%s' '{"hook_event_name":"SessionStart"}' | bash "$SCRIPT" >"$TMP/out" 2>"$TMP/stderr.txt"; echo $?)
jq -se --arg event SessionStart -f "${SCRIPT%/*}/../../scripts/assert-warning-context.jq" "$TMP/out" >/dev/null || exit 1
T5_ERR=$(cat "$TMP/stderr.txt" 2>/dev/null || true)
assert_exit_code "Test 5 (low headroom → warn exit 0)" 0 "$T5_RC"
if grep -q "context headroom low" <<<"$T5_ERR"; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("Test 5: expected headroom warning on stderr")
fi

echo ""
echo "context-budget-measure.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0

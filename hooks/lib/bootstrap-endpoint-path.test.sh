#!/bin/bash
# Sandbox PATH simulation for bootstrap-endpoint-path.sh
# Run: bash hooks/lib/bootstrap-endpoint-path.test.sh

set -uo pipefail

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$LIB_DIR/../.." && pwd)"
PASS=0
FAIL=0
FAIL_DETAILS=()

assert_nonempty() {
  local label="$1" value="$2"
  if [ -n "$value" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected non-empty value")
  fi
}

assert_not_system_jq() {
  local label="$1" jq_path="$2"
  case "$jq_path" in
    /usr/bin/jq)
      FAIL=$((FAIL + 1))
      FAIL_DETAILS+=("$label: resolved to /usr/bin/jq on sandbox PATH")
      ;;
    *)
      PASS=$((PASS + 1))
      ;;
  esac
}

# Test 1: sourcing bootstrap on minimal PATH resolves jq outside /usr/bin when dotfiles exists
DOTFILES_DIR="${DOTFILES_DIR:-$HOME/apps/tooling/dotfiles}"
if [ -d "$DOTFILES_DIR/bin" ]; then
  JQ_RESOLVED="$(
    env -i HOME="$HOME" DOTFILES_DIR="$DOTFILES_DIR" PATH="/usr/bin:/bin" bash -c "
      source '$LIB_DIR/bootstrap-endpoint-path.sh'
      printf '%s' \"\${DOTFILES_JQ:-}\"
    " 2>/dev/null || true
  )"
  if [ -z "$JQ_RESOLVED" ]; then
    JQ_RESOLVED="$(
      env -i HOME="$HOME" DOTFILES_DIR="$DOTFILES_DIR" PATH="/usr/bin:/bin" bash -c "
        source '$LIB_DIR/bootstrap-endpoint-path.sh'
        command -v jq 2>/dev/null || true
      " 2>/dev/null || true
    )"
  fi
  assert_nonempty "Test 1 (sandbox PATH resolves jq)" "$JQ_RESOLVED"
  assert_not_system_jq "Test 1 (jq not /usr/bin)" "$JQ_RESOLVED"
else
  echo "skip: dotfiles bin not present at $DOTFILES_DIR/bin"
fi

# Test 2: verify-before-completion json_get works on sandbox PATH
VERIFY_SCRIPT="$REPO_ROOT/hooks/checks/verify-before-completion.sh"
if [ -x "$VERIFY_SCRIPT" ] || [ -f "$VERIFY_SCRIPT" ]; then
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  # The hook counts an edit only inside a git working tree.
  git init -q "$TMP/repo"
  EDIT_TS='{"message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"'"$TMP"'/repo/src/foo.ts"}}]}}'
  TRANSCRIPT="$TMP/transcript.jsonl"
  printf '%s\n' "$EDIT_TS" > "$TRANSCRIPT"
  # A direct run must not read this machine's report-only week, which turns the
  # block into exit 0, or count the block in the real stop-limit folder.
  RC="$(
    env -i HOME="$HOME" HOOK_DECISIONS_LOG="$TMP/decisions.jsonl" HOOK_REPORT_ONLY_FILE=/dev/null \
      HOOK_STOP_LIMIT_DIR="$TMP/limit" DOTFILES_DIR="$DOTFILES_DIR" PATH="/usr/bin:/bin" bash -c "
      printf '%s' '{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$TRANSCRIPT\"}' | bash '$VERIFY_SCRIPT' >/dev/null 2>&1; echo \$?
    " 2>/dev/null | tail -1
  )"
  if [ "$RC" = "2" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("Test 2 (verify-before-completion blocks on sandbox PATH): expected exit 2, got $RC")
  fi
fi

# Test 3: log-decision writes a line when jq is bootstrapped
LOG_TMP="$(mktemp -d)"
LOG_FILE="$LOG_TMP/hook-decisions.jsonl"
RC_LOG="$(
  env -i HOME="$HOME" HOOK_DECISIONS_LOG="$LOG_FILE" DOTFILES_DIR="$DOTFILES_DIR" PATH="/usr/bin:/bin" bash -c "
    source '$LIB_DIR/log-decision.sh'
    log_decision 'bootstrap-test' 'allow' 'sandbox-path'
    test -s '$LOG_FILE' && echo ok || echo fail
  " 2>/dev/null || echo fail
)"
# The scratch log keeps this run out of the real one, which a write can rotate.
if [ "$RC_LOG" = "ok" ]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("Test 3 (log-decision on sandbox PATH): no log line written")
fi

# One check loads the bootstrap through both stdin-json and verdict.
fixture="$LOG_TMP/endpoint"
mkdir -p "$fixture/bin" "$fixture/lib"
cat > "$fixture/lib/dotfiles-endpoint-paths.sh" <<'SH'
dotfiles_prepend_endpoint_tool_paths() { export PATH="$1:$PATH"; }
dotfiles_resolve_jq() { echo jq >> "$DOTFILES_DIR/lookups"; /usr/bin/which jq; }
dotfiles_resolve_find() { echo find >> "$DOTFILES_DIR/lookups"; /usr/bin/which find; }
dotfiles_resolve_python() { echo "$3" >> "$DOTFILES_DIR/lookups"; /usr/bin/which python3; }
dotfiles_resolve_fnm_node_bin() {
  echo fnm >> "$DOTFILES_DIR/calls"
  /usr/bin/dirname "$(command -v node)"
}
SH
for run in 1 2 3 4 5; do
  : > "$fixture/calls"
  rc=0
  env -i HOME="$LOG_TMP" DOTFILES_DIR="$fixture" PATH="$PATH" \
    AGENTBREW_ENDPOINT_BOOTSTRAPPED=1 DOTFILES_JQ="$fixture/missing" \
    strace -f -qq -e trace=execve -o "$fixture/trace" \
    bash "$REPO_ROOT/hooks/checks/no-git-add-all.sh" \
    <<<'{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git add -A"}}' \
    2>"$fixture/error" || rc=$?
  echo "run=$run starts=$(grep -c '= 0$' "$fixture/trace") rc=$rc bootstrap=$(wc -l < "$fixture/calls")"
  if [ "$rc" = 2 ] && grep -q 'Broad staging' "$fixture/error" && [ "$(cat "$fixture/calls")" = fnm ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("expected one bootstrap and broad staging refusal, got $(wc -l < "$fixture/calls") and exit $rc")
  fi
done

# An inherited marker must still prepare PATH. Valid programs need no lookup.
: > "$fixture/calls"
: > "$fixture/lookups"
if env -i HOME="$LOG_TMP" DOTFILES_DIR="$fixture" PATH="$PATH" \
    AGENTBREW_ENDPOINT_BOOTSTRAPPED=1 DOTFILES_JQ="$(command -v jq)" \
    DOTFILES_FIND="$(command -v find)" DOTFILES_PYTHON3="$(command -v python3)" \
    DOTFILES_PYTHON3_13="$(command -v python3)" bash -c '
      source "$1"
      [[ ":$PATH:" == *":$DOTFILES_DIR/bin:"* ]]
      DOTFILES_JQ=/usr/bin/true
      source "$1"
      [[ "$DOTFILES_JQ" == */jq ]]
    ' bash "$LIB_DIR/bootstrap-endpoint-path.sh" &&
    [ "$(cat "$fixture/calls")" = $'fnm\nfnm' ] && [ "$(cat "$fixture/lookups")" = jq ]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("expected PATH setup and repair of a replaced jq")
fi

echo ""
echo "bootstrap-endpoint-path.test.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0

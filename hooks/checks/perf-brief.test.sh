#!/bin/bash
# Test fixture for checks/perf-brief.sh
#
# SessionStart hook: prints SessionStart additionalContext JSON with the
# project's agent time brief. Without perf rows, installed guards can still
# produce shell guidance.
# Run: `bash perf-brief.test.sh`

set -uo pipefail

HERE="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")"
SCRIPT="$HERE/perf-brief.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
# Version-manager shims (Volta, asdf) find node under $HOME; pin the real binary first.
NODE_BIN="$(node -p 'process.execPath' 2>/dev/null || true)"
if [ -n "$NODE_BIN" ]; then
  mkdir -p "$TMP/node-bin"
  ln -sf "$NODE_BIN" "$TMP/node-bin/node"
  export PATH="$TMP/node-bin:$PATH"
fi
export HOME="$TMP/home" XDG_STATE_HOME="$TMP/state"
export AGENTBREW_PERF_HELPER="$HERE/../../templates/scripts/agent-perf.mjs"
unset HOOK_BYPASS_PERF_BRIEF
mkdir -p "$HOME" "$XDG_STATE_HOME/agentbrew/perf" "$TMP/work/alpha/.git" "$TMP/work/empty/.git"
LOG="$XDG_STATE_HOME/agentbrew/perf/$(date -u +%Y-%m).jsonl"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PASS=0
FAIL=0
FAIL_DETAILS=()

check() { # $1 label, $2 condition result (0 = pass)
  if [ "$2" = "0" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$1")
  fi
}

for ms in 60000 70000 80000; do
  printf '{"project":"alpha","ts":"%s","sid":"s1","tool":"Bash","ms":%s,"ok":true,"key":"npm run verify","agent":null}\n' "$NOW" "$ms" >>"$LOG"
done

# Test 1: a project with rows → SessionStart additionalContext with the brief.
OUT="$(printf '{"hook_event_name":"SessionStart","source":"startup","cwd":"%s"}' "$TMP/work/alpha" | bash "$SCRIPT" 2>/dev/null)"
RC=$?
check "Test 1a (exit 0)" "$([ "$RC" = 0 ] && echo 0 || echo 1)"
check "Test 1b (SessionStart JSON: $OUT)" "$(printf '%s' "$OUT" | jq -e '.hookSpecificOutput.hookEventName=="SessionStart"' >/dev/null && echo 0 || echo 1)"
CONTEXT="$(printf '%s' "$OUT" | jq -r '.hookSpecificOutput.additionalContext // ""')"
check "Test 1c (brief names the project and top step)" "$(case "$CONTEXT" in (*"alpha"*"npm run verify 3m30s"*) echo 0 ;; (*) echo 1 ;; esac)"
check "Test 1d (brief has at most 5 lines)" "$([ "$(printf '%s\n' "$CONTEXT" | wc -l)" -le 5 ] && echo 0 || echo 1)"
check "Test 1e (safe iteration hint)" "$(case "$CONTEXT" in (*"affected checks"*"external state"*"without exposing values"*"unknown inputs"*"required full gate"*) echo 0 ;; (*) echo 1 ;; esac)"

# Count Unicode code points. The optional hint never displaces the brief.
for size in 319 320 321 900; do
  printf 'console.log("測".repeat(%d))\n' "$size" > "$TMP/large.mjs"
  OUT="$(printf '{}' | AGENTBREW_PERF_HELPER="$TMP/large.mjs" bash "$SCRIPT" 2>/dev/null)"
  if printf '%s' "$OUT" | jq -e --argjson size "$size" '
    .hookSpecificOutput.additionalContext == (if $size > 320 then ("測" * 319) + "…" else "測" * $size end)' >/dev/null; then
    check "time report $size" 0
  else
    check "time report $size" 1
  fi
done

# Test 2: no perf rows and no installed guards → silent.
OUT="$(printf '{"hook_event_name":"SessionStart","cwd":"%s"}' "$TMP/work/empty" | bash "$SCRIPT" 2>/dev/null)"
check "Test 2 (no rows → no output)" "$([ -z "$OUT" ] && echo 0 || echo 1)"

# Test 3: bypass and a missing helper → silent.
OUT1="$(printf '{"cwd":"%s"}' "$TMP/work/alpha" | HOOK_BYPASS_PERF_BRIEF=1 bash "$SCRIPT" 2>/dev/null)"
OUT2="$(printf '{"cwd":"%s"}' "$TMP/work/alpha" | AGENTBREW_PERF_HELPER="$TMP/missing.mjs" bash "$SCRIPT" 2>/dev/null)"
check "Test 3 (bypass / missing helper → silent)" "$([ -z "$OUT1$OUT2" ] && echo 0 || echo 1)"

# A busy project cannot push the installed guard forms out of the start message.
watcher=".claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh"
mkdir -p "$HOME/$(dirname "$watcher")" "$TMP/bin" "$TMP/work/alpha/hooks" "$TMP/work/alpha/src/hooks"
touch "$HOME/$watcher" "$TMP/bin/heavy-run" "$TMP/work/alpha/hooks/manifest.yaml" "$TMP/work/alpha/src/hooks/manifest.ts"
export PATH="$TMP/bin:$PATH"
printf '%s\n' '{"hooks":{"PreToolUse":[{"hooks":[{"command":"require-heavy-run block-local-tests detached-start-needs-watch poll-loop-hint no-git-add-all background-suite-fail-fast no-destructive-commands"}]}]}}' > "$HOME/.claude/settings.json"
jq -nc --arg ts "$NOW" 'range(100) | {project:"alpha",ts:$ts,sid:"s1",tool:"Bash",ms:80000,ok:true,key:("測"*70 + tostring),agent:null}' >> "$LOG"
jq -nc --arg ts "$NOW" '{project:"alpha",ts:$ts,sid:"s1",tool:"Bash",ev:"attempt",id:"blocked",key:"step",agent:null}' >> "$LOG"
OUT="$(printf '{"cwd":"%s"}' "$TMP/work/alpha" | bash "$SCRIPT" 2>/dev/null)"
if printf '%s' "$OUT" | jq -e --arg watcher "$watcher" '
  .hookSpecificOutput.additionalContext |
  length <= 320 and startswith("Use: heavy-run") and
  test("hosted tests.*run_in_background: true.*git add <files>.*ci-watch-fail-fast") and
  contains($watcher) and contains("Blocked: 1") and
  contains("waits >60s") and contains("no &") and contains("fd") and contains("git ls-tree") and
  (contains("Iteration:") or contains("Top steps:") | not)' >/dev/null; then
  check "busy project keeps all guard forms before statistics" 0
else
  check "busy project keeps all guard forms before statistics" 1
fi
FULL="$(node "$AGENTBREW_PERF_HELPER" brief --cwd "$TMP/work/alpha")"
check "on demand keeps details" "$(case "$FULL" in (*"Top steps:"*"Slowest single step:"*"Blocked calls: 1"*"Shell preflight:"*) echo 0 ;; (*) echo 1 ;; esac)"

echo ""
echo "perf-brief.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0

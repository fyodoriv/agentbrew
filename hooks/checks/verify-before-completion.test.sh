#!/bin/bash
# Test fixture for checks/verify-before-completion.sh
#
# Stop-event hook: blocks when the turn edited code files but ran no verify
# command. Reads the transcript JSONL at .transcript_path, so each test
# builds a temp transcript and points the input at it.
# Run: `bash verify-before-completion.test.sh`

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/verify-before-completion.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/vbc.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0
FAIL_DETAILS=()
# Most cases repeat one open point on purpose. No writable state folder means
# no block limit for them; the limit cases below set a real folder.
export HOOK_STOP_LIMIT_DIR=/dev/null/no-limit
# A report-only week for the hook would turn each expected block into exit 0.
export HOOK_REPORT_ONLY_FILE=/dev/null

assert_exit_code() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" = "$expected" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit $expected, got $actual")
  fi
}

run_hook() { # $1 = input json, rest = env assignments via caller
  local input="$1"
  local rc
  rc=$(printf '%s' "$input" | bash "$SCRIPT" >/dev/null 2>&1; echo $?)
  printf '%s' "$rc" | tail -1
}

# Only edits inside a git working tree count, so the code edit lives in a
# scratch repo. src/ does not exist yet: its nearest folder decides.
REPO="$TMP/repo"
git init -q "$REPO"
SCRATCH="$TMP/scratchpad"
mkdir -p "$SCRATCH"

# Build transcript fixtures (JSONL — one tool_use event per line)
EDIT_TS="$(jq -cn --arg path "$REPO/src/foo.ts" '{message:{content:[{type:"tool_use",name:"Edit",input:{file_path:$path,old_string:"a",new_string:"b"}}]}}')"
EDIT_SCRATCH="$(jq -cn --arg path "$SCRATCH/lv.py" '{message:{content:[{type:"tool_use",name:"Write",input:{file_path:$path,content:"x"}}]}}')"
EDIT_SCRATCH_NEW="$(jq -cn --arg path "$SCRATCH/new/dir/probe.sh" '{message:{content:[{type:"tool_use",name:"Write",input:{file_path:$path,content:"x"}}]}}')"
BASH_TEST='{"message":{"content":[{"type":"tool_use","name":"Bash","id":"test","input":{"command":"npm test"}}]}}'
BASH_OK='{"message":{"content":[{"type":"tool_result","tool_use_id":"test","is_error":false,"content":"All checks passed"}]}}'
BASH_ECHO='{"message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"echo hello"}}]}}'

CODE_NO_VERIFY="$TMP/code-no-verify.jsonl"; printf '%s\n' "$EDIT_TS" "$BASH_ECHO" > "$CODE_NO_VERIFY"
CODE_WITH_VERIFY="$TMP/code-with-verify.jsonl"; printf '%s\n' "$EDIT_TS" "$BASH_TEST" "$BASH_OK" > "$CODE_WITH_VERIFY"
NO_CODE="$TMP/no-code.jsonl"; printf '%s\n' "$BASH_ECHO" > "$NO_CODE"

# Test 1: code edits + NO verify command → block (exit 2)
T1=$(run_hook "{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$CODE_NO_VERIFY\"}")
assert_exit_code "Test 1 (code edit, no verify → block)" 2 "$T1"

# Test 2: code edits + a verify command (npm test) → allow (exit 0)
T2=$(run_hook "{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$CODE_WITH_VERIFY\"}")
assert_exit_code "Test 2 (code edit + npm test → allow)" 0 "$T2"

# Test 3: no code edits this turn → bypass (exit 0)
T3=$(run_hook "{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$NO_CODE\"}")
assert_exit_code "Test 3 (no code edits → bypass)" 0 "$T3"

# Test 4: not a Stop event → bypass (exit 0)
T4=$(run_hook "{\"hook_event_name\":\"PreToolUse\",\"transcript_path\":\"$CODE_NO_VERIFY\"}")
assert_exit_code "Test 4 (non-Stop event → bypass)" 0 "$T4"

# Test 5: no transcript path → bypass (exit 0)
T5=$(run_hook '{"hook_event_name":"Stop"}')
assert_exit_code "Test 5 (no transcript → bypass)" 0 "$T5"

# Test 6: transcript path that does not exist → bypass (exit 0)
T6=$(run_hook "{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$TMP/does-not-exist.jsonl\"}")
assert_exit_code "Test 6 (missing transcript file → bypass)" 0 "$T6"

# Test 7: HOOK_BYPASS env var set with a would-block transcript → allow
T7=$(HOOK_BYPASS_VERIFY_BEFORE_COMPLETION=1 bash -c "printf '%s' '{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$CODE_NO_VERIFY\"}' | bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1)
assert_exit_code "Test 7 (HOOK_BYPASS env → allow)" 0 "$T7"

# Test 8: MINSKY_PIPELINE set with a would-block transcript → bypass (allow)
T8=$(MINSKY_PIPELINE=1 bash -c "printf '%s' '{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$CODE_NO_VERIFY\"}' | bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1)
assert_exit_code "Test 8 (MINSKY_PIPELINE → bypass)" 0 "$T8"

check_result() {
  local label="$1" expected="$2" command="$3" result_id="${4:-}" error="${5:-false}" output="${6:-All checks passed}"
  local transcript="$TMP/result.jsonl" call input
  call="$(jq -cn --arg cmd "$command" '{message:{content:[{type:"tool_use",name:"Bash",id:"test",input:{command:$cmd}}]}}')"
  printf '%s\n' "$EDIT_TS" "$call" > "$transcript"
  if [ -n "$result_id" ]; then
    jq -cn --arg id "$result_id" --argjson error "$error" --arg output "$output" \
      '{message:{content:[{type:"tool_result",tool_use_id:$id,is_error:$error,content:$output}]}}' >> "$transcript"
  fi
  input="$(jq -cn --arg transcript "$transcript" '{hook_event_name:"Stop",transcript_path:$transcript}')"
  assert_exit_code "$label" "$expected" "$(run_hook "$input")"
}

check_result "a refused test gives no verification" 2 "npx vitest run" test true "PreToolUse hook refused the command"
check_result "a test with no result gives no verification" 2 "npx vitest run"
check_result "a result for another call gives no verification" 2 "npx vitest run" other
check_result "a printed command gives no verification" 2 "echo 'npm test'" test
check_result "a command that suppresses its exit status gives no verification" 2 "npm test || true" test
check_result "printing gate help gives no verification" 2 "npm test --help" test
check_result "a dry run gives no verification" 2 "make check --dry-run" test
check_result "a completed queued make check gives verification" 0 "heavy-run make check" test
check_result "a completed queued yarn test gives verification" 0 "heavy-run yarn test" test
check_result "a timeout inside the queue still gives verification" 0 "heavy-run timeout 180 npm test" test
check_result "a no-pause queued gate gives verification" 0 "heavy-run --no-pause npm run verify" test
check_result "a completed repository check script gives verification" 0 "scripts/check.sh" test
check_result "foreground clippy gives verification" 0 "cargo clippy --workspace --all-targets -- -D warnings" test
check_result "queued clippy gives verification" 0 "heavy-run cargo clippy" test
check_result "clippy fix does not verify" 2 "cargo clippy --workspace --fix" test
check_result "queued clippy fix does not verify" 2 "heavy-run cargo clippy --fix" test
check_result "quoted clippy fix does not verify" 2 'cargo clippy "--fix"' test
check_result "piped clippy does not verify" 2 "cargo clippy | tail -4" test
check_result "failed clippy does not verify" 2 "cargo clippy" test false "Exit code 1"
for command in "bash scripts/run-hook-fixtures.sh" "bash hooks/checks/foo.test.sh" \
  "make test" "python -m pytest" "node --test" "python -m unittest discover" \
  "python3 -m pytest -q" "bash ./scripts/run-hook-fixtures.sh" "node --test foo.js"; do
  check_result "$command passed" 0 "$command" test false "42 passed, 0 failed"
  check_result "$command failed" 2 "$command" test true "Exit code 1"
done
for command in "bash hooks/checks/foo.sh" "bash foo.test.sh.bak" "make test-data" \
  "python -m unittest.mock" "node --test-reporter=spec" "make test --dry-run"; do
  check_result "$command does not run a gate" 2 "$command" test
done
# Issue 1392: a repo's declared gate counts when it has a passing result.
# The dotfiles gate is `make lint`; agentbrew declares scripts and npm names.
for command in "heavy-run make lint" "make lint" "heavy-run make lint-full" "make verify" \
  "make test-all" "heavy-run --no-pause make ci" "bash scripts/verify.sh" \
  "bash scripts/verify-changed.sh" "bash scripts/local-gate.sh 2403" \
  "npm run checkup" "heavy-run bash scripts/checkup.sh"; do
  check_result "declared gate $command passed" 0 "$command" test false "ok"
  check_result "declared gate $command failed" 2 "$command" test true "Exit code 2"
  check_result "declared gate $command refused" 2 "$command" test true "PreToolUse hook refused the command"
  check_result "declared gate $command has no result" 2 "$command"
done
for command in "make lint-tasks-freshness" "make linting" "make lint --dry-run" "make cicd" \
  "bash scripts/verify-competition-claims.ts" "bash scripts/verify.sh.bak" "npm run checkup:report"; do
  check_result "$command does not run a declared gate" 2 "$command" test
done
check_result "the existing changed gate still counts" 0 "npm run verify:changed" test
check_result "a blocking hosted check gives verification" 0 "gh run watch 123 --exit-status" test false "Run CI (123) has already completed with 'success'"
check_result "a hosted check must propagate failure" 2 "gh run watch 123" test false "Run CI (123) completed with 'success'"
check_result "the fail-fast watcher gives hosted verification" 0 "bash ~/.claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh --repo o/r 46110246456" test false "Run CI (46110246456) completed with 'success'"
check_result "a failed fail-fast watch gives no verification" 2 "bash hooks/lib/ci-watch-fail-fast.sh 46110246456" test true "FAILED: verify (ubuntu-latest)"
check_result "a fail-fast watch of another run gives no verification" 2 "bash hooks/lib/ci-watch-fail-fast.sh 46110246456" test false "Run CI (46110246457) completed with 'success'"
check_result "a PR fail-fast watch is not a run proof" 2 "bash hooks/lib/ci-watch-fail-fast.sh 1373" test false "All 2 checks on PR 1373 passed."
check_result "a hosted error gives no verification" 2 "gh run watch 123 --exit-status" test false "error connecting to github.com"
check_result "a hosted result must match the explicit run ID" 2 "gh run watch 123 --exit-status" test false "Run CI (321) completed with 'success'"
check_result "a hosted check needs a run ID" 2 "gh run watch --repo example/repo --exit-status" test false "Run CI (123) completed with 'success'"
check_result "a hosted check rejects disabled exit status" 2 "gh run watch 123 --exit-status --exit-status=false" test false "Run CI (123) completed with 'success'"

# (b) one leading `cd <path> &&` before a gate.
check_result "a gate after one leading cd gives verification" 0 "cd $REPO && npm test" test
check_result "a cd before a failing command gives no verification" 2 "cd $REPO && false" test
check_result "a cd joined with a semicolon gives no verification" 2 "cd $REPO; npm test" test
check_result "two cd prefixes give no verification" 2 "cd $REPO && cd src && npm test" test
check_result "a cd gate that suppresses failure gives no verification" 2 "cd $REPO && npm test || true" test
check_result "a failing gate after cd gives no verification" 2 "cd $REPO && npm test" test true "Exit code 1"
check_result "gate help after cd gives no verification" 2 "cd $REPO && npm test --help" test

# (c) Python checks run through uv.
check_result "uv run pytest gives verification" 0 "uv run pytest -q" test
check_result "uv run ruff check gives verification" 0 "uv run ruff check ." test
check_result "uv run pyright gives verification" 0 "uv run pyright" test
check_result "uv run pytest after cd gives verification" 0 "cd $REPO && uv run pytest" test
check_result "a failing uv run pytest gives no verification" 2 "uv run pytest" test true "Exit code 1"
check_result "uv run pytest help gives no verification" 2 "uv run pytest --help" test
check_result "uv run ruff format is not a check" 2 "uv run ruff format ." test

# A hosted run watch cut by one trailing tail/head still proves the run
# when the visible output keeps the success line.
WATCH="timeout 590 bash ~/.claude/codeassist/hooks-scripts/lib/ci-watch-fail-fast.sh 46110246456 --repo o/r"
check_result "a watch piped to tail with the success line gives verification" 0 "$WATCH 2>&1 | tail -4" test false "Run CI (46110246456) completed with 'success'"
check_result "a watch piped to head with the success line gives verification" 0 "$WATCH | head -n 20" test false "Run CI (46110246456) completed with 'success'"
check_result "a watch cut before its success line gives no verification" 2 "$WATCH 2>&1 | tail -4" test false "FAILED: verify (ubuntu-latest)"
check_result "a local gate piped to tail gives no verification" 2 "npm test 2>&1 | tail -4" test
check_result "a watch piped to grep gives no verification" 2 "$WATCH | grep success" test false "Run CI (46110246456) completed with 'success'"
check_result "two trailing cuts give no verification" 2 "$WATCH | tail -9 | head -4" test false "Run CI (46110246456) completed with 'success'"

run_transcript() { # $1 label, $2 expected exit, rest = JSONL rows
  local label="$1" expected="$2" transcript="$TMP/rows.jsonl"
  shift 2
  printf '%s\n' "$@" > "$transcript"
  assert_exit_code "$label" "$expected" \
    "$(run_hook "$(jq -cn --arg t "$transcript" '{hook_event_name:"Stop",transcript_path:$t}')")"
}

# Each suffix must trigger verification on its own.
for ext in mjs cjs mts cts swift kt kts scala php cs m mm; do
  run_transcript "Edit .$ext needs a check" 2 "${EDIT_TS/foo.ts/foo.$ext}"
done
MULTI="$(jq -cn --arg path "$REPO/src/foo.ts" '{message:{content:[{type:"tool_use",name:"MultiEdit",input:{file_path:$path,edits:[{old_string:"a",new_string:"b"}]}}]}}')"
NOTEBOOK="$(jq -cn --arg path "$REPO/demo.ipynb" '{message:{content:[{type:"tool_use",name:"NotebookEdit",input:{notebook_path:$path,new_source:"print(1)"}}]}}')"
run_transcript "MultiEdit needs a check" 2 "$MULTI"
run_transcript "MultiEdit on docs needs no check" 0 "${MULTI/foo.ts/foo.md}"
run_transcript "NotebookEdit needs a check" 2 "$NOTEBOOK"
run_transcript "a scratch notebook needs no check" 0 "${NOTEBOOK/$REPO/$SCRATCH}"
run_transcript "a check after notebook and module edits verifies both" 0 "$NOTEBOOK" "${EDIT_TS/foo.ts/foo.mjs}" "$BASH_TEST" "$BASH_OK"

BG_PYTEST='{"message":{"content":[{"type":"tool_use","name":"Bash","id":"test","input":{"command":"uv run pytest","run_in_background":true}}]}}'
run_transcript "a scratch script edit needs no check" 0 "$EDIT_SCRATCH" "$BASH_ECHO"
run_transcript "a new scratch folder edit needs no check" 0 "$EDIT_SCRATCH_NEW"
run_transcript "a scratch edit beside a repo edit still needs a check" 2 "$EDIT_SCRATCH" "$EDIT_TS" "$BASH_ECHO"
run_transcript "a repo edit after a scratch edit is verified by a check" 0 "$EDIT_SCRATCH" "$EDIT_TS" "$BASH_TEST" "$BASH_OK"
run_transcript "a background uv run pytest gives no verification" 2 "$EDIT_TS" "$BG_PYTEST" "$BASH_OK"

BG_START='{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"test","content":"Command running in background with ID: job1."}]}}'
BG_DONE='{"type":"user","origin":{"kind":"task-notification"},"message":{"content":"<task-notification><task-id>job1</task-id><tool-use-id>test</tool-use-id><status>completed</status><summary>Background command completed (exit code 0)</summary></task-notification>"}}'
run_transcript "launch alone is pending" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START"
run_transcript "completed background check verifies" 0 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "$BG_DONE"
BG_ATTACHMENT="$(jq -c '{type:"attachment",attachment:{type:"queued_command",commandMode:"task-notification",prompt:.message.content}}' <<<"$BG_DONE")"
run_transcript "queued completion verifies" 0 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "$BG_ATTACHMENT"
BG_CHAT="$(jq -c '.attachment.commandMode = "prompt"' <<<"$BG_ATTACHMENT")"
BG_QUEUE="$(jq -c '{type:"queue-operation",operation:"enqueue",content:.message.content}' <<<"$BG_DONE")"
run_transcript "queued chat attachment gives no proof" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "$BG_CHAT"
run_transcript "bare queue row gives no proof" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "$BG_QUEUE"
run_transcript "pasted notice gives no proof" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "$(jq -c 'del(.origin)' <<<"$BG_DONE")"
run_transcript "notice without launch" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_DONE"
run_transcript "edit while queued" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "$EDIT_TS" "$BG_DONE"
run_transcript "wrong task" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "${BG_DONE/job1/job2}"
run_transcript "wrong call" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "${BG_DONE/test/other}"
run_transcript "nonzero exit" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "${BG_DONE/code 0/code 1}"
run_transcript "failed status" 2 "$EDIT_TS" "$BG_PYTEST" "$BG_START" "${BG_DONE/completed/failed}"
run_transcript "piped check" 2 "$EDIT_TS" "${BG_PYTEST/pytest/pytest | tail}" "$BG_START" "$BG_DONE"
run_transcript "compound check" 2 "$EDIT_TS" "${BG_PYTEST/pytest/pytest; true}" "$BG_START" "$BG_DONE"
check_result "stderr redirect preserves status" 0 "npm test 2>&1" test

# A host can still be writing the last row when Stop reads the file.
TORN='{"message":'
run_transcript "a torn last row keeps an unverified edit" 2 "$EDIT_TS" "$TORN"
run_transcript "an edit after a broken row still needs a check" 2 "$TORN" "$EDIT_TS"
run_transcript "a check after a broken row still verifies" 0 "$EDIT_TS" "$TORN" "$BASH_TEST" "$BASH_OK"
run_transcript "a torn last row keeps a scratch edit exempt" 0 "$EDIT_SCRATCH" "$TORN"

# Any git error other than "not a git repository" keeps the edit counted.
# A folder git cannot enter gives "Permission denied" (root can enter it).
if [ "$(id -u)" != "0" ]; then
  LOCKED="$TMP/locked"
  mkdir -p "$LOCKED"
  chmod 000 "$LOCKED"
  EDIT_LOCKED="$(jq -cn --arg path "$LOCKED/x.py" '{message:{content:[{type:"tool_use",name:"Write",input:{file_path:$path,content:"x"}}]}}')"
  run_transcript "a git error keeps an edit counted" 2 "$EDIT_LOCKED"
  chmod 700 "$LOCKED"
fi

CHECK_TRANSCRIPT="$TMP/check-sequence.jsonl"
CHECK_INPUT="{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$CHECK_TRANSCRIPT\"}"
USER_TEXT='{"type":"user","message":{"content":"Make another change."}}'
BASH_FAILED="${BASH_OK/false/true}"

QUEUED_CHECK='{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"content":[{"type":"tool_use","name":"Bash","id":"test","input":{"command":"heavy-run cargo check --workspace"}}]}}'
ORIGINAL_CHECK="$(jq -c --arg prefix "cd $REPO && " 'del(.timestamp) | .message.content[0].input.command |= ($prefix + .)' <<<"$QUEUED_CHECK")"
DIFFERENT_CHECK="$(jq -c '.message.content[0].input.command += " --all-targets"' <<<"$ORIGINAL_CHECK")"
BACKGROUND_CHECK="$(jq -c '.message.content[0].input.run_in_background = true' <<<"$ORIGINAL_CHECK")"
run_transcript "a shortened and original queued check with the same id verify once" 0 \
  "$EDIT_TS" "$QUEUED_CHECK" "$ORIGINAL_CHECK" "$BASH_OK"
run_transcript "the original queued check can follow its result" 0 \
  "$EDIT_TS" "$QUEUED_CHECK" "$BASH_OK" "$ORIGINAL_CHECK"
run_transcript "different gates with the same id do not verify" 2 \
  "$EDIT_TS" "$QUEUED_CHECK" "$DIFFERENT_CHECK" "$BASH_OK"
run_transcript "a background copy with the same id does not verify" 2 \
  "$EDIT_TS" "$QUEUED_CHECK" "$BACKGROUND_CHECK" "$BASH_OK"
run_transcript "a later copy cannot verify an edit after the original check started" 2 \
  "$EDIT_TS" "$QUEUED_CHECK" "$EDIT_TS" "$ORIGINAL_CHECK" "$BASH_OK"
BG_CLIPPY='{"message":{"content":[{"type":"tool_use","name":"Bash","id":"test","input":{"command":"cargo clippy","run_in_background":true}}]}}'
run_transcript "background clippy does not verify" 2 "$EDIT_TS" "$BG_CLIPPY" "$BASH_OK"

printf '%s\n' "$BASH_TEST" "$BASH_OK" "$USER_TEXT" "$EDIT_TS" > "$CHECK_TRANSCRIPT"
assert_exit_code "an earlier turn gives no verification" 2 "$(run_hook "$CHECK_INPUT")"
printf '%s\n' "$EDIT_TS" "$BASH_TEST" "$BASH_OK" "$EDIT_TS" > "$CHECK_TRANSCRIPT"
assert_exit_code "a result before the last edit gives no verification" 2 "$(run_hook "$CHECK_INPUT")"
printf '%s\n' "$EDIT_TS" "$BASH_TEST" "$BASH_FAILED" "$BASH_TEST" "$BASH_OK" > "$CHECK_TRANSCRIPT"
assert_exit_code "a replay cannot replace a refusal" 2 "$(run_hook "$CHECK_INPUT")"
printf '%s\n' "$EDIT_TS" "$BASH_TEST" "$BASH_OK" "$BASH_FAILED" > "$CHECK_TRANSCRIPT"
assert_exit_code "conflicting results give no verification" 2 "$(run_hook "$CHECK_INPUT")"

# Issue 1564: a running background CI watch allows without verifying.
WATCH_USE='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_watch","name":"Bash","input":{"command":"bash ~/.config/agentbrew/hooks/lib/ci-watch-fail-fast.sh 47118695931","run_in_background":true}}]}}'
WATCH_RES='{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_watch","content":"Command running in background with ID: bwatch1. Output is being written to: /x"}]}}'
WATCH_DONE='{"type":"attachment","attachment":{"type":"queued_command","prompt":"<task-notification>\n<task-id>bwatch1</task-id>\n<tool-use-id>tu_watch</tool-use-id>\n<status>completed</status>\n</task-notification>"}}'
SLEEP_USE='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_sleep","name":"Bash","input":{"command":"sleep 1200","run_in_background":true}}]}}'
SLEEP_RES='{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_sleep","content":"Command running in background with ID: bsleep. Output is being written to: /x"}]}}'
printf '%s\n' "$EDIT_TS" "$WATCH_USE" "$WATCH_RES" "$WATCH_DONE" > "$CHECK_TRANSCRIPT"
assert_exit_code "a finished watch with no success line blocks again" 2 "$(run_hook "$CHECK_INPUT")"
printf '%s\n' "$EDIT_TS" "$SLEEP_USE" "$SLEEP_RES" > "$CHECK_TRANSCRIPT"
assert_exit_code "a running background sleep (no CI watch) still blocks" 2 "$(run_hook "$CHECK_INPUT")"
CAT_USE='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_cat","name":"Bash","input":{"command":"cat hooks/lib/ci-watch-fail-fast.sh; sleep 999","run_in_background":true}}]}}'
CAT_RES='{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_cat","content":"Command running in background with ID: bcat. Output is being written to: /x"}]}}'
printf '%s\n' "$EDIT_TS" "$CAT_USE" "$CAT_RES" > "$CHECK_TRANSCRIPT"
assert_exit_code "a command that only names the watcher still blocks" 2 "$(run_hook "$CHECK_INPUT")"
CD_USE='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_cd","name":"Bash","input":{"command":"cd /x && timeout 2700 bash lib/ci-watch-fail-fast.sh 47118695931","run_in_background":true}}]}}'
CD_RES='{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_cd","content":"Command running in background with ID: bcd. Output is being written to: /x"}]}}'
# Issue 2077: exercise the actual watcher against a queued run with no jobs.
# Hold it between snapshots until the fixture lets the run finish.
mkdir -p "$TMP/bin" "$REPO/src"
git -C "$REPO" remote add origin https://github.com/o/r.git
echo edit > "$REPO/src/foo.ts"
git -C "$REPO" add src/foo.ts
fixture_commit() {
  GIT_CONFIG_GLOBAL=/dev/null git -C "$REPO" -c user.name=Fixture -c user.email=test@example.com commit -qm edit
}
fixture_commit || exit 1
cat > "$TMP/bin/gh" <<'FAKE'
#!/bin/bash
case "$*" in
  "run view"*"--json jobs"*)
    if [ -f "$FIX/finish" ]; then
      printf 'run\tstatus\tcompleted\nverify\tpass\t1\turl\n'
    else
      printf '{"status":"queued","headSha":"%s","jobs":[]}\n' "$HEAD_SHA" | jq -r "${!#}"
    fi ;;
  "run view"*"--json workflowName,headSha,attempt"*) echo "workflow=CI head=$HEAD_SHA attempt=1" ;;
  "run view"*) echo CI ;;
  *) exit 1 ;;
esac
FAKE
cat > "$TMP/bin/sleep" <<'FAKE'
#!/bin/bash
touch "$FIX/ready"
for ((i=0; i<200; i++)); do
  [ ! -f "$FIX/finish" ] || exit 0
  /bin/sleep 0.1
done
FAKE
chmod +x "$TMP/bin/"*
(
  cd "$REPO" || exit 1
  exec env -u BASH_ENV -u ENV FIX="$TMP" HEAD_SHA="$(git rev-parse HEAD)" PATH="$TMP/bin:$PATH" \
    bash "$(dirname "$SCRIPT")/../lib/ci-watch-fail-fast.sh" 47118695931 --repo o/r --timeout 20
) > "$TMP/watch.log" 2>&1 &
watch_pid=$!
for ((i=0; i<100; i++)); do
  [ ! -f "$TMP/ready" ] || break
  sleep 0.1
done
[ -f "$TMP/ready" ] || { cat "$TMP/watch.log"; exit 1; }
CHECK_INPUT="$(jq -c --arg cwd "$REPO" '.cwd=$cwd' <<<"$CHECK_INPUT")"
printf '%s\n' "$EDIT_TS" > "$CHECK_TRANSCRIPT"
for i in 1 2 3; do
  assert_exit_code "queued head, Stop $i without launch text" 0 "$(run_hook "$CHECK_INPUT")"
done
printf '%s\n' "$EDIT_TS" "$WATCH_USE" "$WATCH_RES" > "$CHECK_TRANSCRIPT"
assert_exit_code "a running background CI watch allows" 0 "$(run_hook "$CHECK_INPUT")"
printf '%s\n' "$EDIT_TS" "$CD_USE" "$CD_RES" > "$CHECK_TRANSCRIPT"
assert_exit_code "a watch after cd and timeout allows" 0 "$(run_hook "$CHECK_INPUT")"
printf '%s\n' "${EDIT_TS/foo.ts/new.ts}" > "$CHECK_TRANSCRIPT"
assert_exit_code "a watch cannot cover an untracked edit" 2 "$(run_hook "$CHECK_INPUT")"
printf '%s\n' "$EDIT_TS" "$WATCH_USE" "$WATCH_RES" > "$CHECK_TRANSCRIPT"
git -C "$REPO" switch -qc next
echo changed >> "$REPO/src/foo.ts"
assert_exit_code "new changes after push block" 2 "$(run_hook "$CHECK_INPUT")"
git -C "$REPO" add src/foo.ts
fixture_commit || exit 1
assert_exit_code "a watch on the previous head blocks" 2 "$(run_hook "$CHECK_INPUT")"
git -C "$REPO" switch -q -
touch "$TMP/finish"
wait "$watch_pid" || { cat "$TMP/watch.log"; exit 1; }
assert_exit_code "a finished watch blocks even with a lost notice" 2 "$(run_hook "$CHECK_INPUT")"

# Even a leftover marker cannot stand in for a live process.
touch "$REPO/.git/agentbrew-ci-$(git -C "$REPO" rev-parse HEAD)-$watch_pid.stale"
assert_exit_code "a dead watcher still blocks" 2 "$(run_hook "$CHECK_INPUT")"

# Issue 1984: a task notice or a compaction summary is a user row with string
# content, but it does not start a new turn. Edits before it still need a check.
USER_PROMPT='{"type":"user","message":{"role":"user","content":"Fix foo.ts"}}'
EDIT_RES='{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_edit","content":"The file was updated."}]}}'
DONE='{"type":"assistant","message":{"content":[{"type":"text","text":"Done."}]}}'
NOTICE_ORIGIN='{"type":"user","origin":{"kind":"task-notification"},"message":{"role":"user","content":"<task-notification>\n<task-id>bwatch1</task-id>\n<tool-use-id>tu_watch</tool-use-id>\n<status>failed</status>\n</task-notification>"}}'
NOTICE_PLAIN='{"type":"user","message":{"role":"user","content":"\n<task-notification>\n<task-id>bwatch1</task-id>\n<tool-use-id>tu_watch</tool-use-id>\n<status>failed</status>\n</task-notification>"}}'
NOTICE_KIND_ONLY='{"type":"user","origin":{"kind":"task-notification"},"message":{"role":"user","content":[{"type":"text","text":"Background task bwatch1 failed."}]}}'
COMPACT='{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"This session is being continued from a previous conversation that ran out of context."}}'
run_transcript "a user-row task notice keeps earlier edits" 2 "$USER_PROMPT" "$EDIT_TS" "$EDIT_RES" "$NOTICE_ORIGIN" "$DONE"
run_transcript "a notice with no origin keeps earlier edits" 2 "$USER_PROMPT" "$EDIT_TS" "$EDIT_RES" "$NOTICE_PLAIN" "$DONE"
run_transcript "a notice marked only by origin keeps earlier edits" 2 "$USER_PROMPT" "$EDIT_TS" "$EDIT_RES" "$NOTICE_KIND_ONLY" "$DONE"
run_transcript "a compaction summary keeps earlier edits" 2 "$USER_PROMPT" "$EDIT_TS" "$EDIT_RES" "$COMPACT" "$DONE"
run_transcript "a check before a notice still verifies" 0 "$USER_PROMPT" "$EDIT_TS" "$BASH_TEST" "$BASH_OK" "$NOTICE_ORIGIN" "$DONE"
run_transcript "a real prompt after a notice starts a new turn" 0 "$EDIT_TS" "$NOTICE_ORIGIN" "$USER_PROMPT" "$DONE"
run_transcript "a finished watch with a user-row notice blocks again" 2 "$USER_PROMPT" "$EDIT_TS" "$WATCH_USE" "$WATCH_RES" "$NOTICE_ORIGIN" "$DONE"

# Claude Code also writes copies of messages as api-request-blob rows (#2524).
blob() { jq -c '{type:"api-request-blob",hash:"h",sessionId:"s",message:.message}' <<<"$1"; }
run_transcript "a copied tool call keeps a passed check" 0 "$USER_PROMPT" "$EDIT_TS" "$BASH_TEST" "$BASH_OK" "$(blob "$BASH_TEST")" "$DONE"
run_transcript "a copied tool result keeps a passed check" 0 "$USER_PROMPT" "$EDIT_TS" "$BASH_TEST" "$BASH_OK" "$(blob "$BASH_OK")" "$DONE"
BASH_FAIL="$(jq -c '.message.content[0] |= (.is_error = true | .content = "Exit code 1")' <<<"$BASH_OK")"
run_transcript "copied rows keep the block for a failed check" 2 "$USER_PROMPT" "$EDIT_TS" "$BASH_TEST" "$BASH_FAIL" "$(blob "$BASH_TEST")" "$(blob "$BASH_OK")" "$DONE"
run_transcript "a copied edit does not count as a new edit" 0 "$USER_PROMPT" "$EDIT_TS" "$BASH_TEST" "$BASH_OK" "$(blob "$EDIT_TS")" "$DONE"

# Issue 2695: the fourth Stop for the same open point ends with a warning.
limit_stop() { # $1 = transcript; prints the exit code, keeps stdout
  jq -cn --arg p "$1" '{hook_event_name:"Stop",session_id:"limit",transcript_path:$p,stop_hook_active:true}' |
    HOOK_STOP_LIMIT_DIR="$TMP/limit" bash "$SCRIPT" >"$TMP/limit.out" 2>/dev/null
  echo $?
}
LIMIT="$TMP/limit.jsonl"
edit_call() { # $1 = tool call id, $2 = file
  jq -c --arg id "$1" --arg path "$2" '.message.content[0] |= (.id = $id | .input.file_path = $path)' <<<"$EDIT_TS"
}
printf '%s\n' "$USER_PROMPT" "$(edit_call e1 "$REPO/src/foo.ts")" "$DONE" >"$LIMIT"
for attempt in 1 2 3; do
  assert_exit_code "limit: Stop $attempt blocks" 2 "$(limit_stop "$LIMIT")"
done
assert_exit_code "limit: Stop 4 lets the chat stop" 0 "$(limit_stop "$LIMIT")"
assert_exit_code "limit: the person sees a warning" 0 \
  "$(jq -e '.systemMessage | test("Stop limit reached")' "$TMP/limit.out" >/dev/null 2>&1; echo $?)"
edit_call e2 "$REPO/src/foo.ts" >>"$LIMIT"
assert_exit_code "limit: a new edit starts a new count" 2 "$(limit_stop "$LIMIT")"
# The same number of edits in a later turn is a new point too.
printf '%s\n' "$USER_PROMPT" "$(edit_call e3 "$REPO/src/foo.ts")" "$DONE" >"$LIMIT"
for attempt in 1 2 3 4; do limit_stop "$LIMIT" >/dev/null; done
printf '%s\n' "$USER_PROMPT" "$(edit_call e4 "$REPO/src/foo.ts")" >>"$LIMIT"
assert_exit_code "limit: an edit in a new turn starts a new count" 2 "$(limit_stop "$LIMIT")"
# A removed worktree drops its edits from the count. The next edit is still a
# new point, although the number of counted edits is the same as before.
GONE="$TMP/gone-worktree"
git init -q "$GONE"
printf '%s\n' "$USER_PROMPT" "$(edit_call gone "$GONE/a.ts")" "$DONE" >"$LIMIT"
for attempt in 1 2 3 4; do limit_stop "$LIMIT" >/dev/null; done
rm -rf "$GONE"
edit_call other "$REPO/src/bar.ts" >>"$LIMIT"
assert_exit_code "limit: an edit after a removed worktree starts a new count" 2 "$(limit_stop "$LIMIT")"
assert_exit_code "limit: no writable state blocks once per continuation" 0 \
  "$(HOOK_STOP_LIMIT_DIR=/dev/null/x; jq -cn --arg p "$LIMIT" '{hook_event_name:"Stop",transcript_path:$p,stop_hook_active:true}' |
    HOOK_STOP_LIMIT_DIR="$HOOK_STOP_LIMIT_DIR" bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
for active in false true; do
  expected=2
  [ "$active" = false ] || expected=0
  assert_exit_code "limit: formatted continuation flag $active with no writable state" "$expected" \
    "$(jq -n --arg p "$LIMIT" --argjson active "$active" \
      '{hook_event_name:"Stop",transcript_path:$p,stop_hook_active:$active}' |
      HOOK_STOP_LIMIT_DIR=/dev/null/x bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
done
assert_exit_code "limit: a nested assistant flag cannot override a first Stop" 2 \
  "$(jq -cn --arg p "$LIMIT" '{hook_event_name:"Stop",transcript_path:$p,stop_hook_active:false,
      message:{role:"assistant",content:[{type:"text",text:"Still working.",stop_hook_active:true}]}}' |
    HOOK_STOP_LIMIT_DIR=/dev/null/x bash "$SCRIPT" >/dev/null 2>&1; echo $?)"

# Issue 1542: a Python check behind a path, and uv run flags before the tool.
# shellcheck disable=SC2088 # the literal tilde is the command under test
for command in "/opt/venv/bin/python -m unittest discover -s tests" ".venv/bin/python3 -m pytest -q" \
  "~/venv/bin/python -m pytest" "cd $REPO && heavy-run /opt/venv/bin/python -m unittest discover -s tests" \
  "uv run --frozen --with pytest pytest" "uv run -p 3.12 --group dev pyright"; do
  check_result "$command passed" 0 "$command" test false "ok"
  check_result "$command failed" 2 "$command" test true "Exit code 1"
done
for command in "/opt/venv/bin/python -m unittest; true" "/opt/venv/bin/python -m unittest | tail -4" \
  "/opt/venv/bin/python -m unittest || true" "/opt/venv/bin/python -m unittest && echo done" \
  $'/opt/venv/bin/python -m unittest\necho done' "echo /opt/venv/bin/python -m unittest" \
  "/opt/venv/bin/python -m unittest.mock" "/opt/venv/bin/mypython -m unittest" \
  "uv run --project sub echo pytest" "uv run --with pytest echo ok" "uv run --project pytest" \
  "uv run --unknown-flag sub pytest" "uv run --project sub pytest; true" \
  "uv run --project sub pytest | tail -4" "uv run --project sub pytest --help" \
  "uv run --project sub ruff format ." "uv run --project sub python -c pass" \
  ".venv/bin/python -m pytest --collect-only" "pytest --co" "pytest --fixtures" "pytest --setup-plan" \
  "pytest -V" "uv run ruff check --show-files" "uv run ruff check --exit-zero ."; do
  check_result "$command gives no verification" 2 "$command" test false "ok"
done

# Issue 1489: in a repository with no hosted CI, its own gate counts too.
new_repo() { # $1 = folder
  git init -q "$1"
  mkdir -p "$1/scripts" "$1/src"
  echo 'exit 0' >"$1/scripts/gate.sh"
  echo '{"scripts":{"gate":"x","ci":"x","check":"x","verify":"x"}}' >"$1/package.json"
  printf 'gate:\n\ttrue\n' >"$1/Makefile"
  echo x >"$1/src/foo.ts"
}
commit_repo() { # $1 = folder
  GIT_CONFIG_GLOBAL=/dev/null git -C "$1" add -A
  GIT_CONFIG_GLOBAL=/dev/null git -C "$1" -c user.name=Fixture -c user.email=test@example.com commit -qm fixture
}
GH_BIN="$TMP/gh-bin"
mkdir -p "$GH_BIN"
cat >"$GH_BIN/gh" <<'FAKE'
#!/bin/bash
echo "$*" >>"$GH_LOG"
case "$GH_ACTIONS" in
  true | false) echo "$GH_ACTIONS" ;;
  missing) exit 127 ;;
  by-repo) case "$*" in *repos/o/on/*) echo true ;; *) echo false ;; esac ;;
  stall)
    trap '' ALRM
    sleep 30
    echo false
    ;;
  *) echo "HTTP 404: Not Found" >&2; exit 1 ;;
esac
FAKE
chmod +x "$GH_BIN/gh"
export GH_LOG="$TMP/gh.log"
gate_rows() { # $1 = repo, $2 = command, $3 = is_error; prints an edit, a call and its result
  jq -cn --arg path "$1/src/foo.ts" '{message:{content:[{type:"tool_use",name:"Edit",id:"e",input:{file_path:$path}}]}}'
  jq -cn --arg cwd "$1" --arg cmd "$2" '{cwd:$cwd,message:{content:[{type:"tool_use",name:"Bash",id:"g",input:{command:$cmd}}]}}'
  jq -cn --argjson error "${3:-false}" '{message:{content:[{type:"tool_result",tool_use_id:"g",is_error:$error,content:"ok"}]}}'
}
gate_stop() { # $1 label, $2 expected exit, $3 = transcript, $4 = Actions state the fake gh gives
  local input
  input="$(jq -cn --arg t "$3" '{hook_event_name:"Stop",transcript_path:$t}')"
  : >"$GH_LOG"
  printf '%s' "$input" | env -u BASH_ENV -u ENV GH_ACTIONS="${4:-unreadable}" PATH="$GH_BIN:$PATH" \
    bash "$SCRIPT" >/dev/null 2>"$TMP/gate.err"
  assert_exit_code "$1" "$2" "$?"
}
NOCI="$TMP/no-ci"
new_repo "$NOCI"
commit_repo "$NOCI"
GATE="$TMP/gate.jsonl"
for command in "bash scripts/gate.sh" "scripts/gate.sh" "heavy-run scripts/gate.sh" "npm run gate" \
  "pnpm gate" "pnpm check" "yarn gate" "yarn verify" "npm run ci" "make gate" "cd $NOCI && pnpm gate" \
  "scripts/gate.sh fast" "uv run --project sub pytest tests/test_a.py" "uv run --project=sub ruff check ." \
  "uv run --directory sub python -m unittest" "cd $NOCI && uv run --project $NOCI pytest"; do
  gate_rows "$NOCI" "$command" >"$GATE"
  gate_stop "no hosted CI: $command passed" 0 "$GATE"
  gate_rows "$NOCI" "$command" true >"$GATE"
  gate_stop "no hosted CI: $command failed" 2 "$GATE"
done
for command in "pnpm gate | tail -4" "pnpm gate; true" "pnpm gate || true" "pnpm gate && echo ok" \
  "echo pnpm gate" "pnpm gate --help" "pnpm gatekeeper" "pnpm lint:none" "yarn check" "pnpm ci" \
  "make gate -n" "bash scripts/other.sh" "bash scripts/ci.sh" "bash scripts/gate.sh -n" \
  "bash scripts/test.sh --list-only" "pnpm gate -V" "uv run --directory $REPO pytest" \
  "uv run --project=$REPO pytest" "uv run --project sub --directory $REPO pytest"; do
  gate_rows "$NOCI" "$command" >"$GATE"
  gate_stop "no hosted CI: $command gives no verification" 2 "$GATE"
done
gate_rows "$NOCI" "pnpm gate" >"$GATE"
gate_stop "no hosted CI needs no GitHub call" 0 "$GATE"
assert_exit_code "no workflow files: gh is not called" 0 "$(wc -c <"$GH_LOG" | tr -d ' ')"
EDIT_ROW="$(head -1 "$GATE")"
printf '%s\n' "$EDIT_ROW" >>"$GATE"
gate_stop "a repo gate run before the last edit gives no verification" 2 "$GATE"
# An edit in another repository is not proven by this gate.
{ gate_rows "$NOCI" "pnpm gate" | head -1 | sed "s|$NOCI|$REPO|"; gate_rows "$NOCI" "pnpm gate"; } >"$GATE"
gate_stop "a repo gate does not cover an edit in another repository" 2 "$GATE"

HOSTED="$TMP/hosted"
new_repo "$HOSTED"
mkdir -p "$HOSTED/.github/workflows"
echo 'on: pull_request' >"$HOSTED/.github/workflows/ci.yml"
commit_repo "$HOSTED"
gate_rows "$HOSTED" "pnpm gate" >"$GATE"
gate_stop "workflows and no remote: the state is unread" 2 "$GATE" false
git -C "$HOSTED" remote add origin https://github.com/o/r.git
gate_stop "workflows with Actions on: block" 2 "$GATE" true
assert_exit_code "the block says that the repository has hosted CI" 0 \
  "$(grep -q 'has hosted CI' "$TMP/gate.err"; echo $?)"
assert_exit_code "hosted gate directs the agent to the run for this commit" 0 \
  "$(grep -q 'Use the run ID for HEAD, not the PR number' "$TMP/gate.err"; echo $?)"
assert_exit_code "the watcher needs Bash and a run ID" 0 \
  "$(grep -q 'bash .*/ci-watch-fail-fast\.sh <run-id>' "$TMP/gate.err"; echo $?)"
gate_stop "workflows with Actions off: the gate counts" 0 "$GATE" false
assert_exit_code "gh reads the Actions setting of origin" 0 \
  "$(grep -q 'repos/o/r/actions/permissions' "$GH_LOG"; echo $?)"
gate_stop "workflows with an unreadable state: block" 2 "$GATE"
assert_exit_code "the block says what is missing" 0 \
  "$(grep -q 'cannot read whether GitHub Actions is on for o/r' "$TMP/gate.err"; echo $?)"
# Removing the workflow files does not remove them from HEAD.
rm -rf "$HOSTED/.github"
gate_stop "deleted workflow files still count" 2 "$GATE" true
OTHER_CI="$TMP/other-ci"
new_repo "$OTHER_CI"
echo 'test: {}' >"$OTHER_CI/.gitlab-ci.yml"
commit_repo "$OTHER_CI"
gate_rows "$OTHER_CI" "pnpm gate" >"$GATE"
gate_stop "another hosted CI config blocks" 2 "$GATE" false
for file in .cirrus.yml appveyor.yml cloudbuild.yaml buildspec.yml .buildkite/pipeline.yaml \
  .gitea/workflows/ci.yml .forgejo/workflows/ci.yml; do
  repo="$TMP/ci-${file//\//-}"
  new_repo "$repo"
  mkdir -p "$repo/$(dirname "$file")"
  echo x >"$repo/$file"
  commit_repo "$repo"
  gate_rows "$repo" "pnpm gate" >"$GATE"
  gate_stop "$file blocks" 2 "$GATE" false
done

# A gate that the repository does not define.
EMPTY="$TMP/empty-gates"
new_repo "$EMPTY"
echo '{}' >"$EMPTY/package.json"
printf 'test:\n\ttrue\n' >"$EMPTY/Makefile"
rm "$EMPTY/scripts/gate.sh"
commit_repo "$EMPTY"
echo 'exit 0' >"$EMPTY/scripts/gate.sh"
for command in "bash scripts/gate.sh" "pnpm gate" "make gate"; do
  gate_rows "$EMPTY" "$command" >"$GATE"
  gate_stop "undefined or untracked: $command" 2 "$GATE"
done

# Workflows that exist only on origin/main still count.
REMOTE_ONLY="$TMP/remote-only"
new_repo "$REMOTE_ONLY"
mkdir -p "$REMOTE_ONLY/.github/workflows"
echo 'on: push' >"$REMOTE_ONLY/.github/workflows/ci.yml"
commit_repo "$REMOTE_ONLY"
git -C "$REMOTE_ONLY" update-ref refs/remotes/origin/main HEAD
git -C "$REMOTE_ONLY" remote add origin https://github.com/o/r.git
rm -rf "$REMOTE_ONLY/.github"
commit_repo "$REMOTE_ONLY"
gate_rows "$REMOTE_ONLY" "pnpm gate" >"$GATE"
gate_stop "workflows only on origin/main block" 2 "$GATE" true
gate_stop "a gh that cannot run blocks" 2 "$GATE" missing

# Every remote must have Actions off.
git -C "$REMOTE_ONLY" remote add upstream git@github.com:o/on.git
gate_stop "one of two remotes has Actions on" 2 "$GATE" by-repo

# A stalled gh that ignores the alarm signal must not use up the hook's 15 s.
gate_rows "$REMOTE_ONLY" "pnpm gate" >"$GATE"
for id in g2 g3; do
  gate_rows "$REMOTE_ONLY" "pnpm gate" | tail -2 | sed "s/\"g\"/\"$id\"/g" >>"$GATE"
done
started=$SECONDS
gate_stop "a stalled gh blocks" 2 "$GATE" stall
assert_exit_code "a stalled gh ends within the hook limit" 0 "$((SECONDS - started < 12 ? 0 : 1))"
assert_exit_code "one gh call for one stalled repository" 1 "$(wc -l <"$GH_LOG" | tr -d ' ')"

# Issue #3098 case 1: a passing test of any language with counted edits.
for command in "swift test" "xcodebuild test -scheme App" "xcodebuild -scheme App test" \
  "./gradlew test" "./gradlew clean :app:test" "mvn test" "mvn -q clean verify" "dotnet test" "rspec" \
  "bundle exec rspec spec/a_spec.rb" "vendor/bin/phpunit" "phpunit" "sbt test" "ctest" \
  "bun test" "deno test" "npx eslint src" "npx playwright test" "poetry run pytest" "tox" \
  "ruff check ." "mypy src" "go vet ./..." "cargo nextest run" "npm run lint && npm test" \
  "heavy-run npm run lint 2>&1 && heavy-run npm test"; do
  check_result "$command passed" 0 "$command" test false "0 failures"
  check_result "$command failed" 2 "$command" test true "Exit code 1"
done
for command in "echo passed" "npm test && echo passed" "echo passed && npm test" "npm run lint & npm test" \
  "npm run lint && npm test || true" "npm run lint && npm test | tail -2" "npm test &&" \
  "swift test list" "xcodebuild -list" "xcodebuild build" "./gradlew test -x test" "./gradlew help --task test" \
  "mvn test -DskipTests" "dotnet test -t" "rspec -v" "phpunit --list-suites" "ctest -N" "tox -l" \
  "ruff check --fix ." "npx eslint --fix src" "go vet -n ./..." "cargo nextest run --no-run" "deno test --no-run"; do
  check_result "$command is not a check" 2 "$command" test false "passed"
done
# Review of PR #3107.
for command in "uv run ruff check ." "swift test --filter A" "ctest --preset ci" "./gradlew :test" \
  "./gradlew :app:test" "./gradlew app:test" "mvn test -DskipTests=false"; do
  check_result "$command passed" 0 "$command" test false "0 failures"
done
for command in "uv run ruff check --fix ." "uv run ruff check --fix-only ." "swift test -l" \
  "ctest --list-presets" "./gradlew :tasks" "mvn test -DskipTests=true"; do
  check_result "$command is not a check" 2 "$command" test false "passed"
done
printf '%s\n' "$EDIT_TS" >"$TMP/names.jsonl"
printf '{"hook_event_name":"Stop","transcript_path":"%s"}' "$TMP/names.jsonl" | bash "$SCRIPT" >/dev/null 2>"$TMP/names.err"
assert_exit_code "the block names what counts" 0 \
  "$(grep -q 'swift test' "$TMP/names.err" && grep -q 'npm' "$TMP/names.err"; echo $?)"

# Issue #3098 case 2: an edit that failed, was rejected or was refused changed
# no file.
edit_call() { # $1 = id, $2 = file below the repo
  jq -cn --arg id "$1" --arg path "$REPO/$2" '{message:{content:[{type:"tool_use",name:"Edit",id:$id,input:{file_path:$path,old_string:"a",new_string:"b"}}]}}'
}
edit_result() { # $1 = id, $2 = is_error, $3 = text
  jq -cn --arg id "$1" --argjson error "$2" --arg text "$3" '{message:{content:[{type:"tool_result",tool_use_id:$id,is_error:$error,content:$text}]}}'
}
USER_GO='{"type":"user","message":{"role":"user","content":"go"}}'
ONE="$(edit_call e1 src/a.ts)"
ONE_OK="$(edit_result e1 false updated)"
TWO="$(edit_call e2 src/b.ts)"
for text in "String to replace not found in file." "Tool use was rejected." "PreToolUse hook refused the edit"; do
  TWO_BAD="$(edit_result e2 true "$text")"
  run_transcript "a lone failed edit needs no check: $text" 0 "$USER_GO" "$TWO" "$TWO_BAD"
  run_transcript "a failed edit after a passed check: $text" 0 "$USER_GO" "$ONE" "$ONE_OK" "$BASH_TEST" "$BASH_OK" "$TWO" "$TWO_BAD"
  run_transcript "a failed edit does not hide an unchecked edit: $text" 2 "$USER_GO" "$ONE" "$ONE_OK" "$TWO" "$TWO_BAD"
done
run_transcript "a good edit after a passed check still needs one" 2 "$USER_GO" "$ONE" "$ONE_OK" "$BASH_TEST" "$BASH_OK" "$TWO" "$(edit_result e2 false updated)"
# The check and the failed edit can be in flight at the same time.
run_transcript "a failed edit that ends after the check" 0 "$USER_GO" "$ONE" "$ONE_OK" "$TWO" "$BASH_TEST" "$BASH_OK" "$(edit_result e2 true 'not found')"

echo ""
echo "verify-before-completion.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0

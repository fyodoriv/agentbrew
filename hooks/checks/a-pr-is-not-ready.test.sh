#!/bin/bash
# Test fixture for checks/a-pr-is-not-ready.sh
#
# Stop-event hook: when the session ran `gh pr create/ready/merge/edit`, block the
# Stop if the PR has failing CI or is BEHIND/DIRTY. Reads the transcript
# JSONL; queries `gh pr view`. Tests mock `gh`/`timeout` via a temp PATH so
# the block/allow paths are deterministic without network.
# Run: `bash a-pr-is-not-ready.test.sh`

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/a-pr-is-not-ready.sh"
TMP="$(mktemp -d)"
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

# Mock bin: fake gh prints $MOCK_GH_OUTPUT; fake timeout/gtimeout drop the
# duration arg and exec the rest (so `timeout 5 gh ...` runs the fake gh).
mkdir -p "$TMP/bin"
cat > "$TMP/bin/gh" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "${MOCK_GH_ARGS:-/dev/null}"
[ -z "${MOCK_GH_SLEEP:-}" ] || exec sleep "$MOCK_GH_SLEEP"
if [[ "$*" == "pr view 10 --repo octo/repo --json "* ]]; then
  printf '%s' '{"state":"MERGED"}'
else
  printf '%s' "${MOCK_GH_OUTPUT:-}"
fi
EOF
cat > "$TMP/bin/timeout" <<'EOF'
#!/bin/bash
shift
exec "$@"
EOF
cp "$TMP/bin/timeout" "$TMP/bin/gtimeout"
chmod +x "$TMP/bin/gh" "$TMP/bin/timeout" "$TMP/bin/gtimeout"

# Transcript fixtures (JSONL)
mk_transcript() { local f="$TMP/$1"; shift; : > "$f"; for c in "$@"; do jq -nc --arg command "$c" '{message:{content:[{type:"tool_use",name:"Bash",input:{command:$command}}]}}' >> "$f"; done; printf '%s' "$f"; }
stop_input() { printf '{"hook_event_name":"Stop","transcript_path":"%s"}' "$1"; }
T_NOACT="$(mk_transcript noact.jsonl 'git status')"
T_CREATE="$(mk_transcript create.jsonl 'gh pr create --title x --body y')"
T_READY="$(mk_transcript ready.jsonl 'gh pr ready 123 --repo octo/repo')"

run_plain() { printf '%s' "$1" | bash "$SCRIPT" >/dev/null 2>&1; echo $?; }
run_mocked() { # $1 = input json, $2 = MOCK_GH_OUTPUT
      env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_OUTPUT="$2" bash -c "printf '%s' '$1' | bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1
}

# Test 1: not a Stop event → bypass
# Bash 3.2 can expand JSON braces inside a quoted command substitution.
input="{\"hook_event_name\":\"PreToolUse\",\"transcript_path\":\"$T_READY\"}"
assert_exit_code "Test 1 (non-Stop → bypass)" 0 "$(run_plain "$input")"

# Test 2: no transcript path → bypass
assert_exit_code "Test 2 (no transcript → bypass)" 0 "$(run_plain '{"hook_event_name":"Stop"}')"

# Test 3: Stop + transcript with no gh-pr activity → bypass
assert_exit_code "Test 3 (no gh pr activity → bypass)" 0 "$(run_plain "$(stop_input "$T_NOACT")")"

# Test 4: Stop + `gh pr create` only (no PR number to verify) → warn (exit 0)
assert_exit_code "Test 4 (pr create, no number → warn)" 0 "$(run_plain "$(stop_input "$T_CREATE")")"

red='{"statusCheckRollup":[{"conclusion":"FAILURE"}]}'
create='gh pr create --title x --body y'
transcript="$(mk_transcript checks.jsonl "$create" 'gh pr checks 123')"
assert_exit_code "create then checks blocks a red PR" 2 "$(run_mocked "$(stop_input "$transcript")" "$red")"
transcript="$(mk_transcript readonly.jsonl 'gh pr checks 123')"
assert_exit_code "checks alone stays read-only" 0 "$(run_mocked "$(stop_input "$transcript")" "$red")"

transcript="$(mk_transcript uncertain.jsonl "$create && true" 'gh pr checks 123')"
assert_exit_code "compound create cannot authorize a checks target" 0 "$(run_mocked "$(stop_input "$transcript")" "$red")"

view='gh pr view 42 --repo octo/other'
transcript="$(mk_transcript merged.jsonl "$create" 'gh pr merge 10 --squash --repo octo/repo' "$view")"
: > "$TMP/gh.args"
assert_exit_code "merged PR then view unrelated red PR" 0 \
  "$(MOCK_GH_ARGS="$TMP/gh.args" run_mocked "$(stop_input "$transcript")" "$red")"
if ! grep -q '^pr view 10 --repo octo/repo --json ' "$TMP/gh.args"; then
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("expected status query for the merged PR")
fi
transcript="$(mk_transcript edit.jsonl 'gh pr edit 123 -R octo/repo --title updated')"
assert_exit_code "edited red PR blocks" 2 "$(run_mocked "$(stop_input "$transcript")" "$red")"

check_create_result() {
  local label="$1" result="$2" expected="$3" transcript="$TMP/result.jsonl"
  jq -c --arg command "${4:-$create}" '.message.content[0] |= (.id = "create" | .input.command = $command)' "$T_CREATE" > "$transcript"
  jq -nc --argjson result "$result" '{message:{content:[$result]}}' >> "$transcript"
  : > "$TMP/gh.args"
  assert_exit_code "$label" "$expected" \
    "$(MOCK_GH_ARGS="$TMP/gh.args" run_mocked "$(stop_input "$transcript")" "$red")"
  if [ "$expected" = 2 ]; then
    if grep -q '^pr view 123 --repo octo/repo --json ' "$TMP/gh.args"; then return; fi
  elif [ ! -s "$TMP/gh.args" ]; then
    return
  fi
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: unexpected status query: $(cat "$TMP/gh.args")")
}

result='{"type":"tool_result","tool_use_id":"create","content":"https://github.com/octo/repo/pull/123\n"}'
check_create_result "create URL blocks a red PR" "$result" 2
# A later prompt and read-only commands cannot hide the created PR's failure.
printf '%s\n' '{"type":"user","message":{"role":"user","content":"Review another PR"}}' >> "$TMP/result.jsonl"
cat "$(mk_transcript review.jsonl "$view" 'gh pr checks 10 -R octo/repo')" >> "$TMP/result.jsonl"
assert_exit_code "earlier red creation survives later reads" 2 \
  "$(run_mocked "$(stop_input "$TMP/result.jsonl")" "$red")"

check_create_result "global repo flag on create preserves its target" "$result" 2 \
  'gh -R octo/repo pr create --title x --body y'
check_create_result "global repo flag on create rejects a different repository" "$result" 0 \
  'gh -R other/repo pr create --title x --body y'
for action in ready merge edit; do
  transcript="$(mk_transcript flagged.jsonl "gh --repo=octo/repo pr $action 123")"
  : > "$TMP/gh.args"
  assert_exit_code "global repo flag on $action checks the exact PR" 2 \
    "$(MOCK_GH_ARGS="$TMP/gh.args" run_mocked "$(stop_input "$transcript")" "$red")"
  if ! grep -q '^pr view 123 --repo octo/repo --json ' "$TMP/gh.args"; then
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("expected repository from the global flag on $action")
  fi
done
transcript="$(mk_transcript flagged-checks.jsonl "$create" 'gh -Rocto/repo pr checks 123')"
assert_exit_code "global repo flag on checks resolves a pending create" 2 "$(run_mocked "$(stop_input "$transcript")" "$red")"

check_create_result "create text block" "$(jq '.content = [{type:"text",text:.content}]' <<<"$result")" 2
check_create_result "unrelated result" "$(jq '.tool_use_id = "other"' <<<"$result")" 0
check_create_result "failed create" "$(jq '.is_error = true' <<<"$result")" 0
check_create_result "URL in prose" "$(jq '.content = "See " + .content' <<<"$result")" 0
check_create_result "ambiguous output" "$(jq '.content += "https://github.com/other/repo/pull/7"' <<<"$result")" 0
check_create_result "wrong repository" "$result" 0 "$create -R other/repo"
check_create_result "compound create" "$result" 0 "$create && echo https://github.com/octo/repo/pull/123"

transcript="$TMP/pending.jsonl"
jq -c '.message.content[0].id = "create"' "$T_CREATE" > "$transcript"
cat "$(mk_transcript view.jsonl "$view")" >> "$transcript"
jq -nc --argjson result "$result" '{message:{content:[$result]}}' >> "$transcript"
: > "$TMP/gh.args"
assert_exit_code "view preserves pending creation" 2 \
  "$(MOCK_GH_ARGS="$TMP/gh.args" run_mocked "$(stop_input "$transcript")" "$red")"
if ! grep -q '^pr view 123 --repo octo/repo --json ' "$TMP/gh.args"; then
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("view replaced pending creation")
fi

# A late create result must not override a newer checks command.
transcript="$TMP/late.jsonl"
jq -c '.message.content[0].id = "create"' "$T_CREATE" > "$transcript"
cat "$(mk_transcript newer.jsonl 'gh pr checks 42 -R newer/repo --watch --fail-fast')" >> "$transcript"
jq -nc --argjson result "$result" '{message:{content:[$result]}}' >> "$transcript"
: > "$TMP/gh.args"
assert_exit_code "newer checks command wins" 2 \
  "$(MOCK_GH_ARGS="$TMP/gh.args" run_mocked "$(stop_input "$transcript")" "$red")"
if ! grep -q '^pr view 42 --repo newer/repo --json ' "$TMP/gh.args"; then
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("late result changed the checks target")
fi

# Test 5: Stop + `gh pr ready 123` + PR has a FAILURE check → block (exit 2)
assert_exit_code "Test 5 (failing CI → block)" 2 \
  "$(run_mocked "$(stop_input "$T_READY")" '{"statusCheckRollup":[{"conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}')"

# Test 6: Stop + PR is BEHIND main → block (exit 2)
assert_exit_code "Test 6 (behind main → block)" 2 \
  "$(run_mocked "$(stop_input "$T_READY")" '{"statusCheckRollup":[{"conclusion":"SUCCESS"}],"mergeStateStatus":"BEHIND","mergeable":"MERGEABLE"}')"

# Issue #3098 case 4: a commit status and the other red conclusions count too.
for check in '{"__typename":"StatusContext","state":"FAILURE"}' '{"__typename":"StatusContext","state":"ERROR"}' \
  '{"conclusion":"TIMED_OUT"}' '{"conclusion":"STARTUP_FAILURE"}' '{"conclusion":"ACTION_REQUIRED"}'; do
  response="{\"statusCheckRollup\":[$check],\"mergeStateStatus\":\"CLEAN\"}"
  assert_exit_code "red: $check" 2 "$(run_mocked "$(stop_input "$T_READY")" "$response")"
done
for check in '{"__typename":"StatusContext","state":"PENDING"}' '{"__typename":"StatusContext","state":"SUCCESS"}' \
  '{"conclusion":"SKIPPED"}' '{"conclusion":""}'; do
  response="{\"statusCheckRollup\":[$check],\"mergeStateStatus\":\"CLEAN\"}"
  assert_exit_code "not red: $check" 0 "$(run_mocked "$(stop_input "$T_READY")" "$response")"
done

# Only a unique, newer success for the same workflow and job clears a timeout.
timeout_run='{"workflowName":"CI","name":"build","conclusion":"TIMED_OUT","startedAt":"2026-12-28T10:00:00Z"}'
success_run='{"workflowName":"CI","name":"build","conclusion":"SUCCESS","startedAt":"2026-12-28T10:05:00Z"}'
rerun_result() {
  run_mocked "$(stop_input "$T_READY")" "{\"statusCheckRollup\":[$1,$timeout_run],\"mergeStateStatus\":\"CLEAN\"}"
}
assert_exit_code "successful rerun clears timeout" 0 "$(rerun_result "$success_run")"
assert_exit_code "other workflow" 2 "$(rerun_result "${success_run/CI/Other}")"
assert_exit_code "other job" 2 "$(rerun_result "${success_run/build/test}")"
assert_exit_code "tied start" 2 "$(rerun_result "${success_run/10:05/10:00}")"
assert_exit_code "unknown start" 2 "$(rerun_result "${success_run/2026/0001}")"
assert_exit_code "skipped rerun" 2 "$(rerun_result "${success_run/SUCCESS/SKIPPED}")"
assert_exit_code "older success" 2 "$(rerun_result "${success_run/10:05/09:55}")"

# Issue #3098 case 5: the behind message names the base branch of the PR.
behind_text() { # $1 = JSON of the base branch field, with its comma
  env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" \
    MOCK_GH_OUTPUT="{$1\"statusCheckRollup\":[],\"mergeStateStatus\":\"BEHIND\"}" \
    bash -c "printf '%s' '$(stop_input "$T_READY")' | bash '$SCRIPT' 2>&1 >/dev/null"
}
: >"$TMP/gh.args"
text="$(MOCK_GH_ARGS="$TMP/gh.args" behind_text '"baseRefName":"feat/one",')"
assert_exit_code "behind names the base branch" 0 \
  "$([[ "$text" == *"BEHIND feat/one"* && "$text" == *"git rebase origin/feat/one"* && "$text" != *origin/main* ]]; echo $?)"
assert_exit_code "the query asks for the base branch" 0 "$(grep -q baseRefName "$TMP/gh.args"; echo $?)"
# A name that a shell could run, or no name, gives a placeholder.
for field in '"baseRefName":"a$(id)",' ''; do
  text="$(behind_text "$field")"
  assert_exit_code "unsafe or missing base: $field" 0 \
    "$([[ "$text" == *"git rebase origin/<base-branch>"* && "$text" != *'$(id)'* ]]; echo $?)"
done

# Test 7: Stop + PR green + CLEAN → allow (exit 0)
assert_exit_code "Test 7 (green + clean → allow)" 0 \
  "$(run_mocked "$(stop_input "$T_READY")" '{"statusCheckRollup":[{"conclusion":"SUCCESS"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}')"

# Test 8: HOOK_BYPASS env var set with a would-block (failing) PR → allow
assert_exit_code "Test 8 (HOOK_BYPASS env → allow)" 0 \
  "$(env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" HOOK_BYPASS_A_PR_IS_NOT_READY=1 MOCK_GH_OUTPUT='{"statusCheckRollup":[{"conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN"}' bash -c "printf '%s' '{\"hook_event_name\":\"Stop\",\"transcript_path\":\"$T_READY\"}' | bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1)"

# Test 9: the repo comes from the PR's own command, not from the first
# `--repo` anywhere in the transcript (an earlier `gh issue create --repo
# other/repo` made the hook check other/repo's PR of the same number).
T_MIXED="$(mk_transcript mixed.jsonl 'gh issue create --repo other/repo --title x' 'gh pr merge 42 --squash')"
: > "$TMP/gh.args"
env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_ARGS="$TMP/gh.args" \
  MOCK_GH_OUTPUT='{"state":"OPEN","statusCheckRollup":[],"mergeStateStatus":"CLEAN"}' \
  bash -c "printf '%s' '$(stop_input "$T_MIXED")' | bash '$SCRIPT' >/dev/null 2>&1"
if grep -q "other/repo" "$TMP/gh.args"; then
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("Test 9 (repo from the PR command): gh was asked about other/repo")
else
  PASS=$((PASS + 1))
fi

# Test 10: the PR command's own --repo is used.
T_OWN="$(mk_transcript own.jsonl 'gh issue create --repo other/repo --title x' 'gh pr merge 7 --repo octo/repo --squash')"
: > "$TMP/gh.args"
env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_ARGS="$TMP/gh.args" \
  MOCK_GH_OUTPUT='{"state":"OPEN","statusCheckRollup":[],"mergeStateStatus":"CLEAN"}' \
  bash -c "printf '%s' '$(stop_input "$T_OWN")' | bash '$SCRIPT' >/dev/null 2>&1"
if grep -q -- "7 --repo octo/repo" "$TMP/gh.args"; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("Test 10 (own --repo): gh args were: $(cat "$TMP/gh.args")"); fi

# Test 10b: a PR command without --repo still blocks a red PR under macOS
# /bin/bash 3.2, where an empty array expansion under `set -u` is unbound.
T_NOREPO="$(mk_transcript norepo.jsonl 'gh pr ready 123')"
hook_bash=/bin/bash
[ -x "$hook_bash" ] || hook_bash=bash
assert_exit_code "Test 10b (no --repo, failing CI, $hook_bash → block)" 2 \
  "$(env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" \
    MOCK_GH_OUTPUT='{"statusCheckRollup":[{"conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN"}' \
    bash -c "printf '%s' '$(stop_input "$T_NOREPO")' | $hook_bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1)"

# Test 10c: with no timeout or gtimeout on PATH (a Mac without coreutils),
# the hook still asks gh and blocks a red PR (#2201).
mkdir -p "$TMP/notimeout"
IFS=: read -r -a path_dirs <<<"$PATH"
for dir in "$TMP/bin" "${path_dirs[@]}"; do
  [ -d "$dir" ] && ln -s "$dir"/* "$TMP/notimeout/" 2>/dev/null
done
rm -f "$TMP/notimeout/timeout" "$TMP/notimeout/gtimeout"
assert_exit_code "Test 10c (no timeout binary, failing CI → block)" 2 \
  "$(env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/notimeout" \
    MOCK_GH_OUTPUT='{"statusCheckRollup":[{"conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN"}' \
    "$TMP/notimeout/bash" -c "printf '%s' '$(stop_input "$T_READY")' | $hook_bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1)"

# Test 10d: without a timeout binary, a stalled gh still can't hang the Stop
# hook: the fallback limit stops it and the hook only warns.
: > "$TMP/stalled-gh.args"
started=$SECONDS
stalled_output="$(stop_input "$T_READY" | env -u BASH_ENV -u ENV \
  DOTFILES_DIR="$TMP" PATH="$TMP/notimeout" MOCK_GH_SLEEP=30 MOCK_GH_ARGS="$TMP/stalled-gh.args" \
  "$hook_bash" "$SCRIPT" 2>&1)"
assert_exit_code "Test 10d (no timeout binary, stalled gh → warn)" 0 "$?"
if [ $((SECONDS - started)) -lt 20 ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("Test 10d: stalled gh held the hook for $((SECONDS - started))s"); fi
if [ "$(cat "$TMP/stalled-gh.args")" = 'pr view 123 --repo octo/repo --json state,mergeable,mergeStateStatus,statusCheckRollup,headRefOid,baseRefName' ] &&
  [[ "$stalled_output" == *"[hook a-pr-is-not-ready WARN] Couldn't fetch PR #123 status"* ]]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("Test 10d: expected one PR #123 lookup and a fetch warning")
fi

# Test 11: a merged PR is done, whatever GitHub reports as its merge state.
assert_exit_code "Test 11 (merged PR → allow)" 0 \
  "$(run_mocked "$(stop_input "$T_READY")" '{"state":"MERGED","statusCheckRollup":[],"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}')"

# Test 12: no grep warnings on stderr.
err="$(printf '%s' "$(stop_input "$T_OWN")" | env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_OUTPUT='{"state":"OPEN","mergeStateStatus":"CLEAN"}' bash "$SCRIPT" 2>&1 >/dev/null)"
if grep -q "grep: warning" <<<"$err"; then FAIL=$((FAIL + 1)); FAIL_DETAILS+=("Test 12 (no grep warning): $err"); else PASS=$((PASS + 1)); fi

check_repo_words() {
  local label="$1" command="$2" expected="$3" transcript
  transcript="$(mk_transcript "words-$PASS.jsonl" "$command")"
  : > "$TMP/gh.args"
  env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_ARGS="$TMP/gh.args" \
    MOCK_GH_OUTPUT='{"state":"OPEN","statusCheckRollup":[],"mergeStateStatus":"CLEAN"}' \
    bash -c "printf '%s' '$(stop_input "$transcript")' | bash '$SCRIPT' >/dev/null 2>&1"
  if grep -q -- "42 --repo $expected --json" "$TMP/gh.args"; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: wrong repository arguments: $(cat "$TMP/gh.args")"); fi
}

check_repo_words "quoted merge body is opaque" \
  "gh pr merge 42 --body 'Example --repo wrong/repo for this command' --repo right/repo --squash" right/repo
check_repo_words "quoted repo selector loses only its shell quotes" \
  "gh pr merge 42 --repo 'right/repo' --squash" right/repo
check_repo_words "a flag-shaped body value is still a body" \
  "gh pr merge 42 --body '--repo' --repo right/repo --squash" right/repo
check_repo_words "attached short repo selector" \
  "gh pr merge 42 -Rright/repo --squash" right/repo
check_repo_words "hash within an argument is literal" \
  'gh pr merge 42 --body fix#123 --repo right/repo --squash' right/repo

for tail in '--body fix;true --repo right/repo --squash' \
            '--body x&&echo --repo right/repo --squash' \
            '--body fix>out --repo right/repo --squash' \
            '--repo right/repo --body *' \
            '--repo right/repo --body {x,--repo=wrong/repo}' \
            '--repo right/repo --body # --repo wrong/repo --squash' \
            $'--body fix\n--repo right/repo --squash'; do
  transcript="$(mk_transcript compound.jsonl "gh pr merge 42 $tail")"
  : > "$TMP/gh.args"
  env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_ARGS="$TMP/gh.args" \
    bash -c "printf '%s' '$(stop_input "$transcript")' | bash '$SCRIPT' >/dev/null 2>&1"
  if [ ! -s "$TMP/gh.args" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("compound source made a guessed status query"); fi
done

T_LATEST="$(mk_transcript latest.jsonl 'gh pr merge 42 --repo earlier/repo --squash' '"gh" pr merge 99 --repo newer/repo --squash')"
: > "$TMP/gh.args"
env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_ARGS="$TMP/gh.args" \
  MOCK_GH_OUTPUT='{"state":"OPEN","statusCheckRollup":[],"mergeStateStatus":"CLEAN"}' \
  bash -c "printf '%s' '$(stop_input "$T_LATEST")' | bash '$SCRIPT' >/dev/null 2>&1"
if grep -q -- '99 --repo newer/repo --json' "$TMP/gh.args"; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("quoted latest executable retained an earlier target"); fi

for latest in "\$'gh' pr merge 99 --repo newer/repo --squash" \
              '"$GH" "pr" merge 99 --repo newer/repo --squash'; do
  transcript="$(mk_transcript unsupported-executable.jsonl 'gh pr merge 42 --repo earlier/repo --squash' "$latest")"
  : > "$TMP/gh.args"
  env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_ARGS="$TMP/gh.args" \
    bash -c "printf '%s' '$(stop_input "$transcript")' | bash '$SCRIPT' >/dev/null 2>&1"
  if [ ! -s "$TMP/gh.args" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("unsupported latest executable retained an earlier target"); fi
done

T_UNKNOWN="$(mk_transcript unsupported.jsonl 'gh pr merge 42 --unknown right/repo --squash')"
: > "$TMP/gh.args"
assert_exit_code "unsupported arguments warn without blocking" 0 \
  "$(env -u BASH_ENV -u ENV DOTFILES_DIR="$TMP" PATH="$TMP/bin:$PATH" MOCK_GH_ARGS="$TMP/gh.args" bash -c "printf '%s' '$(stop_input "$T_UNKNOWN")' | bash '$SCRIPT' >/dev/null 2>&1; echo \$?" | tail -1)"
if [ ! -s "$TMP/gh.args" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("unsupported arguments made a guessed status query"); fi

# Literal prose must not hide a real preceding PR with a failed check.
TARGET_PARSER="$(dirname "$SCRIPT")/../lib/pr-command-target.py"
prose_cases=(
  'echo "example: gh pr merge 99 --repo other/repo"'
  'printf "%s\n" "example: gh pr merge 99 --repo other/repo"'
  'git commit -m "example: gh pr merge 99 --repo other/repo"'
  $'cat <<\'NOTES\'\ngh pr merge 99 --repo other/repo\nNOTES'
  $'cat >delivery.md <<"NOTES"\ngh pr merge 99 --repo other/repo\nNOTES'
)
for prose in "${prose_cases[@]}"; do
  transcript="$(mk_transcript prose-only.jsonl "$prose")"
  if python3 "$TARGET_PARSER" "$transcript" | jq -e '.activity == false and .unavailable == false' >/dev/null; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("literal write alone triggered PR activity")
  fi
  transcript="$(mk_transcript prior-pr.jsonl 'gh pr ready 123 --repo octo/repo' "$prose")"
  if python3 "$TARGET_PARSER" "$transcript" | jq -e '.number == "123" and .repo == "octo/repo"' >/dev/null; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("literal write changed the previous PR number or repository")
  fi
  assert_exit_code "literal write preserves the previous failing PR" 2 \
    "$(run_mocked "$(stop_input "$transcript")" '{"statusCheckRollup":[{"conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN"}')"
done

# Real executable and unclear forms keep the earlier conservative behavior.
uncertain_cases=(
  'printf -v fixture_note "%s" "example: gh pr merge 99 --repo other/repo"'
  'printf "%b" "example: gh pr merge 99 --repo other/repo"'
  'echo "$(gh pr merge 99 --repo other/repo)"'
  $'cat <<NOTES\n$(gh pr merge 99 --repo other/repo)\nNOTES'
  $'cat <<\'NOTES\'\nexample\nNOTES\ngh pr merge 99 --repo other/repo'
  $'cat <<\'NOTES\'\ngh pr merge 99 --repo other/repo'
)
for possible in "${uncertain_cases[@]}"; do
  transcript="$(mk_transcript possible.jsonl 'gh pr ready 123 --repo octo/repo' "$possible")"
  if python3 "$TARGET_PARSER" "$transcript" | jq -e '.activity == true and .number == null' >/dev/null; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("unresolved syntax incorrectly preserved an earlier target")
  fi
done

# A copied api-request-blob row must not look like a new gh pr command (#2524).
transcript="$(mk_transcript blob.jsonl 'gh pr ready 123 --repo octo/repo')"
jq -nc '{type:"api-request-blob",hash:"h",sessionId:"s",message:{role:"assistant",content:[{type:"tool_use",name:"Bash",input:{command:"gh pr ready 99 --repo other/repo"}}]}}' >>"$transcript"
if python3 "$TARGET_PARSER" "$transcript" | jq -e '.number == "123" and .repo == "octo/repo"' >/dev/null; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("a copied row changed the PR target")
fi

# Issue 2695: three blocks per PR, problem and head commit.
transcript="$(mk_transcript limit.jsonl 'gh pr ready 123 --repo octo/repo')"
limit_stop() { # $1 = head commit
  HOOK_STOP_LIMIT_DIR="$TMP/limit" run_mocked "$(stop_input "$transcript")" \
    "{\"headRefOid\":\"$1\",\"statusCheckRollup\":[{\"conclusion\":\"FAILURE\"}]}"
}
for attempt in 1 2 3; do assert_exit_code "limit: Stop $attempt blocks" 2 "$(limit_stop aaa)"; done
assert_exit_code "limit: Stop 4 lets the chat stop" 0 "$(limit_stop aaa)"
assert_exit_code "limit: a push starts a new count" 2 "$(limit_stop bbb)"

echo ""
echo "a-pr-is-not-ready.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  ✗ $detail"; done
  exit 1
fi
exit 0

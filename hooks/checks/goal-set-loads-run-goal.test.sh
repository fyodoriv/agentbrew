#!/bin/bash
# Test fixture for checks/goal-set-loads-run-goal.sh
#
# Pipes UserPromptSubmit fixture JSON to the hook and asserts the exit code
# and whether stdout carries the run-goal additionalContext.
# Run: `bash goal-set-loads-run-goal.test.sh`.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/goal-set-loads-run-goal.sh"
PASS=0
FAIL=0
FAIL_DETAILS=()

FIXTURE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/goal-set.XXXXXX")"
export HOOK_DECISIONS_LOG="$FIXTURE_ROOT/decisions.jsonl"
trap 'rm -rf "$FIXTURE_ROOT"' EXIT
INSTALLED="$FIXTURE_ROOT/installed/run-goal"
MISSING="$FIXTURE_ROOT/missing/run-goal"
mkdir -p "$INSTALLED"
printf -- '---\nname: run-goal\n---\n' >"$INSTALLED/SKILL.md"
export RUN_GOAL_STATE_DIR="$FIXTURE_ROOT/state"

# Usage: check "label" "<prompt>" <expect_context 0|1> [skill_dir] [env] [session] [transcript]
check() {
  local label="$1" prompt="$2" expect_context="$3" skill_dir="${4:-$INSTALLED}" extra_env="${5:-}"
  local input out code has_context
  input="$(jq -cn --arg p "$prompt" --arg s "${6:-s}" --arg t "${7:-}"     '{hook_event_name:"UserPromptSubmit",session_id:$s,prompt:$p,transcript_path:$t}')"
  out="$(printf '%s' "$input" | env RUN_GOAL_SKILL_DIR="$skill_dir" $extra_env bash "$SCRIPT" 2>/dev/null)"
  code=$?
  has_context=0
  if printf '%s' "$out" | jq -e '.hookSpecificOutput.hookEventName == "UserPromptSubmit" and (.hookSpecificOutput.additionalContext | test("run-goal"))' >/dev/null 2>&1; then
    has_context=1
  fi
  if [ "$code" = "0" ] && [ "$has_context" = "$expect_context" ]; then
    PASS=$((PASS + 1))
  else
    FAIL=$((FAIL + 1))
    FAIL_DETAILS+=("$label: expected exit 0 context=$expect_context, got exit $code context=$has_context")
  fi
}

check "goal with condition adds context" "/goal fix the flaky checkout tests" 1
check "leading whitespace still matches" "   /goal ship the release" 1
check "multi-line condition matches" $'/goal tests pass\nand docs are updated' 1
check "uppercase CLEAR is a clear" "/goal CLEAR" 0
check "bare /goal is a status check" "/goal" 0
check "/goal clear stays silent" "/goal clear" 0
check "/goal stop alias stays silent" "/goal stop" 0
check "/goal cancel with trailing space stays silent" "/goal cancel  " 0
check "plain prompt stays silent" "please fix the goal tests" 0
check "/goals is a different word" "/goals list" 0
check "missing skill stays silent" "/goal fix it" 0 "$MISSING"
check "bypass env stays silent" "/goal fix it" 0 "$INSTALLED" "HOOK_BYPASS_GOAL_SET_LOADS_RUN_GOAL=1"

# The context names run-goal's source when RUN_GOAL_SOURCE_DIR is set.
SRC_OUT="$(jq -cn '{hook_event_name:"UserPromptSubmit",session_id:"s",prompt:"/goal ship"}' | RUN_GOAL_SKILL_DIR="$INSTALLED" RUN_GOAL_SOURCE_DIR=/src/agentbrew/skill-plugins/workflow/run-goal bash "$SCRIPT" 2>/dev/null)"
printf '%s' "$SRC_OUT" | jq -r '"Goal reminder bytes: " + (.hookSpecificOutput.additionalContext | utf8bytelength | tostring)'
# The old fixed score disagreed with configurable judge rules.
if printf '%s' "$SRC_OUT" | jq -e --arg base "$RUN_GOAL_STATE_DIR/s" '
  .hookSpecificOutput.additionalContext |
  utf8bytelength < 1000 and contains($base + ".contract.md") and contains($base + ".retro.md")
  and contains("load the run-goal skill") and contains("judges by the run-goal rules") and (contains("8/10") | not) and contains("standing approval")
  and contains("default 8") and contains("slack") and contains("explicit consent")
  and contains("reuse it on resume") and contains("Try writing first")
' >/dev/null; then
  PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); FAIL_DETAILS+=("bounded goal context keeps paths, judges and approval"); fi
if printf '%s' "$SRC_OUT" | jq -e '.hookSpecificOutput.additionalContext | test("in scope for every goal") and test("/src/agentbrew/skill-plugins/workflow/run-goal")' >/dev/null 2>&1; then
  PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); FAIL_DETAILS+=("context names run-goal source and retro scope"); fi
if printf '%s' "$SRC_OUT" | jq -e '.hookSpecificOutput.additionalContext | test("Before execution, create a plan artifact in outputs") and test("update the same artifact at each milestone") and test("private local report")' >/dev/null 2>&1; then
  PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); FAIL_DETAILS+=("context names the plan artifact and private fallback"); fi
# A read-only skill source gets a task in a writable repo, not an edit (#273).
if printf '%s' "$SRC_OUT" | jq -e '.hookSpecificOutput.additionalContext | test("read-only") and test("task in a repo you can write")' >/dev/null 2>&1; then
  PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); FAIL_DETAILS+=("context routes read-only skill sources to a task"); fi

# The old reminder drops the source when a UUID fills out both state paths.
goal_home="$(mktemp -d /tmp/goal-XXXXXXXXXX)" || exit 1
trap 'rm -rf "$FIXTURE_ROOT" "$goal_home"' EXIT
goal_source="$goal_home/apps/tooling/agentbrew/skill-plugins/workflow/run-goal"
mkdir -p "$goal_source"
cp "$INSTALLED/SKILL.md" "$goal_source/SKILL.md"
uuid=ec8b9260-4631-4fbe-b34d-2a61353a1c46
goal_context_for() {
  jq -cn --arg id "${2:-$uuid}" '{session_id:$id,prompt:"/goal ship"}' |
    HOME="$goal_home" RUN_GOAL_SKILL_DIR="$INSTALLED" RUN_GOAL_SOURCE_DIR="" RUN_GOAL_STATE_DIR="$1" bash "$SCRIPT" |
    jq -er '.hookSpecificOutput.additionalContext | select(utf8bytelength < 1000)'
}
base="$goal_home/.cache/agentbrew/run-goal/$uuid"
if context="$(goal_context_for "")" && [[ "$context" == *"$base.contract.md"* &&
  "$context" == *"$base.retro.md"* && "$context" == *"$goal_source"* ]]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("UUID reminder must keep contract, retro and source within 1000 bytes")
fi
long_dir="$(printf '%0180d' 0)"
if context="$(goal_context_for "$goal_home/$long_dir/$long_dir/$long_dir")" && [[ "$context" == *"$uuid"* ]]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("long state path fallback must name the session within 1000 bytes")
fi

# The unbounded fallback copied a 300-character ID into the reminder and file names.
if context="$(goal_context_for "" "$(printf '%0300d' 0)")" && [[ "$context" == *"<session_id>.contract.md"* &&
  "$context" == *"<session_id>.retro.md"* ]]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1))
  FAIL_DETAILS+=("oversized session ID must use placeholder paths below 1000 bytes")
fi

# Marker lifecycle shared with goal-contract-before-edit.
marker_check() {
  local label="$1" expected="$2"
  local actual=0
  [ -f "$RUN_GOAL_STATE_DIR/s.pending" ] && actual=1
  if [ "$actual" = "$expected" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected marker=$expected, got $actual")
  fi
}
rm -rf "$RUN_GOAL_STATE_DIR"
check "goal set (marker run)" "/goal ship it" 1
marker_check "goal set writes the marker" 1
check "goal clear (marker run)" "/goal clear" 0
marker_check "goal clear removes the marker" 0
check "missing skill (marker run)" "/goal ship it" 0 "$MISSING"
marker_check "no marker without the skill" 0

# Judge counters from an earlier goal never carry into the next one.
counters_gone() { # label
  if [ ! -e "$RUN_GOAL_STATE_DIR/s.judgeblocks" ] && [ ! -e "$RUN_GOAL_STATE_DIR/s.judgewaits" ]; then
    PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$1"); fi
}
mkdir -p "$RUN_GOAL_STATE_DIR"; echo 5 >"$RUN_GOAL_STATE_DIR/s.judgeblocks"; echo 9 >"$RUN_GOAL_STATE_DIR/s.judgewaits"
check "second goal (counter run)" "/goal second goal" 1
counters_gone "a new goal clears the judge block and wait counters"
if [ "$(cat "$RUN_GOAL_STATE_DIR/s.owner.md" 2>/dev/null)" = "second goal" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("a new goal writes the owner's words to the owner file"); fi
echo 5 >"$RUN_GOAL_STATE_DIR/s.judgeblocks"; echo 9 >"$RUN_GOAL_STATE_DIR/s.judgewaits"
check "goal clear (counter run)" "/goal clear" 0
counters_gone "/goal clear clears the judge block and wait counters"
if [ ! -e "$RUN_GOAL_STATE_DIR/s.owner.md" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("/goal clear removes the owner file"); fi

# Frozen paths belong to the previous goal, even when the session is reused.
paths_check() {
  local label="$1" path="$2" expected="$3" actual=0
  [ -e "$RUN_GOAL_STATE_DIR/$path" ] && actual=1
  if [ "$actual" = "$expected" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected file present=$expected, got $actual")
  fi
}
check "save a goal contract" $'/goal ship it\nwith proof' 1
contract="$RUN_GOAL_STATE_DIR/s.contract.md"
printf '%s\n' 'Done when: shipped' 'Metric: PR state' 'Pivot: 1 failure' >"$contract"
cp "$contract" "$FIXTURE_ROOT/expected-contract"
printf '%s\n' frozen >"$RUN_GOAL_STATE_DIR/s.paths"
check "repeating the same condition stays silent" $'  /goal  ship it\nwith proof  ' 0
if cmp -s "$contract" "$FIXTURE_ROOT/expected-contract" && [ "$(cat "$RUN_GOAL_STATE_DIR/s.paths")" = frozen ]; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("repeating the same condition preserves the saved contract and frozen paths")
fi
check "a different condition starts a new contract" "/goal ship something else" 1
paths_check "a different condition clears the old contract" s.contract.md 0
marker_check "the new goal requires a fresh contract" 1

printf '%s\n' old >"$RUN_GOAL_STATE_DIR/s.paths"
printf '%s\n' active >"$RUN_GOAL_STATE_DIR/peer.contract.md"
printf '%s\n' active >"$RUN_GOAL_STATE_DIR/peer.paths"
cp "$RUN_GOAL_STATE_DIR/peer.contract.md" "$FIXTURE_ROOT/peer-contract"
touch -t 200001010000 "$RUN_GOAL_STATE_DIR/peer.contract.md" "$RUN_GOAL_STATE_DIR/peer.paths"
check "new goal with stale paths" "/goal new path scope" 1
paths_check "new goal clears the previous frozen paths" s.paths 0
paths_check "new goal preserves another active session's older frozen paths" peer.paths 1
if cmp -s "$RUN_GOAL_STATE_DIR/peer.contract.md" "$FIXTURE_ROOT/peer-contract"; then
  PASS=$((PASS + 1))
else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("new goal preserves another active session's older contract contents")
fi
printf '%s\n' old >"$RUN_GOAL_STATE_DIR/s.paths"
check "clear with stale paths" "/goal clear" 0
paths_check "goal clear clears the previous frozen paths" s.paths 0
paths_check "goal clear preserves another active session's older frozen paths" peer.paths 1

# Record actual transcript ownership before simulating a transcript deletion.
projects="$FIXTURE_ROOT/projects"
transcripts="$projects/current"
mkdir -p "$transcripts" "$projects/original" "$projects/destination"
for sid in abandoned live linked relocated uncertain; do
  transcript="$transcripts/$sid.jsonl"
  : >"$transcript"
  check "associate $sid with its transcript" "/goal test $sid" 1 "$INSTALLED" "X=1" "$sid" "$transcript"
  printf 'contract\n' >"$RUN_GOAL_STATE_DIR/$sid.contract.md"
  printf 'cached rows\n' >"$RUN_GOAL_STATE_DIR/$sid.rowscache"
done
transcript="$projects/original/moved.jsonl"
: >"$transcript"
check "associate a session with a project folder" "/goal test moved" 1 "$INSTALLED" "X=1" moved "$transcript"
printf 'contract\n' >"$RUN_GOAL_STATE_DIR/moved.contract.md"
mv "$projects/original" "$projects/moved"
mkdir "$projects/original"

mv "$transcripts/relocated.jsonl" "$projects/destination/relocated.jsonl"
rm "$transcripts/abandoned.jsonl" "$transcripts/linked.jsonl"
ln -s "$transcripts/unknown.jsonl" "$transcripts/linked.jsonl"
printf '\0%s' "$transcripts/malformed.jsonl" >"$RUN_GOAL_STATE_DIR/malformed.transcript"
printf 'contract\n' >"$RUN_GOAL_STATE_DIR/malformed.contract.md"
printf 'shared history\n' >"$RUN_GOAL_STATE_DIR/goal-judge-history.tsv"
check "a new goal sweeps abandoned state" "/goal trigger cleanup" 1
paths_check "a confirmed missing transcript loses its contract" abandoned.contract.md 0
paths_check "a confirmed missing transcript loses its marker" abandoned.pending 0
paths_check "a confirmed missing transcript loses its cached rows" abandoned.rowscache 0
paths_check "an existing transcript keeps its contract" live.contract.md 1
paths_check "a transcript moved to another project keeps its contract" relocated.contract.md 1
paths_check "a transcript moved to another project keeps its cached rows" relocated.rowscache 1
paths_check "a replaced project folder keeps its contract" moved.contract.md 1
paths_check "a dangling transcript symlink keeps its contract" linked.contract.md 1
paths_check "a legacy contract with no recorded transcript stays" peer.contract.md 1
paths_check "a malformed ownership record keeps its contract" malformed.contract.md 1
paths_check "the sweep leaves shared judge history alone" goal-judge-history.tsv 1

# A project folder that cannot be inspected makes absence uncertain.
rm "$transcripts/uncertain.jsonl"
ln -s inaccessible "$projects/inaccessible"
check "a new goal encounters an unreadable project entry" "/goal incomplete sweep" 1
paths_check "an uninspectable project keeps the old contract" uncertain.contract.md 1
rm "$projects/inaccessible"
check "a new goal can inspect all projects again" "/goal complete sweep" 1
paths_check "the sweep removes the contract after confirming absence" uncertain.contract.md 0

# Malformed stdin must not block the prompt.
MALFORMED_CODE=$(printf 'not json' | RUN_GOAL_SKILL_DIR="$INSTALLED" bash "$SCRIPT" >/dev/null 2>&1; echo $?)
if [ "$MALFORMED_CODE" = "0" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); FAIL_DETAILS+=("malformed stdin: expected exit 0, got $MALFORMED_CODE")
fi

echo "goal-set-loads-run-goal.test.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  FAIL: $detail"; done
  exit 1
fi
exit 0

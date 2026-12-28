#!/bin/bash
# Test fixture for checks/goal-retro-before-stop.sh
#
# Builds a state folder and fake transcripts, pipes Stop fixture JSON to the
# hook, and asserts the exit code and the state cleanup.
# Run: `bash goal-retro-before-stop.test.sh`.

set -uo pipefail

SCRIPT="$(dirname "$(readlink -f "$0" 2>/dev/null || realpath "$0")")/goal-retro-before-stop.sh"
PASS=0
FAIL=0
FAIL_DETAILS=()

state_error() { echo "Cannot create writable goal test state under ${TMPDIR:-/tmp}" >&2; exit 1; }
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/grbs.XXXXXX" 2>/dev/null)" || state_error
trap 'rm -rf "$ROOT"' EXIT
export RUN_GOAL_STATE_DIR="$ROOT/state"
# Without this, a direct run writes fake chats into the real decision log.
export HOOK_DECISIONS_LOG="$ROOT/decisions.jsonl" HOOK_REPORT_ONLY_FILE=/dev/null
mkdir -p "$RUN_GOAL_STATE_DIR" 2>/dev/null && [ -w "$RUN_GOAL_STATE_DIR" ] || state_error

TX="$ROOT/t.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"run-goal"}}]}}' >"$TX"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Read",input:{file_path:"/repo/.claude/skills/write-changelog/SKILL.md"}}]}}' >>"$TX"

expect() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" = "$expected" ]; then PASS=$((PASS + 1)); else
    FAIL=$((FAIL + 1)); FAIL_DETAILS+=("$label: expected $expected, got $actual")
  fi
}
run() {
  jq -cn --arg s "$1" --arg p "$TX" '{hook_event_name:"Stop",session_id:$s,transcript_path:$p}' |
    env ${2:-X=1} bash "$SCRIPT" >"$ROOT/$1.out" 2>&1
  echo $?
}
has() { [ -f "$RUN_GOAL_STATE_DIR/$1" ] && echo 1 || echo 0; }

expect "no contract allows" 0 "$(run s0)"

touch "$RUN_GOAL_STATE_DIR/s1.contract.md"
expect "no retro blocks" 2 "$(run s1)"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: not updated, commit 1234567 later\n' >"$RUN_GOAL_STATE_DIR/s1.retro.md"
expect "run-goal 'not updated' still blocks" 2 "$(run s1)"
# A live retro (2026-10-16) wrote this for run-goal and the gate let it pass.
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: no new edit. Eval 11 (commit 1fcff84) already covers this exact scenario.\n' >"$RUN_GOAL_STATE_DIR/s1.retro.md"
expect "run-goal 'no new edit ... already covers' still blocks" 2 "$(run s1)"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: new eval, PR #130\n' >"$RUN_GOAL_STATE_DIR/s1.retro.md"
expect "every skill with evidence allows" 0 "$(run s1)"
# The goal may still be running after a retro passes (a mid-goal retro);
# the contract is the goal's record, so a Stop never deletes it.
expect "contract kept on success" 1 "$(has s1.contract.md)"
expect "counter removed on success" 0 "$(has s1.stopblocks)"
expect "retro kept for review" 1 "$(has s1.retro.md)"
expect "a later Stop with the same retro still allows" 0 "$(run s1)"
expect "contract still kept after a second passing Stop" 1 "$(has s1.contract.md)"
# Issue #1991: negative wording can describe the case the update covers.
touch "$RUN_GOAL_STATE_DIR/description.contract.md"
for update in 'PR #1890 adds the case where a judge did not report' \
  'https://github.com/example/project/pull/1890 handles skipped checks' \
  'commit 1fcff84 prevents duplicate reports'; do
  printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: %s\n' "$update" >"$RUN_GOAL_STATE_DIR/description.retro.md"
  expect "allow update: $update" 0 "$(run description)"
done
touch "$RUN_GOAL_STATE_DIR/skipped.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: did not update, PR #1890 already covers it\n' >"$RUN_GOAL_STATE_DIR/skipped.retro.md"
expect "a skipped update citing an earlier PR blocks" 2 "$(run skipped)"
touch "$RUN_GOAL_STATE_DIR/issueurl.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: new eval, https://github.com/example/project/issues/123\n' >"$RUN_GOAL_STATE_DIR/issueurl.retro.md"
expect "numeric issue URL allows" 0 "$(run issueurl)"
touch "$RUN_GOAL_STATE_DIR/issuemarkdown.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: new eval, [follow-up](https://github.com/example/project/issues/123)\n' >"$RUN_GOAL_STATE_DIR/issuemarkdown.retro.md"
expect "Markdown numeric issue URL allows" 0 "$(run issuemarkdown)"
touch "$RUN_GOAL_STATE_DIR/issuebad.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: new eval, https://github.com/example/project/issues/\n' >"$RUN_GOAL_STATE_DIR/issuebad.retro.md"
expect "issue URL without number blocks" 2 "$(run issuebad)"
touch "$RUN_GOAL_STATE_DIR/issuenegated.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: no new edit, https://github.com/example/project/issues/123\n' >"$RUN_GOAL_STATE_DIR/issuenegated.retro.md"
expect "negated update with issue URL blocks" 2 "$(run issuenegated)"
touch "$RUN_GOAL_STATE_DIR/taskbare.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: task retro-run-goal-eval\n' >"$RUN_GOAL_STATE_DIR/taskbare.retro.md"
expect "a bare task id blocks: try the write first" 2 "$(run taskbare)"
touch "$RUN_GOAL_STATE_DIR/taskfailed.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: task retro-run-goal-eval, write failed: Operation not permitted\n' >"$RUN_GOAL_STATE_DIR/taskfailed.retro.md"
expect "a task with the failed write's error allows" 0 "$(run taskfailed)"
touch "$RUN_GOAL_STATE_DIR/taskdated.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: task retro-run-goal-20261106\n' >"$RUN_GOAL_STATE_DIR/taskdated.retro.md"
expect "a bare task id with a date still blocks" 2 "$(run taskdated)"
touch "$RUN_GOAL_STATE_DIR/taskhash.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: task #12\n' >"$RUN_GOAL_STATE_DIR/taskhash.retro.md"
expect "a bare task number still blocks" 2 "$(run taskhash)"
touch "$RUN_GOAL_STATE_DIR/taskdidnot.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: task retro-x, Write failed: sandbox did not allow the write\n' >"$RUN_GOAL_STATE_DIR/taskdidnot.retro.md"
expect "an error text with 'did not' still allows" 0 "$(run taskdidnot)"
msg="$(cat "$ROOT/taskdated.out")"
case "$msg" in *"task <id>, write failed: <error>"*) ok=0 ;; *) ok=1 ;; esac
expect "the block message shows the task form" 0 "$ok"
case "$msg" in *"Start with - run-goal:"*) ok=0 ;; *) ok=1 ;; esac
expect "a bare task points to the skill that needs evidence" 0 "$ok"
touch "$RUN_GOAL_STATE_DIR/taskprose.contract.md"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: added the task step, commit 1fcff84\n' >"$RUN_GOAL_STATE_DIR/taskprose.retro.md"
expect "prose about a task with a commit allows" 0 "$(run taskprose)"
touch "$RUN_GOAL_STATE_DIR/guard.contract.md"
refusal() {
  printf -- '- write-changelog: fixed, commit 4a0ac04\n- run-goal: task %s, write not attempted: %s\n' "$1" "$2" >"$RUN_GOAL_STATE_DIR/guard.retro.md"
  run guard
}
expect "rule without issue link blocks" 2 "$(refusal abc 'owner prohibits writes')"
expect "empty rule blocks" 2 "$(refusal https://github.com/example/project/issues/42 '')"
expect "issue and refusal allow without trying the write" 0 "$(refusal https://github.com/example/project/issues/42 'owner prohibits writes')"

# Work goes on and uses a new skill: the gate must still see it.
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"code-review"}}]}}' >>"$TX"
expect "a skill used after the retro blocks again" 2 "$(run s1)"
printf -- '- code-review: Step 6a test, PR #171\n' >>"$RUN_GOAL_STATE_DIR/s1.retro.md"
expect "listing the new skill allows again" 0 "$(run s1)"

touch "$RUN_GOAL_STATE_DIR/s2.contract.md"
printf -- '- run-goal: task run-goal-eval-123, write failed: read-only file system\n' >"$RUN_GOAL_STATE_DIR/s2.retro.md"
expect "skill read via SKILL.md must be listed" 2 "$(run s2)"
expect "unchanged missing skill allows" 0 "$(run s2)"
printf 'Updated scope\n' >>"$RUN_GOAL_STATE_DIR/s2.contract.md"
expect "changed contract gets a fresh reminder" 2 "$(run s2)"
expect "same contract allows again" 0 "$(run s2)"
expect "contract kept after giving up" 1 "$(has s2.contract.md)"
expect "stays given up on the next Stop" 0 "$(run s2)"

# Issue #305: a goal that waits on background workers ends turns mid-goal.
# The retro belongs at the end, so the hook must not block while a launched
# background task has no completion notification yet.
TX_SAVE="$TX"
TX="$ROOT/bg.jsonl"
cp "$TX_SAVE" "$TX"
touch "$RUN_GOAL_STATE_DIR/s4.contract.md"
bg_launch() { # id, result text, tool, background
  jq -cn --arg i "$1" --arg tool "${3:-Agent}" --argjson bg "${4:-false}" \
    '{type:"assistant",message:{content:[{type:"tool_use",id:$i,name:$tool,input:{prompt:"w",run_in_background:$bg}}]}}' >>"$TX"
  jq -cn --arg i "$1" --arg t "$2" '{type:"user",message:{content:[{type:"tool_result",tool_use_id:$i,content:[{type:"text",text:$t}]}]}}' >>"$TX"
}
bg_done() {
  jq -cn --arg i "$1" '{type:"user",message:{content:("<task-notification>\n<task-id>x</task-id>\n<tool-use-id>" + $i + "</tool-use-id>\n<status>completed</status>")}}' >>"$TX"
}
bg_launch toolu_a "Async agent launched successfully."
bg_launch toolu_b "Async agent launched successfully." Task
bg_launch toolu_c "Command running in background with ID: b1. Output is being written to: /x" Bash true
expect "three running workers: no retro demanded" 0 "$(run s4)"
expect "waiting does not count as a block" 0 "$(has s4.stopblocks)"
bg_done toolu_a
bg_done toolu_b
expect "one worker still running allows" 0 "$(run s4)"
bg_done toolu_c
expect "all workers done: retro demanded again" 2 "$(run s4)"
touch "$RUN_GOAL_STATE_DIR/quoted_bash.contract.md"
bg_launch toolu_quote "The source quotes Async agent launched successfully." Bash
expect "a Bash result that quotes a launch still requires the retro" 2 "$(run quoted_bash)"
bg_done toolu_quote
touch "$RUN_GOAL_STATE_DIR/false_bash.contract.md"
bg_launch toolu_false "Command running in background with ID: quoted" Bash
expect "launch-like Bash output without a background request requires the retro" 2 "$(run false_bash)"
# Issue 1563: current hosts write the notice as an `attachment` row or a
# `queue-operation` row, not a `user` row.
touch "$RUN_GOAL_STATE_DIR/attach.contract.md"
bg_launch toolu_att "Async agent launched successfully."
expect "a running launch allows (attachment case)" 0 "$(run attach)"
jq -cn '{type:"attachment",attachment:{type:"queued_command",commandMode:"task-notification",prompt:"<task-notification>\n<task-id>x</task-id>\n<tool-use-id>toolu_att</tool-use-id>\n<status>completed</status>\n</task-notification>"}}' >>"$TX"
expect "an attachment-row notice finishes the launch: retro demanded" 2 "$(run attach)"
touch "$RUN_GOAL_STATE_DIR/queue.contract.md"
bg_launch toolu_q "Command running in background with ID: b9. Output is being written to: /x" Bash true
expect "a running launch allows (queue case)" 0 "$(run queue)"
jq -cn '{type:"user",message:{content:[{type:"tool_result",tool_use_id:"toolu_other",content:"<task-notification><tool-use-id>toolu_q</tool-use-id>"}]}}' >>"$TX"
expect "a quoted notice inside a tool result does not finish the launch" 0 "$(run queue)"
jq -cn '{type:"queue-operation",operation:"enqueue",content:"<task-notification>\n<tool-use-id>toolu_q</tool-use-id>\n</task-notification>"}' >>"$TX"
expect "a queue-operation notice finishes the launch: retro demanded" 2 "$(run queue)"
touch "$RUN_GOAL_STATE_DIR/status.contract.md"
bg_launch toolu_st "Command running in background with ID: bst1. Output is being written to: /x" Bash true
jq -cn '{type:"attachment",attachment:{type:"task_status",taskId:"bst1",status:"running"}}' >>"$TX"
expect "a task_status row that says running keeps the launch running" 0 "$(run status)"
jq -cn '{type:"attachment",attachment:{type:"task_status",taskId:"bst1",status:"completed"}}' >>"$TX"
expect "a newer task_status row that says completed finishes it: retro demanded" 2 "$(run status)"
TX="$TX_SAVE"

# Clock goals have a numeric deadline in the session contract. The draft
# marker alone must never waive the final retro after that deadline.
clock_now="$(date +%s)"
printf 'Clock wrap-up epoch: %s\n' "$((clock_now + 3600))" >"$RUN_GOAL_STATE_DIR/clock.contract.md"
printf 'Goal result: in progress (clock goal, wrap-up at 17:00)\n' >"$RUN_GOAL_STATE_DIR/clock.retro.md"
expect "future clock goal draft allows" 0 "$(run clock)"
expect "future clock wait does not count as block" 0 "$(has clock.stopblocks)"
printf 'Clock wrap-up epoch: %s\n' "$((clock_now - 1))" >"$RUN_GOAL_STATE_DIR/clock.contract.md"
expect "expired clock goal requires final retro" 2 "$(run clock)"
printf 'Clock wrap-up epoch: malformed\n' >"$RUN_GOAL_STATE_DIR/badclock.contract.md"
cp "$RUN_GOAL_STATE_DIR/clock.retro.md" "$RUN_GOAL_STATE_DIR/badclock.retro.md"
expect "malformed clock deadline requires final retro" 2 "$(run badclock)"
touch "$RUN_GOAL_STATE_DIR/noclock.contract.md"
cp "$RUN_GOAL_STATE_DIR/clock.retro.md" "$RUN_GOAL_STATE_DIR/noclock.retro.md"
expect "draft marker without deadline requires final retro" 2 "$(run noclock)"
printf 'Clock wrap-up epoch: %s\n' "$((clock_now + 3600))" >"$RUN_GOAL_STATE_DIR/nodraft.contract.md"
expect "deadline without draft still requires retro" 2 "$(run nodraft)"

touch "$RUN_GOAL_STATE_DIR/s3.contract.md"
expect "bypass allows" 0 "$(run s3 HOOK_BYPASS_GOAL_RETRO_BEFORE_STOP=1)"
expect "unsafe session id allows" 0 "$(run '../x')"

touch "$RUN_GOAL_STATE_DIR/taskskill.contract.md"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"task-command-center"}}]}}' >>"$TX"
printf -- '- write-changelog: fixed, commit 4a0ac04\n- code-review: PR #171\n- run-goal: new eval, PR #130\n- task-command-center: shipped, PR #812\n' >"$RUN_GOAL_STATE_DIR/taskskill.retro.md"
expect "a skill named with 'task' and a PR allows" 0 "$(run taskskill)"
# Host-served skills (task retro-host-served-skills): a skill the host app
# serves (for example artifact-design) has no source on this Mac, so no
# update is possible. "<skill>: host-served, no source" passes only when no
# local SKILL.md for it exists; an owned skill with that line still blocks.
TX_SAVE="$TX"
TX="$ROOT/host.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"artifact-design"}}]}}' >"$TX"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"owned-skill"}}]}}' >>"$TX"
HOSTHOME="$ROOT/hosthome"
mkdir -p "$HOSTHOME/.codex/skills/owned-skill"
touch "$HOSTHOME/.codex/skills/owned-skill/SKILL.md"
touch "$RUN_GOAL_STATE_DIR/host1.contract.md"
printf -- '- run-goal: new eval, PR #130\n- artifact-design: host-served, no source\n- owned-skill: new eval, PR #131\n' >"$RUN_GOAL_STATE_DIR/host1.retro.md"
expect "host-served skill with no local SKILL.md allows on the first Stop" 0 "$(run host1 HOME=$HOSTHOME)"
expect "host-served pass leaves no block counter" 0 "$(has host1.stopblocks)"
touch "$RUN_GOAL_STATE_DIR/host2.contract.md"
printf -- '- run-goal: new eval, PR #130\n- artifact-design: host-served, no source\n- owned-skill: host-served, no source\n' >"$RUN_GOAL_STATE_DIR/host2.retro.md"
expect "host-served claim for a skill with a local SKILL.md blocks" 2 "$(run host2 HOME=$HOSTHOME)"
mkdir -p "$HOSTHOME/.claude/plugins/cache/mkt/plug/1.0/skills/artifact-design"
touch "$HOSTHOME/.claude/plugins/cache/mkt/plug/1.0/skills/artifact-design/SKILL.md"
touch "$RUN_GOAL_STATE_DIR/host3.contract.md"
cp "$RUN_GOAL_STATE_DIR/host1.retro.md" "$RUN_GOAL_STATE_DIR/host3.retro.md"
expect "host-served claim blocks when a plugin ships the SKILL.md" 2 "$(run host3 HOME=$HOSTHOME)"
rm -rf "$HOSTHOME/.claude/plugins"
mkdir -p "$ROOT/proj/.claude/skills/artifact-design"
touch "$ROOT/proj/.claude/skills/artifact-design/SKILL.md"
touch "$RUN_GOAL_STATE_DIR/host4.contract.md"
cp "$RUN_GOAL_STATE_DIR/host1.retro.md" "$RUN_GOAL_STATE_DIR/host4.retro.md"
code=$(jq -cn --arg p "$TX" --arg c "$ROOT/proj" '{hook_event_name:"Stop",session_id:"host4",transcript_path:$p,cwd:$c}' |
  env HOME="$HOSTHOME" bash "$SCRIPT" >/dev/null 2>&1; echo $?)
expect "host-served claim blocks when the project has the SKILL.md" 2 "$code"
mkdir -p "$ROOT/only"
touch "$RUN_GOAL_STATE_DIR/host5.contract.md"
cp "$RUN_GOAL_STATE_DIR/host2.retro.md" "$RUN_GOAL_STATE_DIR/host5.retro.md"
expect "RUN_GOAL_SKILL_DIRS replaces the default folders" 0 "$(run host5 "HOME=$HOSTHOME RUN_GOAL_SKILL_DIRS=$ROOT/only")"
touch "$RUN_GOAL_STATE_DIR/host6.contract.md"
printf -- '- run-goal: new eval, PR #130\n- artifact-design: used it\n- owned-skill: new eval, PR #131\n' >"$RUN_GOAL_STATE_DIR/host6.retro.md"
expect "a host-served skill without the host-served line still blocks" 2 "$(run host6 HOME=$HOSTHOME)"
# An owned slash command (commands/<name>.md, for example ship-it) is a local
# source too: a host-served line for it must block.
TX="$ROOT/hostcmd.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"cmd-only"}}]}}' >"$TX"
mkdir -p "$HOSTHOME/.claude/commands"
touch "$HOSTHOME/.claude/commands/cmd-only.md"
touch "$RUN_GOAL_STATE_DIR/host7.contract.md"
printf -- '- run-goal: new eval, PR #130\n- cmd-only: host-served, no source\n' >"$RUN_GOAL_STATE_DIR/host7.retro.md"
expect "host-served claim blocks for a skill with only a commands/<name>.md" 2 "$(run host7 HOME=$HOSTHOME)"
rm -rf "$HOSTHOME/.claude/commands"
mkdir -p "$HOSTHOME/.claude/plugins/cache/mkt/plug/1.0/commands"
touch "$HOSTHOME/.claude/plugins/cache/mkt/plug/1.0/commands/cmd-only.md"
touch "$RUN_GOAL_STATE_DIR/host8.contract.md"
cp "$RUN_GOAL_STATE_DIR/host7.retro.md" "$RUN_GOAL_STATE_DIR/host8.retro.md"
expect "host-served claim blocks when a plugin ships commands/<name>.md" 2 "$(run host8 HOME=$HOSTHOME)"
rm -rf "$HOSTHOME/.claude/plugins"
# A skill counted from a Read of an existing SKILL.md has a source on disk,
# even outside the searched folders: a host-served line for it must block.
TX="$ROOT/hostread.jsonl"
mkdir -p "$ROOT/elsewhere/skills/x"
touch "$ROOT/elsewhere/skills/x/SKILL.md"
jq -cn --arg f "$ROOT/elsewhere/skills/x/SKILL.md" '{type:"assistant",message:{content:[{type:"tool_use",name:"Read",input:{file_path:$f}}]}}' >"$TX"
touch "$RUN_GOAL_STATE_DIR/host9.contract.md"
printf -- '- run-goal: new eval, PR #130\n- x: host-served, no source\n' >"$RUN_GOAL_STATE_DIR/host9.retro.md"
expect "host-served claim blocks for a skill read from an existing SKILL.md" 2 "$(run host9 HOME=$HOSTHOME)"
# Nested slash commands (commands/<sub>/<name>.md) are sources too: a Skill
# call to "team:deploy" counts as "deploy" and must not pass as host-served.
TX="$ROOT/hostnested.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"team:deploy"}}]}}' >"$TX"
mkdir -p "$HOSTHOME/.claude/commands/team"
touch "$HOSTHOME/.claude/commands/team/deploy.md"
touch "$RUN_GOAL_STATE_DIR/host10.contract.md"
printf -- '- run-goal: new eval, PR #130\n- deploy: host-served, no source\n' >"$RUN_GOAL_STATE_DIR/host10.retro.md"
expect "host-served claim blocks for a nested ~/.claude/commands/<sub>/<name>.md" 2 "$(run host10 HOME=$HOSTHOME)"
rm -rf "$HOSTHOME/.claude/commands"
mkdir -p "$ROOT/proj2/.claude/commands/team"
touch "$ROOT/proj2/.claude/commands/team/deploy.md"
touch "$RUN_GOAL_STATE_DIR/host11.contract.md"
cp "$RUN_GOAL_STATE_DIR/host10.retro.md" "$RUN_GOAL_STATE_DIR/host11.retro.md"
code=$(jq -cn --arg p "$TX" --arg c "$ROOT/proj2" '{hook_event_name:"Stop",session_id:"host11",transcript_path:$p,cwd:$c}' |
  env HOME="$HOSTHOME" bash "$SCRIPT" >/dev/null 2>&1; echo $?)
expect "host-served claim blocks for a nested project .claude/commands/<sub>/<name>.md" 2 "$code"
# A symlinked plugin folder is followed; a symlink loop does not hang the hook.
TX="$ROOT/hostlink.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"local:lk"}}]}}' >"$TX"
mkdir -p "$ROOT/outside/p/skills/lk" "$HOSTHOME/.claude/plugins/marketplaces"
touch "$ROOT/outside/p/skills/lk/SKILL.md"
ln -s "$ROOT/outside" "$HOSTHOME/.claude/plugins/marketplaces/local"
ln -s "$ROOT/outside" "$ROOT/outside/p/loop"
touch "$RUN_GOAL_STATE_DIR/host12.contract.md"
printf -- '- run-goal: new eval, PR #130\n- lk: host-served, no source\n' >"$RUN_GOAL_STATE_DIR/host12.retro.md"
expect "host-served claim blocks when a symlinked plugin folder ships the SKILL.md" 2 "$(run host12 HOME=$HOSTHOME)"
rm -rf "$HOSTHOME/.claude/plugins"
TX="$TX_SAVE"

# Issue 1626: a met goal may close with zero skill edits, and a low-severity
# learning waits in the weekly batch file instead of its own commit.
CLOSE_OK='Accomplished: Fixed parser\nWhy useful: Saves time\nNext task: Run checks\n'
TX_SAVE="$TX"
TX="$ROOT/met.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"run-goal"}}]}}' >"$TX"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"write-changelog"}}]}}' >>"$TX"
touch "$RUN_GOAL_STATE_DIR/met1.contract.md"
printf -- '%b' "- write-changelog: goal met, no edit\n- run-goal: goal met, no edit\nGoal result: met (3/3 met)\n${CLOSE_OK}" >"$RUN_GOAL_STATE_DIR/met1.retro.md"
expect "met goal with 'goal met, no edit' for every skill allows" 0 "$(run met1)"
printf -- '%b' "- write-changelog: goal met, no edit\n- run-goal: goal met, no edit\n**Goal result:** Met (3/3)\n${CLOSE_OK}" >"$RUN_GOAL_STATE_DIR/met1.retro.md"
expect "bold Met Goal result counts as met" 0 "$(run met1)"
touch "$RUN_GOAL_STATE_DIR/met2.contract.md"
printf -- '%b' "- write-changelog: goal met, no edit\n- run-goal: goal met, no edit\nGoal result: partly met (2/3, 1 task filed: #9)\n${CLOSE_OK}" >"$RUN_GOAL_STATE_DIR/met2.retro.md"
expect "partly met goal still needs an update per skill" 2 "$(run met2)"
touch "$RUN_GOAL_STATE_DIR/met3.contract.md"
printf -- '%b' "- write-changelog: goal met, no edit\n- run-goal: goal met, no edit\nGoal result: in progress (waiting on CI)\n" >"$RUN_GOAL_STATE_DIR/met3.retro.md"
expect "'goal met, no edit' before a met Goal result blocks" 2 "$(run met3)"
touch "$RUN_GOAL_STATE_DIR/met4.contract.md"
printf -- '%b' "- write-changelog: goal met, no edit\nGoal result: met\n${CLOSE_OK}" >"$RUN_GOAL_STATE_DIR/met4.retro.md"
expect "met goal still lists every skill used (run-goal missing blocks)" 2 "$(run met4)"
BATCH="$RUN_GOAL_STATE_DIR/retro-batch.md"
rm -f "$BATCH"
touch "$RUN_GOAL_STATE_DIR/batch1.contract.md"
printf -- '%b' "- write-changelog: fixed, commit 4a0ac04\n- run-goal: weekly batch\n" >"$RUN_GOAL_STATE_DIR/batch1.retro.md"
expect "weekly batch without a batch entry blocks" 2 "$(run batch1)"
printf -- '- 2026-12-12 write-changelog: add an eval for X\n' >"$BATCH"
expect "weekly batch with only another skill's entry blocks" 2 "$(run batch1)"
printf -- '- 2026-12-12 run-goal: add an eval for the met-goal close (agentbrew skill-plugins/workflow/run-goal)\n' >>"$BATCH"
expect "weekly batch with the skill's batch entry allows" 0 "$(run batch1)"
touch "$RUN_GOAL_STATE_DIR/batch2.contract.md"
printf -- '%b' "- write-changelog: fixed, commit 4a0ac04\n- run-goal: weekly batch\nGoal result: blocked (needs a token)\n${CLOSE_OK}" >"$RUN_GOAL_STATE_DIR/batch2.retro.md"
expect "weekly batch also counts on a goal that is not met" 0 "$(run batch2)"
rm -f "$BATCH"
touch "$RUN_GOAL_STATE_DIR/met5.contract.md"
printf -- '%b' "- write-changelog: goal met, no edit\n- run-goal: goal met, no edit\nGoal result: met\n" >"$RUN_GOAL_STATE_DIR/met5.retro.md"
out="$(jq -cn --arg s met5 --arg p "$TX" '{hook_event_name:"Stop",session_id:$s,transcript_path:$p}' | bash "$SCRIPT" 2>&1)"
case "$out" in *"closeout is missing"*) r=1 ;; *) r=0 ;; esac
expect "met goal with no edits still needs the closeout" 1 "$r"
touch "$RUN_GOAL_STATE_DIR/met6.contract.md"
out="$(jq -cn --arg s met6 --arg p "$TX" '{hook_event_name:"Stop",session_id:$s,transcript_path:$p}' | bash "$SCRIPT" 2>&1)"
case "$out" in *"goal met, no edit"*"weekly batch"*) r=1 ;; *) r=0 ;; esac
expect "block message names both no-edit routes" 1 "$r"
TX="$TX_SAVE"

# Closeout: a finished goal (a final Goal result) also needs Accomplished:,
# Why useful: and Next task: lines; a mid-goal "in progress" retro does not.
SKILLS_OK='- write-changelog: fixed, commit 4a0ac04\n- run-goal: new eval, PR #130\n'
TX_SAVE="$TX"
TX="$ROOT/closeout.jsonl"
jq -cn '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:"run-goal"}}]}}' >"$TX"
touch "$RUN_GOAL_STATE_DIR/latest.contract.md"
latest() {
  rm -f "$RUN_GOAL_STATE_DIR/latest.stopblocks" # Each input tests its first Stop.
  printf '%b' "${SKILLS_OK}Goal result: met\nAccomplished: Fixed the parser\nWhy useful: Stops false blocks\nNext task: Check the release\nGoal result: met\n$1\n" >"$RUN_GOAL_STATE_DIR/latest.retro.md"
  run latest
}
for useful in 'Nothing slips through any more, so the work is safe.' 'None of the old alerts fires any more' 'Pending checks now finish faster'; do
  expect "accept a sentence starting with ${useful%% *}" 0 "$(latest "Accomplished: Fixed parser\nWhy useful: $useful\nNext task: Run checks")"
done
for marks in '- -' 'fixed -' '- 42'; do
  expect "marks are not words: $marks" 2 "$(latest "Accomplished: $marks\nWhy useful: Saves time\nNext task: Run checks")"
done
expect "digits count in words" 0 "$(latest 'Accomplished: Fixed #42\nWhy useful: Saves time\nNext task: Run checks')"
for weak in 'nothing so far' 'pending for now' 'none yet' 'TBD later' 'n/a - none' 'none, because'; do
  expect "reject $weak in newest section" 2 "$(latest "Accomplished: Fixed the parser\nWhy useful: Saves review time\nNext task: $weak")"
  check_label=0
  grep -q 'Still missing: Next task:' "$ROOT/latest.out" && check_label=1
  expect "name Next task for $weak" 1 "$check_label"
done
expect "short accomplishment blocks" 2 "$(latest 'Accomplished: x\nWhy useful: Saves review time\nNext task: Run checks')"
expect "older fields cannot fill a new result" 2 "$(latest '')"
expect "a value on the next line is missing" 2 "$(latest 'Accomplished:\nFixed parser\nWhy useful: Saves time\nNext task: Run checks')"
expect "a newer in-progress result needs no fields" 0 "$(latest 'Goal result: in progress')"
expect "lowercase labels and explained none pass" 0 "$(latest 'accomplished: Fixed parser\nwhy useful: Saves time\nnext task: none, because all checks passed')"
touch "$RUN_GOAL_STATE_DIR/close1.contract.md"
printf -- '%b' "${SKILLS_OK}Goal result: met (3/3 met)\n" >"$RUN_GOAL_STATE_DIR/close1.retro.md"
expect "final Goal result without closeout blocks" 2 "$(run close1)"
out="$(cat "$ROOT/close1.out")"
case "$out" in *"Still missing: Accomplished: Why useful: Next task:"*) r=1 ;; *) r=0 ;; esac
expect "closeout block names every missing line" 1 "$r"
printf -- '%b' "${SKILLS_OK}Goal result: met (3/3 met)\nAccomplished: merged PR #9 that adds X\nWhy useful: the owner no longer does Y by hand\n" >"$RUN_GOAL_STATE_DIR/close1.retro.md"
out="$(jq -cn --arg p "$TX" '{hook_event_name:"Stop",session_id:"close1",transcript_path:$p}' | bash "$SCRIPT" 2>&1)"
case "$out" in *"missing: Next task:"*) r=1 ;; *) r=0 ;; esac
expect "closeout without Next task blocks and names only it" 1 "$r"
case "$out" in *"Replace the first Next task:"*) r=1 ;; *) r=0 ;; esac
expect "closeout explains how to fix the first matching field" 1 "$r"
printf 'Next task: TBD\nNext task: follow up\n' >>"$RUN_GOAL_STATE_DIR/close1.retro.md"
rm -f "$RUN_GOAL_STATE_DIR/close1.stopblocks"
expect "an appended field cannot hide an earlier placeholder" 2 "$(run close1)"
rm -f "$RUN_GOAL_STATE_DIR/close1.stopblocks"
printf -- '%b' "${SKILLS_OK}Goal result: met (3/3 met)\n**Accomplished**: merged PR #9 that adds X\n- **Why useful:** the owner no longer does Y by hand\nNext task: Z, because it unblocks W\n" >"$RUN_GOAL_STATE_DIR/close1.retro.md"
expect "closeout with bold labels and list markers allows" 0 "$(run close1)"
for placeholder in "<the next task>" "pending" "TBD" "none" "nothing." "N/A" "-" "—" "–" "--"; do
  touch "$RUN_GOAL_STATE_DIR/close2.contract.md"; rm -f "$RUN_GOAL_STATE_DIR/close2.stopblocks"
  printf -- '%bNext task: %s\n' "${SKILLS_OK}Goal result: partly met (2/3)\nAccomplished: Fixed parser\nWhy useful: Saves time\n" "$placeholder" >"$RUN_GOAL_STATE_DIR/close2.retro.md"
  expect "placeholder Next task '$placeholder' blocks" 2 "$(run close2)"
done
touch "$RUN_GOAL_STATE_DIR/close3.contract.md"
printf -- '%b' "${SKILLS_OK}Goal result: in progress (waiting on CI)\n" >"$RUN_GOAL_STATE_DIR/close3.retro.md"
expect "in-progress retro needs no closeout" 0 "$(run close3)"
for variant in '**Goal result:** In progress (x)' 'Goal result: **in progress**' 'goal result: IN PROGRESS'; do
  touch "$RUN_GOAL_STATE_DIR/close7.contract.md"; rm -f "$RUN_GOAL_STATE_DIR/close7.stopblocks"
  printf -- '%b%s\n' "${SKILLS_OK}" "$variant" >"$RUN_GOAL_STATE_DIR/close7.retro.md"
  expect "in-progress variant '$variant' needs no closeout" 0 "$(run close7)"
done
touch "$RUN_GOAL_STATE_DIR/close8.contract.md"; rm -f "$RUN_GOAL_STATE_DIR/close8.stopblocks"
printf -- '%b' "${SKILLS_OK}**Goal result:** Met (3/3)\n" >"$RUN_GOAL_STATE_DIR/close8.retro.md"
expect "bold final Goal result without closeout blocks" 2 "$(run close8)"
for body in 'Accomplished:\nWhy useful: Saves time\nNext task: Run checks' 'Accomplished: Fixed parser\nWhy useful: n/a\nNext task: Run checks' 'Accomplished: TBD\nWhy useful: Saves time\nNext task: Run checks' 'Accomplished: Fixed parser\nWhy useful: Saves time\nNext tasks: C'; do
  touch "$RUN_GOAL_STATE_DIR/close9.contract.md"; rm -f "$RUN_GOAL_STATE_DIR/close9.stopblocks"
  printf -- '%bGoal result: met\n%b\n' "${SKILLS_OK}" "$body" >"$RUN_GOAL_STATE_DIR/close9.retro.md"
  expect "empty, placeholder or near-miss closeout line blocks ($body)" 2 "$(run close9)"
done
touch "$RUN_GOAL_STATE_DIR/close10.contract.md"; rm -f "$RUN_GOAL_STATE_DIR/close10.stopblocks"
printf -- 'Goal result: met\n' >"$RUN_GOAL_STATE_DIR/close10.retro.md"
out="$(jq -cn --arg p "$TX" '{hook_event_name:"Stop",session_id:"close10",transcript_path:$p}' | bash "$SCRIPT" 2>&1)"
case "$out" in *"closeout lines are missing too"*"Still missing:"*|*"Still missing:"*"closeout lines are missing too"*) r=1 ;; *) r=0 ;; esac
expect "skills and closeout both missing names both" 1 "$r"
touch "$RUN_GOAL_STATE_DIR/close11.contract.md"; rm -f "$RUN_GOAL_STATE_DIR/close11.stopblocks"
printf -- '%b' "${SKILLS_OK}Goal result: in progress (waiting on CI)\nGoal result: met\n" >"$RUN_GOAL_STATE_DIR/close11.retro.md"
expect "in progress then a final result still needs the closeout" 2 "$(run close11)"
rm -f "$RUN_GOAL_STATE_DIR/close11.stopblocks"
printf -- '%b' "${SKILLS_OK}Goal result: in progress (waiting on CI)\nGoal result: met\nAccomplished: Fixed parser\nWhy useful: Saves time\nNext task: Run checks\n" >"$RUN_GOAL_STATE_DIR/close11.retro.md"
expect "in progress then a final result with closeout allows" 0 "$(run close11)"
touch "$RUN_GOAL_STATE_DIR/close4.contract.md"
printf -- '%b' "${SKILLS_OK}" >"$RUN_GOAL_STATE_DIR/close4.retro.md"
expect "retro with no Goal result line needs no closeout yet" 0 "$(run close4)"
touch "$RUN_GOAL_STATE_DIR/close5.contract.md"
printf -- '%b' "${SKILLS_OK}Goal result: blocked (needs a token)\nAccomplished: Fixed parser\nWhy useful: Saves time\nNext task: Run checks\n" >"$RUN_GOAL_STATE_DIR/close5.retro.md"
expect "blocked goal with full closeout allows" 0 "$(run close5)"
touch "$RUN_GOAL_STATE_DIR/close6.contract.md"
for _ in 1 2 3; do run close6 >/dev/null; done
printf -- '%b' "${SKILLS_OK}Goal result: met\n" >"$RUN_GOAL_STATE_DIR/close6.retro.md"
expect "changed retro now needs closeout" 2 "$(run close6)"
expect "unchanged closeout allows" 0 "$(run close6)"
TX="$TX_SAVE"

# Issue #2120: the host ends a native goal with a goal_status row (met or
# failed). Skills first used after that row belong to follow-up turns.
TX_SAVE="$TX"
skill_row() { jq -cn --arg s "$2" '{type:"assistant",message:{content:[{type:"tool_use",name:"Skill",input:{skill:$s}}]}}' >>"$1"; }
goal_row() {
  jq -cn --arg a "$2" --arg source "${3:-local}" '
    ("<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n            <command-args>" + $a + "</command-args>") as $content
    | if ($a | gsub("^\\s+|\\s+$"; "") | ascii_downcase) == "clear" then
        {type:"system",subtype:"local_command",content:$content}
      else {type:"user",rowSource:$source,message:{role:"user",content:$content}} end' >>"$1"
}
status_row() { # transcript, met|failed|open
  jq -cn --arg k "$2" '{type:"attachment",attachment:({type:"goal_status",condition:"ship v2"}
    + (if $k == "met" then {met:true,reason:"done"} elif $k == "failed" then {met:false,failed:true,reason:"gave up"}
       else {met:false,sentinel:true} end))}' >>"$1"
}
ended_tx() { # name, end row kind; prints the transcript path
  local t="$ROOT/$1.jsonl"
  : >"$t"
  goal_row "$t" "ship v2"
  skill_row "$t" run-goal
  skill_row "$t" write-changelog
  status_row "$t" "$2"
  skill_row "$t" later-skill
  echo "$t"
}
END_OK='- write-changelog: fixed, commit 4a0ac04\n- run-goal: new eval, PR #130\nGoal result: met\nAccomplished: Fixed parser\nWhy useful: Saves time\nNext task: Run checks\n'
touch "$RUN_GOAL_STATE_DIR/gend.contract.md"
printf -- '%b' "$END_OK" >"$RUN_GOAL_STATE_DIR/gend.retro.md"
TX="$(ended_tx gend met)"
expect "a skill first used after a met goal_status row needs no retro line" 0 "$(run gend)"
touch "$RUN_GOAL_STATE_DIR/gfail.contract.md"
printf -- '%b' "$END_OK" >"$RUN_GOAL_STATE_DIR/gfail.retro.md"
TX="$(ended_tx gfail failed)"
expect "a skill first used after a failed goal_status row needs no retro line" 0 "$(run gfail)"
touch "$RUN_GOAL_STATE_DIR/gbefore.contract.md"
printf -- '%b' '- run-goal: new eval, PR #130\nGoal result: met\nAccomplished: Fixed parser\nWhy useful: Saves time\nNext task: Run checks\n' >"$RUN_GOAL_STATE_DIR/gbefore.retro.md"
TX="$(ended_tx gbefore met)"
expect "a skill used before the end row still needs its retro line" 2 "$(run gbefore)"
touch "$RUN_GOAL_STATE_DIR/gopen.contract.md"
printf -- '%b' "$END_OK" >"$RUN_GOAL_STATE_DIR/gopen.retro.md"
TX="$(ended_tx gopen open)"
expect "a goal_status row that is neither met nor failed does not end the goal" 2 "$(run gopen)"
touch "$RUN_GOAL_STATE_DIR/gnew.contract.md"
printf -- '%b' "$END_OK" >"$RUN_GOAL_STATE_DIR/gnew.retro.md"
TX="$(ended_tx gnew met)"
goal_row "$TX" $'\t ship v3 \n'
skill_row "$TX" newer-skill
expect "a new /goal with padded arguments gates skills again" 2 "$(run gnew)"
touch "$RUN_GOAL_STATE_DIR/gclear.contract.md"
printf -- '%b' "$END_OK" >"$RUN_GOAL_STATE_DIR/gclear.retro.md"
TX="$(ended_tx gclear met)"
goal_row "$TX" $'\t ClEaR \n'
expect "a padded /goal clear leaves the end row in effect" 0 "$(run gclear)"
goal_row "$TX" "pasted new goal" input
expect "pasted goal tags leave the end row in effect" 0 "$(run gclear)"
TX="$TX_SAVE"

# Issue #1992: only the label can supply evidence for a used skill.
TX="$ROOT/labels.jsonl"
skill_row "$TX" run-goal
skill_row "$TX" review
touch "$RUN_GOAL_STATE_DIR/labels.contract.md"
retro="$RUN_GOAL_STATE_DIR/labels.retro.md"
printf -- '- run-goal: PR #130\n- review-pr: PR #1891\n' >"$retro"
expect "review-pr cannot cover review" 2 "$(run labels)"
printf -- '- run-goal: added review: PR #130\n' >"$retro"
expect "a mention in another update cannot cover review" 2 "$(run labels)"
printf -- '- review: PR #1891' >>"$retro"
expect "an exact review entry allows" 0 "$(run labels)"
printf -- 'run-goal: PR #130\n* `review`: PR #1891\n' >"$retro"
expect "plain and Markdown skill labels allow" 0 "$(run labels)"

TX="$ROOT/implicit.jsonl"
skill_row "$TX" run-goal-helper
touch "$RUN_GOAL_STATE_DIR/implicit.contract.md"
printf -- '- run-goal-helper: PR #130\n' >"$RUN_GOAL_STATE_DIR/implicit.retro.md"
expect "run-goal-helper cannot replace the required run-goal" 2 "$(run implicit)"
TX="$TX_SAVE"

# Issue 2695: after one reminder the person sees why the chat may stop.
touch "$RUN_GOAL_STATE_DIR/limit.contract.md"
expect "limit: first Stop blocks" 2 "$(run limit)"
limit_out="$(jq -cn --arg p "$TX" '{hook_event_name:"Stop",session_id:"limit",transcript_path:$p}' | bash "$SCRIPT" 2>/dev/null)"
expect "limit: Stop 2 allows" 0 "$?"
expect "limit: Stop 2 warns the person" true "$(jq -r '.systemMessage | test("Stop limit reached")' <<<"$limit_out")"

# Changing progress alone must never keep an incomplete goal open forever.
TX="$ROOT/churn.jsonl"
skill_row "$TX" run-goal
touch "$RUN_GOAL_STATE_DIR/churn.contract.md"
for turn in 1 2 3 4 5; do
  printf 'Progress: %s\n' "$turn" >"$RUN_GOAL_STATE_DIR/churn.retro.md"
  if [ "$turn" -le 3 ]; then
    expect "changed retro blocks on Stop $turn" 2 "$(run churn)"
  else
    expect "changed retro allows on Stop $turn" 0 "$(run churn)"
    expect "Stop $turn warns at the cap" true "$(jq -r '.systemMessage | contains("Stop limit reached")' "$ROOT/churn.out")"
  fi
done
printf 'run-goal: PR #130\n' >"$RUN_GOAL_STATE_DIR/churn.retro.md"
expect "complete retro allows after the cap" 0 "$(run churn)"
expect "passing clears the count even at the cap" 0 "$(has churn.stopblocks)"
printf 'New work\n' >"$RUN_GOAL_STATE_DIR/churn.retro.md"
expect "new work after a pass gets a reminder" 2 "$(run churn)"

touch "$RUN_GOAL_STATE_DIR/legacy.contract.md"
printf '2\n' >"$RUN_GOAL_STATE_DIR/legacy.stopblocks"
printf 'Progress: pending\n' >"$RUN_GOAL_STATE_DIR/legacy.retro.md"
expect "old numeric counter has one block left" 2 "$(run legacy)"
printf 'Progress: changed\n' >"$RUN_GOAL_STATE_DIR/legacy.retro.md"
expect "old counter reaches the limit despite changed evidence" 0 "$(run legacy)"
expect "upgraded counter warns at the cap" true "$(jq -r '.systemMessage | contains("Stop limit reached")' "$ROOT/legacy.out")"

# Issue 1441: the goal repo forbids work outside its folder, so the retro
# writes a task in that repo's TASKS.md. The first Stop must pass.
TX="$ROOT/repo-rule.jsonl"
skill_row "$TX" run-goal
REPO="$ROOT/repo-rule"
mkdir -p "$REPO/sub" && git -C "$REPO" init -q
printf '# Tasks\n\n## P2\n\n- [ ] Update run-goal\n  - **ID**: update-run-goal\n' >"$REPO/TASKS.md"
run_in() {
  jq -cn --arg s "$1" --arg p "$TX" --arg c "$2" '{hook_event_name:"Stop",session_id:$s,transcript_path:$p,cwd:$c}' |
    bash "$SCRIPT" >"$ROOT/$1.out" 2>&1
  echo $?
}
rule_line() { printf -- '- run-goal: task %s, write not attempted: %s\n' "$1" "$2" >"$RUN_GOAL_STATE_DIR/$3.retro.md"; }
for name in repotask reposub repomissing repoprefix reponorule; do touch "$RUN_GOAL_STATE_DIR/$name.contract.md"; done
rule_line 'TASKS.md#update-run-goal' 'AGENTS.md forbids leaving this folder' repotask
expect "repo rule: a task in TASKS.md allows the first Stop" 0 "$(run_in repotask "$REPO")"
rule_line 'TASKS.md#update-run-goal' 'AGENTS.md forbids leaving this folder' reposub
expect "repo rule: a subfolder session reads the root TASKS.md" 0 "$(run_in reposub "$REPO/sub")"
rule_line 'TASKS.md#no-such-task' 'AGENTS.md forbids leaving this folder' repomissing
expect "repo rule: a task that TASKS.md does not hold blocks" 2 "$(run_in repomissing "$REPO")"
rule_line 'TASKS.md#update-run' 'AGENTS.md forbids leaving this folder' repoprefix
expect "repo rule: a part of a task id blocks" 2 "$(run_in repoprefix "$REPO")"
rule_line 'TASKS.md#update-run-goal' '' reponorule
expect "repo rule: a task line without the rule blocks" 2 "$(run_in reponorule "$REPO")"

echo "goal-retro-before-stop.test.sh: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  for detail in "${FAIL_DETAILS[@]}"; do echo "  FAIL: $detail"; done
  exit 1
fi
exit 0

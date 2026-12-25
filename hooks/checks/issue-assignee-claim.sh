#!/bin/bash
# agentbrew/hooks/checks/issue-assignee-claim.sh
#
# **Hook**: issue-assignee-claim
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: docs/task-backend-contract.md "Claim a task"
#
# `next-task` and `task-ops` ship from tasksmd/tasks.md and claim an issue with
# `gh issue edit <N> --add-assignee @me`. All agents share one login, so that
# does not stop a second session. This hook runs the task-claim skill's claim
# first and blocks the command when another session holds the issue.
# `--remove-assignee @me` releases the claim.
#
# **What stays silent**: repos whose task backend is not github-issues, other
# assignees, and machines without the task-claim skill (opt-in by installing it).
#
# **Bypass**: `HOOK_BYPASS_ISSUE_ASSIGNEE_CLAIM=1`
# **Configuration**: TASK_CLAIM_SKILL_DIR, the installed skill folder. Default:
#   `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/task-claim`.
# **Test**: `bash issue-assignee-claim.test.sh`

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="issue-assignee-claim"

if [ "${HOOK_BYPASS_ISSUE_ASSIGNEE_CLAIM:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_ISSUE_ASSIGNEE_CLAIM=1"
fi

INPUT="$(read_hook_stdin)"
case "$INPUT" in
  *-assignee*) ;;
  *) verdict_allow "$HOOK_ID" "no assignee change" ;;
esac

SCRIPT="${TASK_CLAIM_SKILL_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/task-claim}/scripts/task-claim.mjs"
if [ ! -f "$SCRIPT" ]; then
  verdict_allow "$HOOK_ID" "task-claim skill not installed"
fi

status=0
OUT="$(printf '%s' "$INPUT" | hook_python -B "$__HOOK_LIB_DIR/issue-assignee-claim.py" "$SCRIPT" 2>/dev/null)" || status=$?

case "$status" in
  0) verdict_allow "$HOOK_ID" "no claim needed, or already held" ;;
  10)
    log_decision "$HOOK_ID" "warn" "claimed the issue"
    hook_jq -cn --arg ctx "$OUT" '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $ctx}}'
    exit 0
    ;;
  12) verdict_block "$HOOK_ID" "$OUT" ;;
  *) verdict_bypass "$HOOK_ID" "claim check failed to run" ;;
esac

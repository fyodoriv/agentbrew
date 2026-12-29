#!/bin/bash
# agentbrew/hooks/checks/a-pr-is-not-ready.sh
#
# **Hook**: a-pr-is-not-ready
# **Event**: Stop
# **Verdict**: block
# **Source rule**: docs/hook-protocol.md "PR readiness lookup"
#
# When an agent's session included a `gh pr create` / `gh pr ready` /
# `gh pr merge` / `gh pr edit` invocation, block the Stop event until the PR is:
#   (a) ahead of base (not behind main)
#   (b) green on CI checks (or pending — never red without explicit acknowledgment)
#
# This catches the canonical "agent claims done, PR is red" failure
# mode. The agent has to either fix the CI failure or explicitly
# acknowledge it before the Stop is allowed.
#
# **What gets blocked**:
#   - Agent ran `gh pr create` 4 turns ago; current PR has 3 failing checks; agent tries to Stop → block
#   - Agent ran `gh pr ready 1234`; PR is behind main by 5 commits; tries to Stop → block
#
# **What does NOT get blocked**:
#   - Only read-only PR commands in this session — irrelevant
#   - PR has only pending checks (CI still running) — too early to judge
#   - Agent already said "CI failures are expected because X" in transcript — heuristic looks for "ack-red" markers
#
# **Bypass**: `HOOK_BYPASS_A_PR_IS_NOT_READY=1` for the rare case the
# heuristic misfires (very read-only sessions after a PR create).

set -euo pipefail

__HOOK_DIR="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || __HOOK_DIR=.
__HOOK_DIR="$(CDPATH='' cd -- "${__HOOK_DIR:-/}" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="a-pr-is-not-ready"

if [ "${HOOK_BYPASS_A_PR_IS_NOT_READY:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_A_PR_IS_NOT_READY=1"
fi
if [ -n "${MINSKY_PIPELINE:-}" ]; then
  verdict_bypass "$HOOK_ID" "MINSKY_PIPELINE=1 — orchestrator-owned PR check"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"

if [ "$HOOK_EVENT_NAME" != "Stop" ]; then
  verdict_bypass "$HOOK_ID" "not a Stop event"
fi

TRANSCRIPT_PATH="$(json_get "$INPUT" '.transcript_path')"
if [ -z "$TRANSCRIPT_PATH" ] || [ ! -f "$TRANSCRIPT_PATH" ]; then
  verdict_bypass "$HOOK_ID" "no transcript path (best-effort)"
fi

# Parse argument words without executing them. Quoted metadata is opaque;
# unsupported shell syntax clears the target instead of guessing its repo.
PR_TARGET=$(hook_python "$__HOOK_LIB_DIR/pr-command-target.py" "$TRANSCRIPT_PATH" 2>/dev/null || true)
if ! printf '%s' "$PR_TARGET" | hook_jq -e 'type == "object" and .unavailable == false' >/dev/null 2>&1; then
  verdict_warn "$HOOK_ID" "Couldn't resolve PR command arguments; verify the target and status before claiming done."
fi
PR_ACTIVITY=$(printf '%s' "$PR_TARGET" | hook_jq -r '.activity')
if [ "$PR_ACTIVITY" != "true" ]; then
  verdict_bypass "$HOOK_ID" "no gh pr create/ready/merge/edit in this session"
fi
PR_NUM=$(printf '%s' "$PR_TARGET" | hook_jq -r '.number // empty' 2>/dev/null || true)

if [ -z "$PR_NUM" ]; then
  # Couldn't extract PR number from transcript — best-effort warn
  verdict_warn "$HOOK_ID" "gh pr activity detected but couldn't extract PR number to verify status. Run \`gh pr checks <num>\` manually before claiming done."
fi

REPO=$(printf '%s' "$PR_TARGET" | hook_jq -r '.repo // empty' 2>/dev/null || true)

# Check PR status. Use a 5s timeout — gh API can stall and we don't want
# to freeze the Stop event. Default-allow on timeout (best-effort).
REPO_ARGS=()
if [ -n "$REPO" ]; then
  REPO_ARGS=(--repo "$REPO")
fi

# A Mac without coreutils has neither timeout nor gtimeout. There, perl's
# alarm survives exec and stops a stalled gh with SIGALRM (#2201).
run_limited() { # $1 = seconds, then the command
  if command -v timeout >/dev/null 2>&1; then
    timeout "$@"
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$@"
  else
    perl -e 'alarm shift; exec { $ARGV[0] } @ARGV or exit 127' "$@"
  fi
}

# bash 3.2 treats an empty "${REPO_ARGS[@]}" as unbound under `set -u`.
PR_INFO=$(run_limited 5 gh pr view "$PR_NUM" ${REPO_ARGS[@]+"${REPO_ARGS[@]}"} --json state,mergeable,mergeStateStatus,statusCheckRollup,headRefOid,baseRefName 2>/dev/null || echo "")

if [ -z "$PR_INFO" ]; then
  verdict_warn "$HOOK_ID" "Couldn't fetch PR #$PR_NUM status (gh timed out or unauthenticated). Run \`gh pr checks $PR_NUM\` manually before claiming done."
fi

# A merged or closed PR is finished: its merge state no longer matters
# (GitHub can report a merged PR as DIRTY).
PR_STATE=$(echo "$PR_INFO" | hook_jq -r '.state // ""' 2>/dev/null || echo "")
case "$PR_STATE" in
  MERGED|CLOSED) verdict_allow "$HOOK_ID" "PR #$PR_NUM is $PR_STATE" ;;
esac

# The limit counts per PR, problem and head commit: a push starts a new count.
CHAT="$(json_get "$INPUT" '.session_id')"
HEAD_SHA=$(echo "$PR_INFO" | hook_jq -r '.headRefOid // ""' 2>/dev/null || echo "")
block_open_pr() { # $1 = problem, $2 = message
  verdict_stop_block "$HOOK_ID" "${CHAT:-$TRANSCRIPT_PATH}" "$REPO#$PR_NUM $1 $HEAD_SHA" "$2"
}

# A check run reports a `conclusion`. A commit status (most outside CI
# services) reports a `state`.
# Match pr-review.mjs: only a uniquely latest success supersedes a failure.
# GitHub gives unstarted checks a year-one timestamp.
FAILED=$(printf '%s' "$PR_INFO" | hook_jq -r '
  def start: try (.startedAt | if startswith("0001-") then null else fromdateiso8601 end) catch null;
  def counted:
    if (length > 1 and (.[0].workflowName // "") != "" and (.[0].name // "") != "" and all(.[]; start != null))
    then sort_by(start) |
      if .[-1].conclusion == "SUCCESS" and (.[-1] | start) > (.[-2] | start) then empty else .[] end
    else .[] end;
  [(.statusCheckRollup // []) | group_by(.workflowName, .name)[] | counted | (.conclusion // .state) |
  select(. == "FAILURE" or . == "ERROR" or . == "TIMED_OUT" or . == "STARTUP_FAILURE" or . == "ACTION_REQUIRED")] | length' 2>/dev/null || echo "0")

if [ "$FAILED" -gt 0 ]; then
  block_open_pr failing "A PR Is Not Ready (IRON LAW): PR #$PR_NUM has $FAILED failing CI check(s). Run \`gh pr checks $PR_NUM\` to see which. Fix CI before claiming done. If failures are expected (e.g. WIP draft), bypass via HOOK_BYPASS_A_PR_IS_NOT_READY=1 and document the reason in the PR body."
fi

# Check for behind-base / dirty mergeable
MERGE_STATE=$(echo "$PR_INFO" | hook_jq -r '.mergeStateStatus // ""' 2>/dev/null)
case "$MERGE_STATE" in
  "BEHIND")
    # The message holds a command, so a name that a shell could run stays out.
    BASE=$(echo "$PR_INFO" | hook_jq -r '.baseRefName // ""' 2>/dev/null || echo "")
    [[ "$BASE" =~ ^[A-Za-z0-9._/-]+$ ]] || BASE="<base-branch>"
    block_open_pr behind "A PR Is Not Ready (IRON LAW): PR #$PR_NUM is BEHIND $BASE. Rebase + push before claiming done: \`git fetch origin $BASE && git rebase origin/$BASE && git push --force-with-lease\`. Bypass: HOOK_BYPASS_A_PR_IS_NOT_READY=1."
    ;;
  "DIRTY")
    block_open_pr conflicts "A PR Is Not Ready (IRON LAW): PR #$PR_NUM has merge conflicts. Resolve via rebase before claiming done. Bypass: HOOK_BYPASS_A_PR_IS_NOT_READY=1."
    ;;
esac

verdict_allow "$HOOK_ID" "PR #$PR_NUM ready (no FAILURE, not BEHIND/DIRTY)"

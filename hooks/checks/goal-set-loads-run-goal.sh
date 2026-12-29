#!/bin/bash
# agentbrew/hooks/checks/goal-set-loads-run-goal.sh
#
# **Hook**: goal-set-loads-run-goal
# **Event**: UserPromptSubmit
# **Verdict**: warn (adds context; never blocks)
# **Source rule**: skill-plugins/workflow/run-goal/SKILL.md (owner request 2026-10-15: run the goal skill every time a goal is set)
#
# Claude Code's built-in `/goal <condition>` fires UserPromptSubmit with the
# raw prompt text. A skill description alone triggers only when the model
# decides to load it. This hook makes the trigger deterministic: when a goal
# is set and the run-goal skill is installed, it adds context that tells the
# agent to load run-goal before any other work.
#
# **What adds context**:
#   - `/goal fix the flaky tests`
#   - `  /goal   ship the release` (leading spaces)
#
# **What stays silent**:
#   - `/goal` (status), `/goal clear|stop|off|reset|none|cancel`
#   - the same condition when its contract is already saved
#   - any prompt that does not start with `/goal`
#   - machines without the run-goal skill installed (opt-in by installing it)
#
# **Bypass**: `HOOK_BYPASS_GOAL_SET_LOADS_RUN_GOAL=1`
#
# **Configuration** (optional):
#   - RUN_GOAL_SKILL_DIR: installed skill folder to check. Default:
#     `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/run-goal`.
#   - RUN_GOAL_SOURCE_DIR: the run-goal source folder to name in the context.
#     Default: the first `<dir>/skill-plugins/workflow/run-goal` that exists
#     for `$HOME/apps/*/agentbrew`, `$HOME/apps/agentbrew`, `$HOME/src/agentbrew`.
#     Live retros skipped run-goal when they had to search for its source.
#   - RUN_GOAL_STATE_DIR: marker folder shared with goal-contract-before-edit.
#     Default `$HOME/.cache/agentbrew/run-goal`.
#
# **State** (session-file scope): when it adds context, this hook writes
# `<state dir>/<session_id>.pending` and names `<session_id>.contract.md` in
# the context, so goal-contract-before-edit can hold file edits until the
# contract is saved there. A new goal or `/goal clear` removes the prior
# goal's frozen paths file. A new goal also removes abandoned state when
# the owning transcript is confirmed absent. See goal-contract-before-edit.sh
# for the rest of the lifecycle.

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="goal-set-loads-run-goal"

if [ "${HOOK_BYPASS_GOAL_SET_LOADS_RUN_GOAL:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_GOAL_SET_LOADS_RUN_GOAL=1"
fi

INPUT="$(read_hook_stdin)"
PROMPT="$(json_get "$INPUT" '.prompt')"

# Strip leading whitespace, then require the `/goal` command word.
PROMPT="${PROMPT#"${PROMPT%%[![:space:]]*}"}"
case "$PROMPT" in
  "/goal") verdict_allow "$HOOK_ID" "goal status check" ;;
  "/goal "* | "/goal"$'\t'* | "/goal"$'\n'*) ;;
  *) verdict_allow "$HOOK_ID" "not a goal prompt" ;;
esac

STATE_DIR="${RUN_GOAL_STATE_DIR:-$HOME/.cache/agentbrew/run-goal}"
SESSION_ID="$(json_get "$INPUT" '.session_id')"
case "$SESSION_ID" in
  "" | *[!A-Za-z0-9_-]*) SESSION_ID="" ;;
esac
# Oversized IDs are display placeholders only. Never use them as state file names.
context_id="$SESSION_ID"
if (( ${#SESSION_ID} > 100 )); then
  context_id='<session_id>'
  SESSION_ID=""
fi

CONDITION="${PROMPT#/goal}"
CONDITION="${CONDITION#"${CONDITION%%[![:space:]]*}"}"
CONDITION="${CONDITION%"${CONDITION##*[![:space:]]}"}"
case "$(printf '%s' "$CONDITION" | tr '[:upper:]' '[:lower:]')" in
  "" | clear | stop | off | reset | none | cancel)
    if [ -n "$SESSION_ID" ] && [ -n "$CONDITION" ]; then
      rm -f "$STATE_DIR/$SESSION_ID.pending" "$STATE_DIR/$SESSION_ID.contract.md" "$STATE_DIR/$SESSION_ID.stopblocks" "$STATE_DIR/$SESSION_ID.judgeblocks" "$STATE_DIR/$SESSION_ID.judgewaits" "$STATE_DIR/$SESSION_ID.paths" "$STATE_DIR/$SESSION_ID.owner.md" "$STATE_DIR/$SESSION_ID.gitbase"
    fi
    verdict_allow "$HOOK_ID" "goal cleared or status"
    ;;
esac

SKILL_DIR="${RUN_GOAL_SKILL_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/run-goal}"
if [ ! -f "$SKILL_DIR/SKILL.md" ]; then
  verdict_allow "$HOOK_ID" "run-goal skill not installed"
fi

remember_transcript() {
  perl "$__HOOK_LIB_DIR/goal-transcript-state.pl" remember "$STATE_DIR" "$SESSION_ID" \
    "$(json_get "$INPUT" '.transcript_path')" 2>/dev/null || true
}

if [ -n "$SESSION_ID" ] && [ -s "$STATE_DIR/$SESSION_ID.contract.md" ] &&
  [ -r "$STATE_DIR/$SESSION_ID.owner.md" ] &&
  [ "$(cat "$STATE_DIR/$SESSION_ID.owner.md")" = "$CONDITION" ]; then
  remember_transcript
  verdict_allow "$HOOK_ID" "same goal condition with a saved contract"
fi

SOURCE_DIR="${RUN_GOAL_SOURCE_DIR:-}"
if [ -z "$SOURCE_DIR" ]; then
  for base in "$HOME"/apps/*/agentbrew "$HOME/apps/agentbrew" "$HOME/src/agentbrew"; do
    if [ -f "$base/skill-plugins/workflow/run-goal/SKILL.md" ]; then
      SOURCE_DIR="$base/skill-plugins/workflow/run-goal"
      break
    fi
  done
fi
# Count bytes even for non-ASCII paths. Keep long overrides from crowding out the rules.
goal_context() {
  local LC_ALL=C paths="" source="" text
  text="First load the run-goal skill. Post contract. Before execution, create a plan artifact in outputs, update the same artifact at each milestone and reuse it on resume. Private/no tools? Give private local report path + why. Goal check line with evidence when a criterion changes, and for each criterion at the end. Run judges by the run-goal rules (default 8, slack 1 for one of 3+). Retro skill edits in scope for every goal. Ship only with standing approval or explicit consent. Try writing first. If read-only, cite the error and file a task in a repo you can write. Retro/closing message: Accomplished:, Why useful:, Next task:."
  if [ -n "$SOURCE_DIR" ]; then
    source=" run-goal source: $SOURCE_DIR"
  fi
  if [ -n "$context_id" ]; then
    paths=" Pre-approved: $STATE_DIR/$context_id.contract.md before edits and $STATE_DIR/$context_id.retro.md at close."
    if (( ${#text} + ${#paths} + ${#source} >= 1000 )); then
      paths=" Write (pre-approved) under $STATE_DIR/$context_id with suffix .contract.md before edits and .retro.md at close."
      if (( ${#text} + ${#paths} + ${#source} >= 1000 )); then
        paths=" Write (pre-approved) in RUN_GOAL_STATE_DIR with prefix $context_id and suffix .contract.md before edits or .retro.md at close."
      fi
    fi
  fi
  if (( ${#text} + ${#paths} + ${#source} >= 1000 )); then source=""; fi
  CONTEXT="$text$paths$source"
}
goal_context

if [ -n "$SESSION_ID" ] && mkdir -p "$STATE_DIR" 2>/dev/null; then
  remember_transcript
  perl "$__HOOK_LIB_DIR/goal-transcript-state.pl" sweep "$STATE_DIR" "$SESSION_ID" 2>/dev/null || true
  rm -f "$STATE_DIR/$SESSION_ID.contract.md" "$STATE_DIR/$SESSION_ID.retro.md" "$STATE_DIR/$SESSION_ID.stopblocks" "$STATE_DIR/$SESSION_ID.judgeblocks" "$STATE_DIR/$SESSION_ID.judgewaits" "$STATE_DIR/$SESSION_ID.paths"
  rm -f "$STATE_DIR/$SESSION_ID.gitbase"
  perl "$__HOOK_LIB_DIR/goal-bash-scope.pl" start "$STATE_DIR/$SESSION_ID.gitbase" "$(json_get "$INPUT" '.cwd')" 2>/dev/null || true
  : >"$STATE_DIR/$SESSION_ID.pending" 2>/dev/null || true
  # The owner's words for the judge prompts; goal-judges-before-stop
  # rewrites this file from the transcript if it differs.
  printf '%s\n' "$CONDITION" >"$STATE_DIR/$SESSION_ID.owner.md" 2>/dev/null || true
fi

log_decision "$HOOK_ID" "warn" "goal set: added run-goal context"
hook_jq -cn --arg ctx "$CONTEXT" \
  '{hookSpecificOutput: {hookEventName: "UserPromptSubmit", additionalContext: $ctx}}'
exit 0

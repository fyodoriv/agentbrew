#!/bin/bash
# agentbrew/hooks/checks/verify-before-completion.sh
#
# **Hook**: verify-before-completion
# **Event**: Stop
# **Verdict**: block
# **Source rule**: shared-rules.md:231 "Verify Before Completion (IRON LAW)"
#
# At the end of every agent turn (Stop event), check the transcript for
# evidence that verification was actually run. If the agent modified code
# files (Write/Edit on *.ts/.tsx/.js/.jsx/.py/.sh) but never completed a
# verify command (npm test / npx vitest / tsc / npm run build /
# npm run verify / pytest / shellcheck), BLOCK the Stop — the agent
# can't claim "done" without empirical proof.
#
# **What gets blocked**:
#   - Agent edits 3 .ts files, never runs `tsc` or tests, tries to Stop → block
#   - Agent rewrites a Python module, never runs pytest → block
#   - Agent updates a bash script, never runs `shellcheck` or `bats` → block
#
# **What does NOT get blocked**:
#   - Read-only sessions (no Write/Edit calls)
#   - Edits outside any git working tree (scratch scripts in /tmp, $TMPDIR,
#     ~/.cache, the agent scratchpad): no repo gate applies to them
#   - Pure docs / markdown sessions (no code-shaped files touched)
#   - A successful foreground check after the latest code edit, also as
#     `cd <path> && <check>` (one leading cd only) or `uv run pytest`,
#     `uv run ruff check`, `uv run pyright`
#   - An explicit hosted run watch that reports success for the same run ID,
#     also cut by one trailing `| tail -N` or `| head -N` when the visible
#     output keeps the success line (a local check with a pipe never counts:
#     the pipe hides its exit status)
#   - A background `ci-watch-fail-fast.sh` watch that is still running (no
#     task notice yet, shared `lib/background-launches.jq`): allowed but not
#     counted as verified; the block returns once the watch ends unread
#
# **Bypass**: `HOOK_BYPASS_VERIFY_BEFORE_COMPLETION=1` for the genuinely
# read-only sessions that the heuristic miscategorizes (rare). Or
# explicitly skip with `MINSKY_PIPELINE=1` for orchestrator-driven runs
# that have their own verify gate downstream.
#
# **Turn start**: the last real user message. A task notice or a compaction
# summary is a user row the host writes; it does not start a turn.
#
# **Heuristic**: parses the transcript JSONL file for tool_use entries.
# Counts Write/Edit on code files and successful verify results. Best-
# effort — false negatives (allowed when shouldn't be) are preferable to
# false positives (blocked legitimate work). Cron-wired auto-heal could
# tighten this later.

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"

readonly HOOK_ID="verify-before-completion"

if [ "${HOOK_BYPASS_VERIFY_BEFORE_COMPLETION:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_VERIFY_BEFORE_COMPLETION=1"
fi
if [ -n "${MINSKY_PIPELINE:-}" ]; then
  verdict_bypass "$HOOK_ID" "MINSKY_PIPELINE=1 — orchestrator-owned verify"
fi

INPUT="$(read_hook_stdin)"
export HOOK_EVENT_NAME
HOOK_EVENT_NAME="$(json_get "$INPUT" '.hook_event_name')"

# Only fire on Stop event
if [ "$HOOK_EVENT_NAME" != "Stop" ]; then
  verdict_bypass "$HOOK_ID" "not a Stop event"
fi

TRANSCRIPT_PATH="$(json_get "$INPUT" '.transcript_path')"
if [ -z "$TRANSCRIPT_PATH" ] || [ ! -f "$TRANSCRIPT_PATH" ]; then
  verdict_bypass "$HOOK_ID" "no transcript path (best-effort)"
fi

# An edit counts only inside a git working tree. A throwaway script in a
# scratch folder (/tmp, $TMPDIR, ~/.cache, the agent scratchpad) has no gate.
# A path that does not exist yet is judged by its nearest existing folder.
# Only git's own "not a git repository" answer skips an edit. Without git,
# for a relative path, or on any other git error, the edit still counts.
in_no_work_tree() {
  local dir answer
  case "$1" in /*) ;; *) return 1 ;; esac
  dir="$(dirname "$1")"
  while [ ! -d "$dir" ]; do dir="$(dirname "$dir")"; done
  if answer="$(env -u GIT_DIR -u GIT_WORK_TREE LC_ALL=C git -C "$dir" rev-parse --is-inside-work-tree 2>&1)"; then
    return 1
  fi
  case "$answer" in *"not a git repository"*) return 0 ;; *) return 1 ;; esac
}
OUTSIDE='[]'
if command -v git >/dev/null 2>&1; then
  OUTSIDE="$(hook_jq -nr --arg mode edited-paths -f "$__HOOK_LIB_DIR/verification-results.jq" "$TRANSCRIPT_PATH" 2>/dev/null |
    sort -u | while IFS= read -r path; do
      if [ -n "$path" ] && in_no_work_tree "$path"; then printf '%s\n' "$path"; fi
    done | hook_jq -Rnc '[inputs]')" || OUTSIDE='[]'
fi

# The parser counts this turn's edits and matches checks to successful results.
COUNTS="$(hook_jq -nr --argjson outside "$OUTSIDE" -f "$__HOOK_LIB_DIR/verification-results.jq" "$TRANSCRIPT_PATH" 2>/dev/null)" ||
  verdict_bypass "$HOOK_ID" "could not read the transcript"
IFS=$'\t' read -r CODE_EDITS VERIFY_CMDS <<< "$COUNTS"

if [ "$CODE_EDITS" = "0" ]; then
  verdict_bypass "$HOOK_ID" "no code-file edits this turn"
fi

if [ "$VERIFY_CMDS" = "0" ]; then
  # Issue 1564: while a background ci-watch-fail-fast.sh watch of the hosted
  # gate still runs, the check result is on its way. Allow without counting
  # it as verified; the block comes back once the watch ends with no success.
  MAX_AGE="${RUN_GOAL_WAIT_MAX_AGE:-7200}"
  case "$MAX_AGE" in "" | *[!0-9]*) MAX_AGE=7200 ;; esac
  MAX_AGE=$((10#$MAX_AGE))
  # shellcheck disable=SC2016 # $maxage is a jq variable
  WATCHING="$(hook_jq -r -s -L "$__HOOK_LIB_DIR" --argjson maxage "$MAX_AGE" '
    include "background-launches";
    [ background_launches($maxage).running[] | select(.name == "Bash" and (.command | test("(^|&&|;)\\s*(timeout [0-9]+\\s+)?(bash\\s+)?\\S*ci-watch-fail-fast\\.sh(\\s|$)"))) ] | length' \
    "$TRANSCRIPT_PATH" 2>/dev/null || echo 0)"
  case "$WATCHING" in "" | *[!0-9]*) WATCHING=0 ;; esac
  if [ "$WATCHING" -gt 0 ]; then
    verdict_allow "$HOOK_ID" "not verified yet: a background ci-watch-fail-fast.sh watch is still running"
  fi
  verdict_block "$HOOK_ID" "Verify Before Completion: found $CODE_EDITS code edit(s) and no successful check result. Use the gate in the project guide. For a hosted gate, read the exact run once it ends with bash $__HOOK_LIB_DIR/ci-watch-fail-fast.sh <run-id>."
fi

verdict_allow "$HOOK_ID" "verified ($VERIFY_CMDS verify cmd(s) for $CODE_EDITS code edit(s))"

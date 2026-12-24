#!/bin/bash
# agentbrew/hooks/checks/verify-before-completion.sh
#
# **Hook**: verify-before-completion
# **Event**: Stop
# **Verdict**: block
# **Source rule**: docs/shared-rules.md "Verification"
#
# At the end of every agent turn (Stop event), check the transcript for
# evidence that verification was actually run. If the agent modified code
# files with Write, Edit, MultiEdit or NotebookEdit but never completed a
# verify command (npm test / npx vitest / tsc / npm run build /
# npm run verify / make lint / make check / pytest / shellcheck), BLOCK the Stop — the agent
# can't claim "done" without empirical proof.
#
# **What gets blocked**:
#   - Agent edits 3 .ts files, never runs `tsc` or tests, tries to Stop → block
#   - Agent rewrites a Python module, never runs pytest → block
#   - Agent updates a bash script, never runs `shellcheck` or `bats` → block
#
# **What does NOT get blocked**:
#   - Read-only sessions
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
#   - A live ci-watch-fail-fast.sh watch of this worktree's pending HEAD.
#     This allows waiting only. The next Stop checks again.
#
# **Limit**: three blocks until the next code edit, then a warning.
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
# Counts edits to code files and successful verify results. Best-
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
  OUTSIDE="$(hook_jq -L "$__HOOK_LIB_DIR" -Rnr --arg mode edited-paths -f "$__HOOK_LIB_DIR/verification-results.jq" "$TRANSCRIPT_PATH" 2>/dev/null |
    sort -u | while IFS= read -r path; do
      if [ -n "$path" ] && in_no_work_tree "$path"; then printf '%s\n' "$path"; fi
    done | hook_jq -Rnc '[inputs]')" || OUTSIDE='[]'
fi

# The parser counts this turn's edits and matches checks to successful results.
COUNTS="$(hook_jq -L "$__HOOK_LIB_DIR" -Rnr --argjson outside "$OUTSIDE" -f "$__HOOK_LIB_DIR/verification-results.jq" "$TRANSCRIPT_PATH" 2>/dev/null)" ||
  verdict_bypass "$HOOK_ID" "could not read the transcript"
IFS=$'\t' read -r CODE_EDITS VERIFY_CMDS TOTAL_EDITS <<< "$COUNTS"

if [ "$CODE_EDITS" = "0" ]; then
  verdict_bypass "$HOOK_ID" "no code-file edits this turn"
fi

# A launch notice can be missing or stale. Use the watcher's per-process
# marker instead. Recheck liveness even if a hard kill skipped its EXIT trap.
watching_head() {
  local cwd dir head file pid path command
  local paths=()
  cwd="$(json_get "$INPUT" '.cwd')"
  cwd="${cwd:-$PWD}"
  dir="$(git -C "$cwd" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
  head="$(git -C "$cwd" rev-parse --verify HEAD 2>/dev/null)" || return 1
  for file in "$dir/agentbrew-ci-$head-"*; do
    [ -f "$file" ] || continue
    pid="${file##*-}"
    pid="${pid%%.*}"
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || continue
    command="$(ps -ww -p "$pid" -o command= 2>/dev/null)" || continue
    [[ "$command" =~ (^|/|[[:space:]])ci-watch-fail-fast\.sh[[:space:]] ]] || continue
    # A pending run only covers edits already in this commit.
    while IFS= read -r path; do paths+=("$path"); done <<< "${COUNTS#*$'\n'}"
    git -C "$cwd" --literal-pathspecs ls-files --error-unmatch -- "${paths[@]}" >/dev/null 2>&1 || return 1
    git -C "$cwd" --literal-pathspecs diff --quiet "$head" -- "${paths[@]}" || return 1
    return 0
  done
  return 1
}

if [ "$VERIFY_CMDS" = "0" ]; then
  if watching_head; then
    verdict_allow "$HOOK_ID" "not verified yet: a background ci-watch-fail-fast.sh watch is pending for HEAD"
  fi
  CHAT="$(json_get "$INPUT" '.session_id')"
  verdict_stop_block "$HOOK_ID" "${CHAT:-$TRANSCRIPT_PATH}" "edit $TOTAL_EDITS" "Verify Before Completion: found $CODE_EDITS code edit(s) and no successful check result. Use the gate in the project guide. For a hosted gate, read the exact run once it ends with bash $__HOOK_LIB_DIR/ci-watch-fail-fast.sh <run-id>."
fi

verdict_allow "$HOOK_ID" "verified ($VERIFY_CMDS verify cmd(s) for $CODE_EDITS code edit(s))"

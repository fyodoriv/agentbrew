#!/bin/bash
# agentbrew/hooks/checks/owner-review-pr-needs-ask.sh
#
# **Hook**: owner-review-pr-needs-ask
# **Event**: Stop
# **Verdict**: block (at most three times per session, then allow)
# **Bypass**: HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK=1
#
# Reads the session transcript. It finds each PR that this session created or
# edited with `gh pr create` or `gh pr edit` and that it marked for the owner's
# review: the command text matches "needs owner review", "owner should review",
# "do not merge without the owner" or "owner's review" (any case). The PR number
# comes from the command (`gh pr edit 12`) or from a `/pull/<n>` URL in its result.
#
# Each such PR must be put to the owner before the session stops, in one of two ways:
#   - an AskUserQuestion call whose question text names it (`#12` or `/pull/12`), or
#   - the last assistant message has a "Needed from you" line that names it
#     (the way an unattended run, with no one to ask, hands it over).
# Otherwise it blocks and names the PRs. Without this, a draft that says "the owner
# reviews it" can wait for weeks while the owner never hears about it.
#
# **State** (session-file scope): `<state>/owner-review-pr-needs-ask/<session_id>.blocks`
# counts blocks. It clears on success; after three blocks it allows, so a session
# that cannot ask is never trapped.

set -uo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/verdict.sh"
set +e

readonly HOOK_ID="owner-review-pr-needs-ask"
readonly MAX_BLOCKS=3

[ "${HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK:-0}" = "1" ] && verdict_bypass "$HOOK_ID" "HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK=1"

INPUT="$(read_hook_stdin)"
TRANSCRIPT="$(json_get "${INPUT:-{\}}" '.transcript_path')"
SESSION_ID="$(json_get "${INPUT:-{\}}" '.session_id')"
[ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ] || verdict_bypass "$HOOK_ID" "no transcript"
case "$SESSION_ID" in "" | *[!A-Za-z0-9_-]*) SESSION_ID="unknown" ;; esac

# shellcheck disable=SC2016
MISSING="$(hook_jq -rs '
  def text: if type == "string" then . elif type == "array" then map(.text? // "") | join(" ") else "" end;
  def marked: test("needs owner review|owner should review|do not merge without the owner|owner.s review"; "i");
  [ .[] | select(type == "object") ] as $rows
  | [ $rows[] | .message.content? | arrays | .[] ] as $blocks
  | ([ $blocks[] | select(.type == "tool_result") | {key: (.tool_use_id // "" | tostring), value: (.content | text)} ]
     | from_entries) as $results
  | [ $blocks[] | select(.type == "tool_use" and .name == "Bash")
      | (.input.command // "") as $cmd
      | select($cmd | test("\\bgh\\s+pr\\s+(create|edit)\\b"))
      | select($cmd | marked)
      | ( ($cmd | capture("\\bgh\\s+pr\\s+edit\\s+(?<n>[0-9]+)").n)
          // (($results[.id // ""] // "") | capture("/pull/(?<n>[0-9]+)").n)
          // empty ) ] as $prs
  | [ $blocks[] | select(.type == "tool_use" and .name == "AskUserQuestion") | .input | tostring ] as $asks
  | ([ $rows[] | select(.type == "assistant") | .message.content? | text | select(length > 0) ] | last // "") as $final
  | ([ $final | splits("\n") | select(test("needed from you"; "i")) ] | join(" ")) as $needed
  | [ $prs | unique[] | . as $n
      | select(any($asks[]; test("(#|/pull/)" + $n + "\\b")) | not)
      | select($needed | test("(#|/pull/)" + $n + "\\b") | not)
      | "#" + $n ]
  | join(", ")
' <"$TRANSCRIPT" 2>/dev/null)"

STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/owner-review-pr-needs-ask"
COUNTER="$STATE_DIR/$SESSION_ID.blocks"

if [ -z "$MISSING" ]; then
  rm -f "$COUNTER" 2>/dev/null
  verdict_allow "$HOOK_ID" "every owner-review PR was put to the owner"
fi

mkdir -p "$STATE_DIR" 2>/dev/null
blocks=0
[ -f "$COUNTER" ] && blocks="$(cat "$COUNTER" 2>/dev/null || echo 0)"
case "$blocks" in "" | *[!0-9]*) blocks=0 ;; esac
[ "$blocks" -ge "$MAX_BLOCKS" ] && verdict_allow "$HOOK_ID" "gave up after $MAX_BLOCKS blocks; not asked: $MISSING"
echo $((blocks + 1)) >"$COUNTER" 2>/dev/null

verdict_block "$HOOK_ID" "This session marked these PRs for the owner's review but never asked the owner about them: $MISSING. Ask the owner with AskUserQuestion, one PR per question: what the PR does, what privacy code it touches, the risk, and Approve / Reject options. Merge on approve; change it on reject. If no one can answer (unattended run), name each PR in your last message's \"Needed from you\" line instead."

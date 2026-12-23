#!/bin/bash
# agentbrew/hooks/checks/judge-ask-full-context.sh
#
# **Hook**: judge-ask-full-context
# **Event**: PreToolUse (matcher: AskUserQuestion)
# **Verdict**: warn (warn-only first; never blocks a question)
# **Source rule**: docs/shared-rules.md "Asks carry full context" (issue #1389, builds on #1249)
# **Bypass**: HOOK_BYPASS_JUDGE_ASK_FULL_CONTEXT=1
#
# Checks each AskUserQuestion call against the "Asks carry full context" rule
# in docs/shared-rules.md (#1389, building on #1249). AskUserQuestion is a
# rare event, so no Bash or Edit call ever reaches this judge. Uses the local
# loopback Ollama runner (lib/local-judge.sh), which fails open on timeout or
# server trouble.

set -uo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/verdict.sh"
# shellcheck source=../lib/local-judge.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/local-judge.sh"
set +e

readonly HOOK_ID="judge-ask-full-context"
readonly RUBRIC='Judge an AskUserQuestion call against the "Asks carry full context" rule:
1. Every technical term, file name, flag, acronym, step, or internal name the ask names is explained in plain words (what it is). Assume the user has not seen the code or the term.
2. It says why it needs the user.
3. It explains each option and what it changes for the user.
4. It says where to do it (for example a settings page, a file, or a PR), or makes clear that picking an option is all that is needed.
ALLOW when a busy user who has not seen the code can answer without asking "what is this?". Everyday words and standard option labels such as "Approve" or "Not yet" need no definition.
BLOCK when an unexplained technical term, file name, flag, acronym, or internal name is used, or why the user is needed, an option effect, or where to act is missing.'

[ "${HOOK_BYPASS_JUDGE_ASK_FULL_CONTEXT:-0}" = "1" ] && verdict_bypass "$HOOK_ID" "HOOK_BYPASS_JUDGE_ASK_FULL_CONTEXT=1"

INPUT="$(read_hook_stdin)"
HOOK_EVENT_NAME="$(json_get "${INPUT:-{\}}" '.hook_event_name' 2>/dev/null || true)"
HOOK_TOOL_NAME="$(json_get "${INPUT:-{\}}" '.tool_name' 2>/dev/null || true)"
export HOOK_EVENT_NAME HOOK_TOOL_NAME
[ "$HOOK_TOOL_NAME" = "AskUserQuestion" ] || verdict_bypass "$HOOK_ID" "not AskUserQuestion"

ASK_TEXT="$(hook_jq -r '
  [ .tool_input.questions[]? |
    "Question: \(.question // "")\nHeader: \(.header // "")\nOptions:\n" +
    ([ .options[]? | "- \(.label // ""): \(.description // "")" ] | join("\n"))
  ] | join("\n\n")
' <<<"${INPUT:-{\}}" 2>/dev/null || true)"
[ -n "$ASK_TEXT" ] || verdict_bypass "$HOOK_ID" "no questions"

local_judge_run "ask-full-context" "$RUBRIC" "$ASK_TEXT"
if [ "$LOCAL_JUDGE_VERDICT" = "BLOCK" ]; then
  verdict_warn "$HOOK_ID" "Ask needs full context. Explain each named term in plain words, why you need the user, what each option changes, and where to act before asking."
fi
verdict_allow "$HOOK_ID" "$LOCAL_JUDGE_OUTCOME"

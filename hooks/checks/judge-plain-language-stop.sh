#!/bin/bash
# agentbrew/hooks/checks/judge-plain-language-stop.sh
#
# **Hook**: judge-plain-language-stop
# **Event**: Stop
# **Verdict**: warn (warn-only first; never blocks a Stop)
# **Source rule**: docs/shared-rules.md "Communication" and "Fresh-reader review" (issue #1389)
# **Bypass**: HOOK_BYPASS_JUDGE_PLAIN_LANGUAGE_STOP=1
#
# Runs the plain-language judge on the agent's last reply only after a cheap
# deterministic sentence-length count (lib/plain-language-prefilter.pl) finds
# a sentence over 25 words or a paragraph over 4 sentences (#1389). Replies
# that pass the count never call a model. Uses the local loopback Ollama
# runner (lib/local-judge.sh), which fails open on timeout or server trouble.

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

readonly HOOK_ID="judge-plain-language-stop"
readonly RUBRIC='Judge whether this agent reply follows plain-language rules for a busy reader:
1. Sentences are short and direct (about 25 words or fewer). A slightly longer sentence is fine only when splitting it would break one technical name, command, or path.
2. Prose paragraphs have at most 4 sentences; longer explanations use bullets or headings.
3. Active voice, one idea per sentence, and the answer or result comes first with no filler opener (such as "Sure", "Certainly", or "Great question").
ALLOW when the reply is clear and easy to scan, including a long sentence needed for one technical name, command, or path.
BLOCK when run-on sentences, passive voice, buried answers, or filler make it hard to scan.
Ignore fenced code blocks, inline code, logs, tables, and quoted user text.'

[ "${HOOK_BYPASS_JUDGE_PLAIN_LANGUAGE_STOP:-0}" = "1" ] && verdict_bypass "$HOOK_ID" "HOOK_BYPASS_JUDGE_PLAIN_LANGUAGE_STOP=1"

INPUT="$(read_hook_stdin)"
HOOK_EVENT_NAME="$(json_get "${INPUT:-{\}}" '.hook_event_name' 2>/dev/null || true)"
export HOOK_EVENT_NAME
[ "$(json_get "${INPUT:-{\}}" '.stop_hook_active' 2>/dev/null)" = "true" ] && verdict_bypass "$HOOK_ID" "stop_hook_active"

LAST="$(json_get "${INPUT:-{\}}" '.last_assistant_message' 2>/dev/null || true)"
if [ -z "$LAST" ]; then
  TRANSCRIPT="$(json_get "${INPUT:-{\}}" '.transcript_path' 2>/dev/null || true)"
  [ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ] || verdict_bypass "$HOOK_ID" "no transcript"
  LAST="$(tail -c 262144 -- "$TRANSCRIPT" 2>/dev/null | hook_jq -Rrs '
    [ split("\n")[] | fromjson? | objects
      | select(.type == "assistant" and (.isSidechain // false | not))
      | [ .message.content[]? | select(.type == "text") | .text ] | join("\n")
      | select(length > 0)
    ] | last // ""
  ' 2>/dev/null || true)"
fi
[ -n "$LAST" ] || verdict_bypass "$HOOK_ID" "no assistant text"

TRIGGER="$(printf '%s' "$LAST" | /usr/bin/perl "$__HOOK_LIB_DIR/plain-language-prefilter.pl" 2>/dev/null || true)"
[ -n "$TRIGGER" ] || verdict_bypass "$HOOK_ID" "sentence-length prefilter passed"

local_judge_run "plain-language-stop" "$RUBRIC" "$LAST"
if [ "$LOCAL_JUDGE_VERDICT" = "BLOCK" ]; then
  verdict_warn "$HOOK_ID" "Plain-language check ($TRIGGER). Rewrite with the answer first, short direct sentences (25 words or fewer), and short paragraphs or bullets."
fi
verdict_allow "$HOOK_ID" "$LOCAL_JUDGE_OUTCOME"

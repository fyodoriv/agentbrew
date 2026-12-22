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
# review. Only a command that runs `gh` counts: text inside quotes or a heredoc
# body (test fixtures, printf strings) does not. The command text matches
# "needs owner review", "owner should review", "do not merge without the
# owner" or "owner's review" (any case). The PR number
# comes from the command (`gh pr edit 12`) or from each `/pull/<n>` URL in its result.
# Read `--body-file`, `-F` and simple `--body "$(cat file)"` bodies from disk.
# `--body-file -` (a heredoc) is
# part of the command text and is checked there. Negated text ("does not need the
# owner's review") does not count. A PR that `gh pr view` reports as MERGED is
# skipped; a gh failure keeps the flag.
#
# Each such PR must be put to the owner before the session stops, in one of two ways:
#   - an AskUserQuestion call whose question text names it (`#12`, `/pull/12` or `PR 12`), or
#   - the last assistant message has a "Needed from you" line that names it
#     (the way an unattended run, with no one to ask, hands it over).
# Otherwise it blocks and names the PRs.
#
# It also blocks when the last assistant message leaves work waiting on the
# owner ("ready for review", "awaiting your approval"; negated forms do not
# count) and the session never asked for merge approval: an AskUserQuestion or
# a next-step (`wrap_up`) ask that names merge or approval, or a "Needed from
# you" line (owner rule, 2026-11-30: ask for merge approval right away). Without this, a draft that says "the owner
# reviews it" can wait for weeks while the owner never hears about it.
#
# **State** (session-file scope): `<state>/owner-review-pr-needs-ask/<session_id>.blocks`
# counts blocks for the current set of PRs not asked about. It clears on success
# and restarts when that set changes; after three blocks it allows, so a session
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
# shellcheck source=../lib/gh-pr-body-from-command.sh
# shellcheck disable=SC1091
source "$__HOOK_LIB_DIR/gh-pr-body-from-command.sh"
set +e

readonly HOOK_ID="owner-review-pr-needs-ask"
readonly MAX_BLOCKS=3

[ "${HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK:-0}" = "1" ] && verdict_bypass "$HOOK_ID" "HOOK_BYPASS_OWNER_REVIEW_PR_NEEDS_ASK=1"

INPUT="$(read_hook_stdin)"
TRANSCRIPT="$(json_get "${INPUT:-{\}}" '.transcript_path')"
SESSION_ID="$(json_get "${INPUT:-{\}}" '.session_id')"
[ -n "$TRANSCRIPT" ] && [ -f "$TRANSCRIPT" ] || verdict_bypass "$HOOK_ID" "no transcript"
case "$SESSION_ID" in "" | *[!A-Za-z0-9_-]*) SESSION_ID="unknown" ;; esac

MARK_RE='needs owner review|owner should review|do not merge without the owner|owner.s review'
# Negated phrases ("does not need the owner's review") do not mark a PR.
NEG_RE="(does not|doesn.t|do not|don.t|no|not|never|without)( need| needs| require| requires)?( an?| the)? (owner review|owner.s review|owner should review)"

# A final message that leaves work waiting on the owner's review or approval.
READY_RE='ready for (your |the owner.s |owner )?(review|approval)|awaiting (your |the owner.s |owner )?(review|approval)|waiting (on|for) (your |the owner.s |owner )?(review|approval)'

# Only a command that runs `gh [global flags] pr create|edit` counts, not text
# inside quotes or a heredoc body (test fixtures, printf strings).
# lib/shell-code-only.pl drops that text; `gh` must then start a command: at
# the start, after ; & | ( { or do/then/else, behind optional VAR=value words
# or `command`. Global flags (-R X, --repo=X, ...) may sit before `pr` or its action.
GH_WRITE_RE="(^|[;&|({]|(^|[;[:space:]])(do|then|else)[[:space:]])[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:];&|]*[[:space:]]+)*(command[[:space:]]+)?gh([[:space:]]+$GH_GLOBAL_FLAGS_RE)*[[:space:]]+pr([[:space:]]+$GH_GLOBAL_FLAGS_RE)*[[:space:]]+(create|edit)([^A-Za-z0-9_-]|$)"
CWD="$(json_get "$INPUT" '.cwd')"
# "<tool_use id><TAB><body marked><TAB><shell code>" per accepted command; newlines become ";".
TAB="$(printf '\t')"
CODES=""
# shellcheck disable=SC2016
while IFS= read -r -d '' id && IFS= read -r -d '' cmd; do
  code="$(printf '%s' "$cmd" | perl "$__HOOK_LIB_DIR/shell-code-only.pl" 2>/dev/null | tr '\n' ';')"
  grep -Eq -- "$GH_WRITE_RE" <<<"$code" || continue
  # Keep body text out of jq arguments. Titles and heredocs are checked below.
  marked=0
  if [[ "$code" == *--body* || "$code" == *-F* ]] &&
    body="$(gh_pr_body_text "$cmd" "${CWD:-$PWD}")" &&
    tr '[:upper:]' '[:lower:]' <<<"$body" | sed -E "s/$NEG_RE//g" | grep -Ei "$MARK_RE" >/dev/null; then
    marked=1
  fi
  CODES="$CODES$id$TAB$marked$TAB$code
"
done < <(grep -E "gh([[:space:]]+$GH_JSON_GLOBAL_FLAGS_RE)*[[:space:]]+pr([[:space:]]+$GH_JSON_GLOBAL_FLAGS_RE)*[[:space:]]+(create|edit)" "$TRANSCRIPT" 2>/dev/null \
  | hook_jq -j --arg gflags "$GH_GLOBAL_FLAGS_RE" 'select(type == "object") | .message.content? | arrays | .[]
      | select(.type == "tool_use" and .name == "Bash")
      | (.input.command // "") as $cmd
      | select($cmd | test("\\bgh(?:\\s+" + $gflags + ")*\\s+pr(?:\\s+" + $gflags + ")*\\s+(create|edit)\\b"))
      | (.id // "" | tostring) + "\u0000" + $cmd + "\u0000"' 2>/dev/null)

# One row per candidate PR: "<n><TAB><asked 0|1><TAB><PR URL or n>".
# shellcheck disable=SC2016
ROWS="$(hook_jq -rs --arg mark "$MARK_RE" --arg neg "$NEG_RE" --arg ready "$READY_RE" --arg codes "$CODES" --arg gflags "$GH_GLOBAL_FLAGS_RE" '
  def text: if type == "string" then . elif type == "array" then map(.text? // "") | join(" ") else "" end;
  def marked: gsub($neg; ""; "i") | test($mark; "i");
  [ .[] | select(type == "object") ] as $rows
  | ([ $codes | splits("\n") | select(length > 0) | split("\t")
       | {key: .[0], value: {marked: (.[1] == "1"), code: (.[2:] | join("\t"))}} ] | from_entries) as $code
  | [ $rows[] | .message.content? | arrays | .[] ] as $blocks
  | ([ $blocks[] | select(.type == "tool_result") | {key: (.tool_use_id // "" | tostring), value: (.content | text)} ]
     | from_entries) as $results
  | [ $blocks[] | select(.type == "tool_use" and .name == "Bash")
      | (.input.command // "") as $cmd
      | ($code[.id // ""] // null) as $run
      | select($run != null)
      | select($run.marked or ($cmd | marked))
      | [ ($results[.id // ""] // "") | scan("https?://[^\\s\"]+/pull/[0-9]+") ] as $urls
      | ([ $run.code | capture("\\bgh(?:\\s+" + $gflags + ")*\\s+pr(?:\\s+" + $gflags + ")*\\s+edit(?:\\s+" + $gflags + ")*\\s+(?<n>[0-9]+)\\b")? | .n ]
         + [ $urls[] | capture("/pull/(?<n>[0-9]+)$") | .n ])[]
      | . as $n
      | {n: $n, ref: ([ $urls[] | select(endswith("/pull/" + $n)) ] | first // $n)} ] as $prs
  | [ $blocks[] | select(.type == "tool_use" and .name == "AskUserQuestion") | .input | tostring ] as $asks
  | ([ $rows[] | select(.type == "assistant") | .message.content? | text | select(length > 0) ] | last // "") as $final
  | ([ $final | splits("\n") | select(test("needed from you"; "i")) ] | join(" ")) as $needed
  | ( ( ($prs | unique_by(.n))[]
      | .n as $n
      | ("(#|/pull/|\\bPR\\s*#?|pull request\\s*#?)" + $n + "\\b") as $re
      | [ .n, (if (any($asks[]; test($re; "i")) or ($needed | test($re; "i"))) then "1" else "0" end), .ref ]
      | @tsv ),
    # A final report that leaves a PR waiting on the owner needs a merge ask:
    # an AskUserQuestion or a wrap-up ask that names merge or approval, or a
    # "Needed from you" line.
    ( ($final | gsub($neg; ""; "i") | gsub("(not|n.t|never) (yet )?(ready|awaiting|waiting)"; ""; "i")) as $f
      | select($f | test($ready; "i"))
      | [ $blocks[] | select(.type == "tool_use" and (.name | test("wrap_up$"))) | .input.ask? // "" | tostring ] as $wraps
      | [ "READY", (if (any(($asks + $wraps)[]; test("merg|approv"; "i")) or ($needed | length > 0)) then "1" else "0" end), "-" ]
      | @tsv ) )
' <"$TRANSCRIPT" 2>"${TMPDIR:-/tmp}/owner-review-jq.$$")"
jq_rc=$?
jq_err="$(head -c 300 "${TMPDIR:-/tmp}/owner-review-jq.$$" 2>/dev/null)"
rm -f "${TMPDIR:-/tmp}/owner-review-jq.$$"
if [ "$jq_rc" != 0 ]; then
  echo "owner-review-pr-needs-ask: jq rc=$jq_rc: $jq_err" >&2
  verdict_allow "$HOOK_ID" "transcript scan failed (jq rc=$jq_rc)"
fi

MISSING=""
READY_UNASKED=0
# A PR that is already merged needs no ask (#1535: edited bodies of merged
# PRs that only quote the marker). Any gh failure or other state keeps the flag.
pr_merged() { # $1 PR URL or number
  local state
  if command -v timeout >/dev/null 2>&1; then
    state="$(GH_PROMPT_DISABLED=1 timeout 5 gh pr view "$1" --json state -q .state 2>/dev/null)"
  elif command -v gtimeout >/dev/null 2>&1; then
    state="$(GH_PROMPT_DISABLED=1 gtimeout 5 gh pr view "$1" --json state -q .state 2>/dev/null)"
  else
    state="$(GH_PROMPT_DISABLED=1 gh pr view "$1" --json state -q .state 2>/dev/null)"
  fi
  [ "$state" = "MERGED" ]
}

while IFS="$TAB" read -r n asked ref; do
  [ -n "$n" ] && [ "$asked" = "0" ] || continue
  if [ "$n" = "READY" ]; then READY_UNASKED=1; continue; fi
  pr_merged "${ref:-$n}" && continue
  MISSING="${MISSING:+$MISSING, }#$n"
done <<EOF
$ROWS
EOF

STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/agentbrew/owner-review-pr-needs-ask"
COUNTER="$STATE_DIR/$SESSION_ID.blocks"

[ "$READY_UNASKED" = 1 ] && MISSING="${MISSING:+$MISSING, }ready-for-review report"
if [ -z "$MISSING" ]; then
  rm -f "$COUNTER" 2>/dev/null
  verdict_allow "$HOOK_ID" "every owner-review PR was put to the owner"
fi

mkdir -p "$STATE_DIR" 2>/dev/null
# Counter file: "<blocks> <missing set>". A new missing set starts the count again.
blocks=0
seen=""
[ -f "$COUNTER" ] && read -r blocks seen <"$COUNTER" 2>/dev/null
case "$blocks" in "" | *[!0-9]*) blocks=0 ;; esac
[ "$seen" = "$MISSING" ] || blocks=0
[ "$blocks" -ge "$MAX_BLOCKS" ] && verdict_allow "$HOOK_ID" "gave up after $MAX_BLOCKS blocks; not asked: $MISSING"
echo "$((blocks + 1)) $MISSING" >"$COUNTER" 2>/dev/null

if [ "$READY_UNASKED" = 1 ]; then
  verdict_block "$HOOK_ID" "Your last message leaves work waiting on the owner (\"ready for review\" or \"awaiting approval\") but never asks for it. Ask for merge approval now with a one-tap answer: AskUserQuestion (Merge / Not yet) or a next-step ask with a Merge button, naming each PR. On a yes, merge as soon as the hosted checks are green. Unattended run: name each PR in a \"Needed from you\" line instead.${MISSING:+ Not asked: $MISSING.}"
fi
verdict_block "$HOOK_ID" "This session marked these PRs for the owner's review but never asked the owner about them: $MISSING. Ask the owner with AskUserQuestion, one PR per question: what the PR does, what privacy code it touches, the risk, and Approve / Reject options. Merge on approve; change it on reject. If no one can answer (unattended run), name each PR in your last message's \"Needed from you\" line instead."

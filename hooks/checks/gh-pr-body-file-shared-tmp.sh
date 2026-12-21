#!/bin/bash
# agentbrew/hooks/checks/gh-pr-body-file-shared-tmp.sh
#
# **Hook**: gh-pr-body-file-shared-tmp
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: docs/hook-protocol.md "PR body files in a shared temp folder"
#
# Every agent session on a machine shares one temp folder: in the agent sandbox
# $TMPDIR is /tmp/claude-<uid> for all of them. Two sessions that both write
# $TMPDIR/pr-body.md overwrite each other, and a PR gets the other session's
# body (seen 2026-12, agentbrew #2006).
#
# Blocked: `gh pr create` / `gh pr edit` that reads its body (--body-file, -F,
# or --body "$(cat ...)") from a shared temp folder, when no part of the path
# below that folder looks unique. Shared temp folders: $TMPDIR, /tmp, /var/tmp
# and the macOS per-user /var/folders/*/*/T.
# Allowed: a path with a mktemp name, a mktemp -d folder or a session id in it;
# a path outside the temp folders; a path the hook cannot read (a variable set
# in another command, an expansion, stdin).
# Known limits (it catches mistakes, not evasion): a name with a long run of
# mixed letters and digits counts as unique; -F counts only before a ; & or |.
# **Bypass**: `HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP=1`
# Test: bash gh-pr-body-file-shared-tmp.test.sh

set -euo pipefail

__HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -d "$__HOOK_DIR/lib" ]; then __HOOK_LIB_DIR="$__HOOK_DIR/lib"; else __HOOK_LIB_DIR="$__HOOK_DIR/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$__HOOK_LIB_DIR/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$__HOOK_LIB_DIR/verdict.sh"
# shellcheck source=../lib/gh-pr-body-from-command.sh
source "$__HOOK_LIB_DIR/gh-pr-body-from-command.sh"

readonly HOOK_ID="gh-pr-body-file-shared-tmp"

if [ "${HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP=1"
fi

INPUT="$(read_hook_stdin)"
HOOK_TOOL_NAME="$(json_get "$INPUT" '.tool_name')"
if [ "$HOOK_TOOL_NAME" != "Bash" ]; then
  verdict_bypass "$HOOK_ID" "tool $HOOK_TOOL_NAME is not Bash"
fi

COMMAND="$(json_get "$INPUT" '.tool_input.command')"
if [ -z "$COMMAND" ]; then
  verdict_bypass "$HOOK_ID" "no command"
fi

# Act only on a real `gh pr create|edit` command, not a quoted mention.
if ! gh_in_command_position "$COMMAND" 'pr[[:space:]]+(create|edit)'; then
  verdict_bypass "$HOOK_ID" "not gh pr create/edit"
fi

# strip_quotes TEXT: print TEXT without one pair of surrounding quotes.
strip_quotes() {
  local text="$1"
  case "$text" in
    \"*\") text="${text#\"}"; text="${text%\"}" ;;
    \'*\') text="${text#\'}"; text="${text%\'}" ;;
  esac
  printf '%s' "$text"
}

if [[ "$COMMAND" == *'<<'* ]]; then
  COMMAND="$(gh_command_without_heredocs "$COMMAND")"
fi
NL=$'\n'
# Join backslash-continued lines, so the flag is on the line of its command.
CMD="${COMMAND//\\$NL/ }"

# The regular expressions live in variables: bash 3.2 reads them reliably
# only that way. WORD is one shell word: quoted, or bare up to a separator.
GH="gh([[:space:]]+$GH_GLOBAL_FLAGS_RE)*[[:space:]]+pr([[:space:]]+$GH_GLOBAL_FLAGS_RE)*[[:space:]]+(create|edit)"
WORD="(\"[^\"$NL]*\"|'[^'$NL]*'|[^[:space:];|&)]+)"
LONG_FLAG_RE="$GH([[:space:]][^$NL]*)?[[:space:]]--body-file(=|[[:space:]]+)$WORD"
SHORT_FLAG_RE="$GH([[:space:]][^$NL;|&]*)?[[:space:]]-F[[:space:]]*$WORD"
CAT_RE="$GH([[:space:]][^$NL]*)?[[:space:]](--body|-b)(=|[[:space:]]+)\"?\\\$\\((cat[[:space:]]+|<[[:space:]]*)$WORD"

ARG=""
if [[ "$CMD" =~ $LONG_FLAG_RE ]]; then
  ARG="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"
elif [[ "$CMD" =~ $SHORT_FLAG_RE ]]; then
  ARG="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"
elif [[ "$CMD" =~ $CAT_RE ]]; then
  ARG="${BASH_REMATCH[${#BASH_REMATCH[@]}-1]}"
fi
if [ -z "$ARG" ]; then
  verdict_allow "$HOOK_ID" "no body file"
fi
ARG="$(strip_quotes "$ARG")"

# A plain variable: read its value when this command sets it.
VAR_RE='^\$\{?([[:alpha:]_][[:alnum:]_]*)\}?$'
if [[ "$ARG" =~ $VAR_RE ]] && [ "${BASH_REMATCH[1]}" != "TMPDIR" ]; then
  ASSIGN_RE="(^|[;&|([:space:]])${BASH_REMATCH[1]}=$WORD"
  if ! [[ "$CMD" =~ $ASSIGN_RE ]]; then
    verdict_allow "$HOOK_ID" "body file is a variable set elsewhere"
  fi
  ARG="$(strip_quotes "${BASH_REMATCH[2]}")"
fi

# `$TMPDIR` in the command is the temp folder this hook has, or /tmp.
HOOK_TMP="${TMPDIR:-/tmp}"
case "$ARG" in
  '${TMPDIR'*'}'*) FILE="$HOOK_TMP/${ARG#*\}}" ;;
  '$TMPDIR/'*) FILE="$HOOK_TMP/${ARG#*/}" ;;
  *) FILE="$ARG" ;;
esac

# Any other expansion makes the path unknown. A path that is not absolute
# belongs to the working folder.
case "$FILE" in
  *'$'* | *'`'*) verdict_allow "$HOOK_ID" "body file path has an expansion" ;;
  /*) ;;
  *) verdict_allow "$HOOK_ID" "body file is not in a shared temp folder" ;;
esac

# normalize_path PATH: no doubled or trailing slash, no macOS /private prefix.
normalize_path() {
  local path="$1" slash=/
  # bash 3.2 keeps a backslash that is written in the replacement text.
  while [[ "$path" == *//* ]]; do path="${path//\/\//$slash}"; done
  path="${path%/}"
  case "$path" in
    /private/tmp | /private/tmp/* | /private/var/*) path="${path#/private}" ;;
  esac
  printf '%s' "$path"
}
FILE="$(normalize_path "$FILE")"
HOOK_TMP="$(normalize_path "$HOOK_TMP")"
# A TMPDIR of `/` must not make every absolute path a temp path.
[ -n "$HOOK_TMP" ] || HOOK_TMP=/tmp

# BELOW is the part of the path that must hold a unique name.
case "$FILE" in
  /tmp/*) BELOW="${FILE#/tmp/}" ;;
  /var/tmp/*) BELOW="${FILE#/var/tmp/}" ;;
  /var/folders/*/*/T/*) BELOW="${FILE#/var/folders/*/*/T/}" ;;
  "$HOOK_TMP"/*) BELOW="${FILE#/}" ;;
  *) verdict_allow "$HOOK_ID" "body file is not in a shared temp folder" ;;
esac

# A unique name has a run of 6 or more letters and digits that mixes digits
# with letters, or upper case with lower case: a mktemp name (tmp.Xk3LmQ9aZp),
# a session id, a per-session folder. Words and plain numbers are fixed names.
for run in ${BELOW//[^[:alnum:]]/ }; do
  [ "${#run}" -ge 6 ] || continue
  if [[ "$run" =~ [[:digit:]] && "$run" =~ [[:alpha:]] ]] || [[ "$run" =~ [[:upper:]] && "$run" =~ [[:lower:]] ]]; then
    verdict_allow "$HOOK_ID" "body file path has a unique name"
  fi
done

verdict_block "$HOOK_ID" "the PR body file $ARG has a fixed name in a temp folder that every agent session on this machine shares. Another session can overwrite it, and the PR gets that session's body.
Write the body to a path that only this session owns:
  - body=\"\$(mktemp \"\${TMPDIR:-/tmp}/pr-body.XXXXXXXX\")\", then --body-file \"\$body\"
  - or a file in the session scratchpad folder, or in a mktemp -d folder
Bypass: HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP=1."

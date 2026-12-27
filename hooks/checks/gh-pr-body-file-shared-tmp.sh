#!/bin/bash
# agentbrew/hooks/checks/gh-pr-body-file-shared-tmp.sh
#
# **Hook**: gh-pr-body-file-shared-tmp
# **Event**: PreToolUse on Bash
# **Verdict**: block
# **Source rule**: docs/hook-protocol.md "PR body files in a shared temp folder" (#2504)
#
# A shell outside the sandbox can expand TMPDIR to a different folder.
# Check file arguments before gh can read another session's text.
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
COMMAND="${COMMAND//\\$'\n'/}"
case "$COMMAND" in
  *'gh '* | *$'gh\t'*) ;;
  *) verdict_bypass "$HOOK_ID" "no gh command" ;;
esac

# Ignore example commands in quotes, comments and heredoc bodies.
SHELL_CODE="$(perl "$__HOOK_LIB_DIR/shell-code-only.pl" <<<"$COMMAND")"
if [[ "$COMMAND" == *'<<'* ]]; then
  COMMAND="$(gh_command_without_heredocs "$COMMAND")"
fi
SESSION_ID="$(json_get "$INPUT" '.session_id')"
NL=$'\n'

unquote_path() {
  case "$1" in
    \"*\" | \'*\') printf '%s' "${1:1:${#1}-2}" ;;
    *) printf '%s' "$1" ;;
  esac
}

normalize_path() {
  local path="$1" slash=/
  # Bash 3.2 keeps a backslash in replacement text.
  while [[ "$path" == *//* ]]; do path="${path//\/\//$slash}"; done
  while [[ "$path" == */./* ]]; do path="${path//\/\.\//$slash}"; done
  path="${path%/}"
  case "$path" in
    /private/tmp | /private/tmp/* | /private/var/*) path="${path#/private}" ;;
  esac
  printf '%s' "$path"
}
HOOK_TMP="$(normalize_path "${TMPDIR:-/tmp}")"
[ -n "$HOOK_TMP" ] || HOOK_TMP=/tmp

# A fresh directory qualifies if a preceding command writes the file.
written_in_fresh_dir() {
  local name="$2" path="$3" remaining target write match
  local redirect="(^|[;&$NL])([[:blank:]]*$GH_WORD_RE+)*([[:blank:]]*<<-?[[:blank:]]*$GH_WORD_RE)?[[:blank:]]*>>?[[:blank:]]*$GH_WORD_RE([[:space:];&<>]|$)"
  local copy="((^|[;&|$NL])[[:blank:]]*cp[[:blank:]]+$GH_WORD_RE|\|[[:blank:]]*tee)[[:blank:]]+${GH_WORD_RE}[[:blank:]]*([;&|<>$NL]|$)"
  case "$path" in
    '' | */../* | */.. | *'$'* | *'`'*) return 1 ;;
  esac
  for write in "$redirect" "$copy"; do
    remaining="$1"
    while [[ "$remaining" =~ $write ]]; do
      match="${BASH_REMATCH[0]}"
      target="${BASH_REMATCH[${#BASH_REMATCH[@]}-2]}"
      case "$target" in
        \'*) ;;
        *)
          target="$(unquote_path "$target")"
          if [ "$target" = "\$$name$path" ] || [ "$target" = "\${$name}$path" ]; then
            return 0
          fi
          ;;
      esac
      remaining="${remaining#*"$match"}"
    done
  done
  return 1
}

check_path() {
  local raw="$1" before="$2" retry_flag="$3" path name suffix assign value after
  # Match literal shell syntax.
  # shellcheck disable=SC2016
  local variable='^\$(\{([A-Za-z_][A-Za-z_0-9]*)\}|([A-Za-z_][A-Za-z_0-9]*))(/.*)?$'
  # shellcheck disable=SC2016
  local temp_variable='^\$(TMPDIR(/|$)|\{TMPDIR([^[:alnum:]_}][^}]*)?\})'
  local fresh='"?\$\([[:blank:]]*mktemp[[:blank:]]+(-d|--directory)'"([[:blank:]]+$GH_WORD_RE+)*"'[[:blank:]]*\)"?'
  local dry_run="[[:blank:]]+['\"]?(-u|--dry-run)['\"]?([[:blank:])]|$)"

  path="$(unquote_path "$raw")"
  case "$raw" in
    \'*\') ;;
    *)
      if [[ "$path" =~ $variable ]]; then
        name="${BASH_REMATCH[2]:-${BASH_REMATCH[3]}}"
        suffix="${BASH_REMATCH[4]}"
        if [ "$name" != TMPDIR ]; then
          assign="(^|.*[;&$NL])[[:blank:]]*(export[[:blank:]]+)?$name=($fresh|$GH_WORD_RE)"
          # Read the last preceding binding. Keep the write scan after it.
          if [[ "$before" =~ $assign ]]; then
            value="${BASH_REMATCH[3]}"
            after="${before#"${BASH_REMATCH[0]}"}"
            if [[ "$value" =~ ^$fresh$ ]]; then
              if [[ ! "$value" =~ $dry_run ]] && written_in_fresh_dir "$after" "$name" "$suffix"; then
                return 0
              fi
              block_path "$retry_flag"
            fi
            path="$(unquote_path "$value")$suffix"
          fi
        fi
      fi
      # The hook and gh may see different values. Match the reference itself.
      if [[ "$path" =~ $temp_variable ]]; then block_path "$retry_flag"; fi
      ;;
  esac

  path="$(normalize_path "$path")"
  case "$path" in
    /tmp | /tmp/* | /var/tmp | /var/tmp/* | /var/folders/*/*/T | /var/folders/*/*/T/* | "$HOOK_TMP" | "$HOOK_TMP"/*) ;;
    *) return 0 ;;
  esac

  # The current session's literal scratchpad can live inside /tmp.
  case "$raw:$path" in
    *'$'* | *'`'* | */../* | */..) ;;
    *)
      if [ -n "$SESSION_ID" ] && [[ "$path" == */"$SESSION_ID"/scratchpad/* ]]; then
        return 0
      fi
      ;;
  esac
  block_path "$retry_flag"
}

block_path() {
  # The caller supplies a fixed option. Never echo a path from the command.
  verdict_block "$HOOK_ID" "A shared temporary path can make gh read another session's file.
Nothing in this call ran. Write the content in your session's scratchpad. Keep the same gh operation and target. Replace the file argument with $1 and the file's literal absolute path.
Example: $1 /path/to/your/session/scratchpad/content
Use your actual scratchpad path. For a one-call temporary file, create a fresh mktemp -d folder, write the file there and call gh in the same Bash tool call.
Bypass: HOOK_BYPASS_GH_PR_BODY_FILE_SHARED_TMP=1."
}

check_arguments() {
  local remaining="$COMMAND" prior="" subcommand="$1" options="$2"
  local start="(^|[;&|($NL])[[:blank:]]*([A-Za-z_][A-Za-z0-9_]*=$GH_WORD_RE+[[:blank:]]+)*"
  gh_in_command_position "$SHELL_CODE" "$subcommand" || return 0
  while gh_file_argument "$remaining" "$subcommand" "$options" "$start"; do
    check_path "$GH_FILE_WORD" "$prior$GH_FILE_BEFORE" "$3"
    prior="$prior${remaining%"$GH_FILE_REST"}"
    remaining="$GH_FILE_REST"
  done
}

INLINE_CAT='((--body|-b)(=|[[:blank:]]+)"?\$\((cat[[:blank:]]+|<[[:blank:]]*))'
check_arguments '(pr|issue)[[:space:]]+(create|edit|comment|review|merge|close|reopen)' "($GH_BODY_FILE_FLAG_RE|$INLINE_CAT)" --body-file
check_arguments 'release[[:space:]]+(create|edit)' '(--notes-file(=|[[:blank:]]+)|-F=?[[:blank:]]*)' --notes-file
check_arguments 'api' '(--input(=|[[:blank:]]+))' --input
verdict_allow "$HOOK_ID" "no shared temp file"

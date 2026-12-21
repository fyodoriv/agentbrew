#!/bin/bash
# shellcheck shell=bash
# agentbrew/hooks/lib/gh-pr-body-from-command.sh
#
# Shared helpers for hooks that check `gh pr ...` shell commands.

# One shell word: double-quoted, single-quoted, or bare up to a shell separator.
GH_WORD_RE="(\"[^\"]*\"|'[^']*'|[^[:space:];|&()<>\"']+)"
# gh global flags (-R X, -RX, -R=X, --repo X, --repo=X, --flag[=value]) may sit
# between gh and its subcommand, or between pr and its action.
GH_GLOBAL_FLAGS_RE="(-R=?[[:space:]]*$GH_WORD_RE|--[A-Za-z][A-Za-z-]*(=$GH_WORD_RE|[[:space:]]+$GH_WORD_RE)?)"
# In a raw JSONL transcript line, quotes inside the command are backslash-escaped,
# so the bare-word form also admits double quotes. Used by sourcing Stop hooks.
# shellcheck disable=SC2034
GH_JSON_WORD_RE="(\"[^\"]*\"|'[^']*'|[^[:space:];|&()<>']+)"
# shellcheck disable=SC2034
GH_JSON_GLOBAL_FLAGS_RE="(-R=?[[:space:]]*$GH_JSON_WORD_RE|--[A-Za-z][A-Za-z-]*(=$GH_JSON_WORD_RE|[[:space:]]+$GH_JSON_WORD_RE)?)"

# Keep quoted arguments intact when removing heredocs for flag checks.
gh_command_without_heredocs() {
  perl "$__HOOK_LIB_DIR/shell-code-only.pl" --gh-command <<<"$1"
}

# gh_in_command_position COMMAND SUBCOMMAND_ERE
# Succeeds when `gh [global flags] <subcommand>` runs as a command: at a line
# start, or after ; & | ( or $(, with optional VAR=value prefixes. A mention
# inside quoted text (an echo, a Python string) does not match.
# Example: gh_in_command_position "$COMMAND" 'pr[[:space:]]+(create|edit)'
gh_in_command_position() {
  local command="$1"
  local subcommand="$2"
  if [[ "$command" == *'<<'* ]]; then
    command="$(gh_command_without_heredocs "$command")"
  fi
  local gap="([[:space:]]+$GH_GLOBAL_FLAGS_RE)*[[:space:]]+"
  # Allow global flags at each [[:space:]]+ gap in the subcommand pattern.
  # Split on the quoted literal: ${var//pat/repl} would expand & in $gap on bash 5.2.
  local rest="$subcommand" rebuilt=""
  while [[ "$rest" == *"[[:space:]]+"* ]]; do
    rebuilt="${rebuilt}${rest%%"[[:space:]]+"*}${gap}"
    rest="${rest#*"[[:space:]]+"}"
  done
  subcommand="${rebuilt}${rest}"
  grep -qE "(^|[;&|(]|\\\$\\()[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*gh${gap}${subcommand}\\b" <<<"$command"
}

# A create anywhere in a chain still needs a body. Check flags before
# reading files so an empty body or unreadable file still gets checked.
gh_pr_edit_without_body() {
  local command="$1"
  if ! gh_in_command_position "$command" 'pr[[:space:]]+edit' ||
    gh_in_command_position "$command" 'pr[[:space:]]+create'; then
    return 1
  fi
  if [[ "$command" == *'<<'* ]]; then
    command="$(gh_command_without_heredocs "$command")"
  fi
  hook_python -c '
import shlex
import sys

command = sys.stdin.read().replace("\\\n", "")
lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
lexer.whitespace_split = True
lexer.commenters = ""
try:
    for word in lexer:
        if word.startswith(("-b", "-F")) or word.partition("=")[0] in ("--body", "--body-file", "--attach"):
            sys.exit(1)
except ValueError:
    sys.exit(1)
' <<<"$command"
}

# gh_pr_inline_flag_body COMMAND
# Prints the literal value of -b, -bTEXT, --body TEXT or --body=TEXT in the
# first `gh pr create|edit` command. Fails for no body or a `$` expansion.
gh_pr_inline_flag_body() {
  hook_python -c '
import re
import shlex
import sys

command = sys.stdin.read().replace("\\\n", "")
lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
lexer.whitespace_split = True
lexer.commenters = ""
try:
    words = list(lexer)
except ValueError:
    sys.exit(1)
start = next((i for i in range(len(words) - 1) if words[i] == "pr" and words[i + 1] in ("create", "edit")), None)
if start is None:
    sys.exit(1)
rest = words[start + 2:]
for i, word in enumerate(rest):
    if word in (";", "&&", "||", "|", "&", ")"):
        break
    match = re.fullmatch(r"(?:--body=(.*)|-b=?(.+))", word, re.S)
    if match:
        value = match[1] if match[1] is not None else match[2]
    elif word in ("-b", "--body") and i + 1 < len(rest):
        value = rest[i + 1]
    else:
        continue
    if value.startswith("$"):
        sys.exit(1)
    sys.stdout.write(value)
    sys.exit(0)
sys.exit(1)
' <<<"$1"
}

# gh_pr_inline_body COMMAND REPO_DIR MODE
# Return 1 for no body and 2 for an expansion we cannot inspect. Never
# evaluate shell input. Single-quoted arguments are literal.
gh_pr_inline_body() {
  local command="$1" repo_dir="$2" mode="$3"
  local body file
  if [[ "$command" == *'<<'* ]]; then
    if perl "$__HOOK_LIB_DIR/shell-code-only.pl" --gh-body <<<"$command"; then
      return 0
    fi
    command="$(gh_command_without_heredocs "$command")"
  fi
  local cat_pattern='^\$\(cat[[:blank:]]+([[:alnum:]_./][[:alnum:]_./+-]*)[[:blank:]]*\)$'
  body="$(printf '%s' "$command" | sed -nE 's/.*--body[[:space:]]+"([^"]*)".*/\1/p' | head -1)"
  if [[ "$body" == '$'* ]]; then
    [[ "$body" =~ $cat_pattern ]] || return 2
    file="${BASH_REMATCH[1]}"
    [[ "$file" == /* ]] || file="$repo_dir/$file"
    [ -f "$file" ] && [ -r "$file" ] || return 2
    cat "$file" || return 2
    return 0
  fi
  if [ -z "$body" ]; then
    body="$(printf '%s' "$command" | sed -nE "s/.*--body[[:space:]]+'([^']*)'.*/\1/p" | head -1)"
  fi
  # Short and equals forms (-b TEXT, -bTEXT, --body=TEXT) and a multi-line
  # quoted value: read the shell word without running it.
  if [ -z "$body" ]; then
    body="$(gh_pr_inline_flag_body "$command")" || body=""
  fi
  # A multi-line body (such as a heredoc) is present in the command itself.
  if [ -z "$body" ] && [[ "$mode" == raw || "$command" == *$'\n'* ]] && grep -qE -- '--body([[:space:]]|=)' <<<"$command"; then
    body="$command"
  fi
  [ -n "$body" ] || return 1
  if [ "$mode" = raw ]; then
    printf '%s' "$body"
  else
    printf '%s' "$body" | sed 's/\\n/\n/g'
  fi
}

# gh_pr_body_from_command COMMAND [REPO_DIR]
gh_pr_body_from_command() {
  gh_pr_inline_body "$1" "${2:-$PWD}" expanded
}

# gh_pr_body_file COMMAND REPO_DIR
# Resolve a readable file without running shell input. Only unquoted ~ and
# known directory prefixes outside single quotes can expand.
gh_pr_body_file() {
  local command="$1" repo_dir="$2" file
  if [[ "$command" == *'<<'* ]]; then
    command="$(gh_command_without_heredocs "$command")"
  fi
  # Stay within the PR command. A later grep -F takes a pattern, not a body.
  local prefix="gh([[:blank:]]+$GH_GLOBAL_FLAGS_RE)*[[:blank:]]+pr([[:blank:]]+$GH_GLOBAL_FLAGS_RE)*[[:blank:]]+(create|edit)([[:blank:]]+$GH_WORD_RE+)*[[:blank:]]+"
  local flag="${prefix}(--body-file(=|[[:blank:]]+)|-F=?[[:blank:]]*)$GH_WORD_RE([[:space:];|&)<>]|$)"
  command="${command//\\$'\n'/}"
  [[ "$command" =~ $flag ]] || return 1
  # The file word is the group before the closing delimiter group.
  file="${BASH_REMATCH[${#BASH_REMATCH[@]}-2]}"
  case "$file" in
    \'*\') file="${file:1:${#file}-2}" ;;
    *)
      case "$file" in
        \"*\") file="${file:1:${#file}-2}" ;;
        \~/*) file="$HOME/${file#*/}" ;;
      esac
      # shellcheck disable=SC2016
      case "$file" in
        '$TMPDIR/'* | '${TMPDIR}/'*) [ -n "${TMPDIR:-}" ] || return 1; file="$TMPDIR/${file#*/}" ;;
        '$HOME/'* | '${HOME}/'*) file="$HOME/${file#*/}" ;;
        *'$'* | *'`'*) return 1 ;;
      esac
      ;;
  esac
  case "$file" in
    '' | - | /dev/stdin) return 1 ;;
    /*) ;;
    *) file="${repo_dir:-$PWD}/$file" ;;
  esac
  [ -f "$file" ] && [ -r "$file" ] || return 1
  printf '%s' "$file"
}

# gh_pr_body_or_file COMMAND REPO_DIR
# Prints the PR body for checks that read it line by line: a readable
# --body-file, else gh_pr_body_from_command (inline --body with \n expanded,
# or the whole command for a multi-line --body). Fails when neither exists.
gh_pr_body_or_file() {
  local file
  if file="$(gh_pr_body_file "$1" "$2")"; then
    cat "$file"
    return 0
  fi
  gh_pr_body_from_command "$1" "$2"
}

# gh_pr_body_text COMMAND REPO_DIR
# Prints the PR body: a readable --body-file (relative paths resolve against
# REPO_DIR), else the inline --body, else (for a multi-line --body such as a
# heredoc) the whole command. It prints the text raw; the caller expands \n.
gh_pr_body_text() {
  local file
  if file="$(gh_pr_body_file "$1" "$2")"; then
    cat "$file"
    return 0
  fi
  gh_pr_inline_body "$1" "$2" raw
}

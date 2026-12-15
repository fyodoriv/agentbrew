#!/bin/bash
# shellcheck shell=bash
# agentbrew/hooks/lib/gh-pr-body-from-command.sh
#
# Shared helpers for hooks that check `gh pr ...` shell commands.

# gh_in_command_position COMMAND SUBCOMMAND_ERE
# Succeeds when `gh <subcommand>` runs as a command: at a line start, or after
# ; & | ( or $(, with optional VAR=value prefixes. A mention inside quoted text
# (an echo, a Python string) does not match.
# Example: gh_in_command_position "$COMMAND" 'pr[[:space:]]+(create|edit)'
gh_in_command_position() {
  local command="$1"
  local subcommand="$2"
  grep -qE "(^|[;&|(]|\\\$\\()[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*gh[[:space:]]+${subcommand}\\b" <<<"$command"
}

# A create anywhere in a chain
# still needs a body. Check flags before reading files so an empty body or
# an unreadable file never counts as a metadata edit.
gh_pr_edit_without_body() {
  local command="$1"
  if ! gh_in_command_position "$command" 'pr[[:space:]]+edit' ||
    gh_in_command_position "$command" 'pr[[:space:]]+create'; then
    return 1
  fi
  hook_python -c '
import shlex
import sys

lexer = shlex.shlex(sys.stdin.read().replace("\\\n", ""), posix=True, punctuation_chars=True)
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

# gh_pr_body_from_command COMMAND
# Prints the inline --body text, with literal \n turned into newlines. A
# multi-line --body (for example a heredoc) defeats the one-line parse, so it
# then prints the whole command, which holds the body verbatim.
gh_pr_body_from_command() {
  local command="$1"
  local body
  body="$(printf '%s' "$command" | sed -nE 's/.*--body[[:space:]]+"([^"]*)".*/\1/p' | head -1)"
  if [ -z "$body" ]; then
    body="$(printf '%s' "$command" | sed -nE "s/.*--body[[:space:]]+'([^']*)'.*/\1/p" | head -1)"
  fi
  if [ -z "$body" ] && [[ "$command" == *$'\n'* ]] && grep -qE -- '--body([[:space:]]|=)' <<<"$command"; then
    body="$command"
  fi
  if [ -z "$body" ]; then
    return 1
  fi
  printf '%s' "$body" | sed 's/\\n/\n/g'
}

# gh_pr_body_file COMMAND REPO_DIR
# Prints the path of a readable --body-file (quoted or unquoted, with `=` or a
# space). A relative path resolves against REPO_DIR. Fails when there is no
# --body-file, it is `-` (stdin), or the file cannot be read.
gh_pr_body_file() {
  local command="$1"
  local repo_dir="$2"
  local file
  file="$(printf '%s' "$command" | sed -nE "s/.*--body-file(=|[[:space:]]+)\"([^\"]*)\".*/\2/p" | head -1)"
  if [ -z "$file" ]; then
    file="$(printf '%s' "$command" | sed -nE "s/.*--body-file(=|[[:space:]]+)'([^']*)'.*/\2/p" | head -1)"
  fi
  if [ -z "$file" ]; then
    file="$(printf '%s' "$command" | sed -nE "s/.*--body-file(=|[[:space:]]+)([^[:space:]]+).*/\2/p" | head -1)"
  fi
  if [ -z "$file" ] || [ "$file" = "-" ]; then
    return 1
  fi
  if [ "${file#/}" = "$file" ]; then
    file="$repo_dir/$file"
  fi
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
  gh_pr_body_from_command "$1"
}

# gh_pr_body_text COMMAND REPO_DIR
# Prints the PR body: a readable --body-file (relative paths resolve against
# REPO_DIR), else the inline --body, else (for a multi-line --body such as a
# heredoc) the whole command. It prints the text raw; the caller expands \n.
gh_pr_body_text() {
  local command="$1"
  local repo_dir="$2"
  local file body=""
  if file="$(gh_pr_body_file "$command" "$repo_dir")"; then
    cat "$file"
    return 0
  fi

  body=$(printf '%s' "$command" | sed -nE "s/.*--body[[:space:]]+\"([^\"]*)\".*/\1/p" | head -1)
  if [ -z "$body" ]; then
    body=$(printf '%s' "$command" | sed -nE "s/.*--body[[:space:]]+'([^']*)'.*/\1/p" | head -1)
  fi
  if [ -z "$body" ] && grep -qE -- '--body([[:space:]]|=)' <<<"$command"; then
    body="$command"
  fi
  if [ -z "$body" ]; then
    return 1
  fi
  printf '%s' "$body"
}

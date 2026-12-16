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

# A create anywhere in a chain still needs a body. Check flags before
# reading files so an empty body or unreadable file still gets checked.
gh_pr_edit_without_body() {
  local command="$1"
  if ! gh_in_command_position "$command" 'pr[[:space:]]+edit' ||
    gh_in_command_position "$command" 'pr[[:space:]]+create'; then
    return 1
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

# Parse shell words without executing them. Return 1 for an absent body or
# unreadable body file, 2 for an unknown inline expansion (see skill checks).
gh_pr_extract_body() {
  hook_python - "${2:-$PWD}" "$3" 3<<<"$1" <<'PY'
import os
import re
import shlex
import sys
from pathlib import Path

repo, mode = sys.argv[1:]
command = os.fdopen(3).read().replace("\\\n", "")


def heredoc(text):
    marker = re.match(r"""<<(-?)[ \t]*(['"]?)([\w.-]+)\2[ \t]*\n""", text)
    if not marker:
        sys.exit(1)
    lines = []
    for line in text[marker.end():].split("\n"):
        if marker[1]:
            line = line.lstrip("\t")
        if line == marker[3]:
            return "\n".join(lines)
        lines.append(line)
    sys.exit(1)


def read_file(name, status=1):
    path = Path(repo) / name
    if not path.is_file():
        sys.exit(status)
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        sys.exit(status)


def extract(flag, value, raw, rest):
    literal = raw.startswith("'")
    if flag in ("-F", "--body-file"):
        if value == "-":
            return heredoc(rest.lstrip(" \t"))
        if raw.startswith("~/"):
            value = os.path.expanduser(value)
        elif not literal:
            prefix = re.match(r"\$(HOME|TMPDIR)/|\$\{(HOME|TMPDIR)\}/", value)
            if prefix:
                root = os.getenv(prefix[1] or prefix[2])
                if not root:
                    sys.exit(1)
                value = root + "/" + value[prefix.end():]
        return read_file(value)

    if not literal and value.startswith("$"):
        if value.startswith("$(cat <<"):
            return heredoc(value[6:])
        cat = re.fullmatch(r"\$\(cat[ \t]+([\w./][\w./+-]*)[ \t]*\)", value)
        if not cat:
            sys.exit(2)
        return read_file(cat[1], 2)
    return value.replace("\\n", "\n") if mode == "expanded" else value


def body():
    lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    # Ignore flags on earlier commands such as grep -F.
    for token in lexer:
        if token == "gh" and lexer.get_token() == "pr" and lexer.get_token() in ("create", "edit"):
            break
    # Keep the original quote on the argument to distinguish literal $ names.
    while True:
        start = lexer.instream.tell()
        word = lexer.get_token()
        if word is None or word in (";", "&&", "||", "|", "&", ")"):
            sys.exit(1)
        match = re.fullmatch(r"(--body-file|--body|-F|-b)(?:=(.*))?", word, re.S)
        if match:
            flag, value = match.groups()
        elif word.startswith(("-b", "-F")):
            flag, value = word[:2], word[2:]
        else:
            continue
        if value is None:
            start = lexer.instream.tell()
            value = lexer.get_token()
            if value is None:
                sys.exit(1)
            raw = command[start:].lstrip()
        else:
            raw = command[start:].lstrip()[len(flag):].lstrip("=")
        return extract(flag, value, raw, command[lexer.instream.tell():])


try:
    sys.stdout.write(body())
except ValueError:
    sys.exit(1)
PY
}

gh_pr_body_or_file() {
  gh_pr_extract_body "$1" "$2" expanded
}

gh_pr_body_text() {
  gh_pr_extract_body "$1" "$2" raw
}

"""Inspect literal Git arguments for one Bash hook call without running them."""

import os
import re
import shlex
import sys


# Skip quoted and escaped text before looking for command boundaries.
SHELL = re.compile(
    r"""'[^']*'|"(?:\\.|[^"\\])*"|\\.|(?P<end>(?:^|(?<=[\s;&|()]))\#[^\n]*|[;&|()\n])""",
    re.DOTALL,
)
GIT_VALUES = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"}
BLOCKED_FLAGS = {
    "no-git-add-all": {
        "add": ({"--all", "--update"}, "Au"),
        "commit": ({"--all"}, "a"),
    },
    "no-commit-no-verify": {"commit": ({"--no-verify"}, "n")},
}
ADD_VALUES = {"--pathspec-from-file", "--chmod"}
COMMIT_VALUES = {
    "--message", "--file", "--reuse-message", "--reedit-message", "--author",
    "--date", "--template", "--fixup", "--squash", "--trailer", "--cleanup",
    "--pathspec-from-file",
}


def violates_policy(words, policy):
    args = iter(words)
    for word in args:
        if re.match(r"[a-zA-Z_][a-zA-Z_0-9]*=", word):
            continue
        if os.path.basename(word) in {"env", "command", "sudo", "exec", "time", "!", "if", "then", "do"}:
            continue
        if os.path.basename(word) != "git":
            return False
        break
    else:
        return False

    for action in args:
        if action in GIT_VALUES:
            next(args, None)
        elif not action.startswith("-"):
            break
    else:
        return False
    if action not in BLOCKED_FLAGS[policy]:
        return False

    long_flags, short_flags = BLOCKED_FLAGS[policy][action]
    adding = action == "add"
    values = ADD_VALUES if adding else COMMIT_VALUES
    options = True
    for word in args:
        if not options or not word.startswith("-"):
            if adding and word in (".", "./", ":/"):
                return True
        elif word == "--":
            options = False
        elif word.startswith("--"):
            if word in long_flags:
                return True
            if word in values:
                next(args, None)
        else:
            for i, flag in enumerate(word[1:], 2):
                if flag in short_flags:
                    return True
                # The rest of -mdata is a message. -S and -u take optional
                # attached values, so they never consume the following word.
                if not adding and flag in "mFcCtSu":
                    if i == len(word) and flag not in "Su":
                        next(args, None)
                    break
    return False


def blocked(source, policy):
    start = 0
    for match in SHELL.finditer(source + "\n"):
        if match["end"] is None:
            continue
        segment = source[start:match.start()].replace("\\\n", "")
        start = match.end()
        if "git" not in segment:
            continue
        lexer = shlex.shlex(segment, posix=True, punctuation_chars="<>")
        lexer.whitespace_split = True
        lexer.commenters = ""
        try:
            if violates_policy(lexer, policy):
                return True
        except ValueError:
            # Skip incomplete quotes without dropping subsequent commands.
            continue
    return False


if __name__ == "__main__":
    print("block" if blocked(sys.stdin.read(), sys.argv[1]) else "allow")

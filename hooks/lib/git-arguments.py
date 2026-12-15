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

    hooks_override = False
    for action in args:
        if action in GIT_VALUES:
            value = next(args, "")
            if action not in ("-c", "--config-env"):
                continue
        elif action.startswith("-c"):
            value = action[2:]
        elif action.startswith("--config-env="):
            value = action.partition("=")[2]
        elif not action.startswith("-"):
            break
        else:
            continue
        if value.partition("=")[0].strip().lower() == "core.hookspath":
            hooks_override = True
    else:
        return False

    adding = action == "add"
    if policy == "no-commit-no-verify":
        if action != "commit":
            return False
        if hooks_override:
            return True
        long_flags = {"--no-verify"}
        short_flags = "n"
    elif action in ("add", "commit"):
        long_flags = {"--all", "--update"} if adding else {"--all"}
        short_flags = "Au" if adding else "a"
    else:
        return False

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

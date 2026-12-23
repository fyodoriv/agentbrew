"""Read a literal draft from one supported posting command without running it."""

import re
import shlex
import sys
from pathlib import Path


# Quotes and escapes are opaque to the command separators. Reject shell
# constructs that could change what runs or what text the command receives.
SHELL_TOKEN = re.compile(
    r"""(?P<quote>'[^']*'|"(?:[^"\\$`]|\\[^$`\n])*")"""
    r"""|(?P<escape>\\[\s\S])|(?P<separator>&&|\|\||[;\n|])"""
    r"""|(?P<unclear>["'$`#&<>(){}*?\[~])"""
)
CONTROL_WORDS = {
    "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done",
    "case", "esac", "select", "function", "!",
}


def split_commands(command):
    commands = []
    start = 0
    pieces = []
    needs_command = False
    for token in SHELL_TOKEN.finditer(command):
        kind = token.lastgroup
        if kind == "unclear":
            raise ValueError("unsupported shell syntax")
        if kind == "separator" or token[0] == "\\\n":
            pieces.append(command[start:token.start()])
            start = token.end()
            if kind == "separator":
                words = shlex.split("".join(pieces))
                if words:
                    commands.append(words)
                    needs_command = token[0] in ("&&", "||", "|")
                elif token[0] != "\n":
                    raise ValueError("unexpected command separator")
                pieces.clear()
    words = shlex.split("".join(pieces) + command[start:])
    if words:
        commands.append(words)
    elif needs_command:
        raise ValueError("missing command after separator")
    return commands


def skip_repo_option(words):
    if not words:
        return words
    if words[0] in ("-R", "--repo"):
        return words[2:]
    if words[0].startswith(("-R", "--repo=")):
        return words[1:]
    return words


def post_arguments(words):
    if len(words) < 2:
        return None
    if words[0] in ("chat", "slack", "send-message") and words[1] in ("send", "post", "reply"):
        return "chat", words[2:]
    if words[0] != "gh":
        return None
    words = skip_repo_option(words[1:])
    if not words or words[0] not in ("pr", "issue"):
        return None
    actions = ("comment", "review") if words[0] == "pr" else ("comment",)
    words = skip_repo_option(words[1:])
    if words and words[0] in actions:
        return "gh", words[1:]
    return None


def draft_argument(kind, args):
    flags = {"-m", "--message", "--text"} if kind == "chat" else {"-b", "--body", "-F", "--body-file"}
    drafts = []
    words = iter(args)
    for word in words:
        if word == "--":
            break
        key, equals, value = word.partition("=")
        if key in flags:
            drafts.append((key, value if equals else next(words, "")))
        elif kind == "gh" and word.startswith(("-b", "-F")):
            drafts.append((word[:2], word[2:]))
    return drafts[0] if len(drafts) == 1 else ("", "")


def read_draft(command, cwd):
    commands = split_commands(command)
    if any(words[0] in CONTROL_WORDS for words in commands):
        return ""
    posts = [post for words in commands if (post := post_arguments(words)) is not None]
    if len(posts) != 1:
        return ""
    flag, draft = draft_argument(*posts[0])
    if flag in ("-F", "--body-file"):
        if not draft or draft == "-":
            return ""
        path = Path(draft)
        if not path.is_absolute():
            directory = Path(cwd)
            if len(commands) != 1 or not directory.is_absolute():
                return ""
            path = directory / path
        if not path.is_file():
            return ""
        with path.open(encoding="utf-8", errors="replace") as body:
            return body.read(32768)
    return draft[:32768]


if __name__ == "__main__":
    try:
        sys.stdout.write(read_draft(sys.stdin.read(), sys.argv[1]))
    except (OSError, ValueError):
        pass

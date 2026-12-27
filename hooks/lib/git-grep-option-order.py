"""Move git grep context options that follow the pattern to right after `grep`."""

import json
import re
import sys

CONTEXT = re.compile(r"-[ABC]\d+|--(?:after-|before-)?context=\d+")
TAKES_VALUE = {"-e", "-f", "-A", "-B", "-C", "-m", "--max-count", "--max-depth", "--threads"}
PREFIX = re.compile(r"\w+=.*|then|do|else|!|\{|time|command|heavy-run|timeout|\d+[smh]?")
# One piece of a shell line. An unmatched quote fails every branch.
TOKEN = re.compile(
    r"""(?P<space>(?:[ \t]|\\\n)+)
    |(?P<redirect>\d*(?:>>?|<)(?:&\d*-?)?|&>>?)
    |(?P<end>[;&|\n()`])
    |(?P<word>(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|()<>`'"\\])+)""",
    re.VERBOSE | re.DOTALL,
)


def segments(command):
    """Simple commands as lists of (start, end, text). None: cannot read."""
    found, words, position = [], [], 0
    while position < len(command):
        match = TOKEN.match(command, position)
        if not match:
            return None
        kind, text = match.lastgroup, match.group()
        if kind == "word" and text.startswith("#"):
            newline = command.find("\n", position)
            position = len(command) if newline < 0 else newline
            continue
        position = match.end()
        if kind == "end":
            found.append(words)
            words = []
        elif kind != "space":
            words.append((match.start(), match.end(), text))
    return found + [words]


def late_options(words):
    """(end of `grep`, spans to move) for one git grep call, else None."""
    texts = [text for _, _, text in words]
    index = 0
    while index < len(texts) and PREFIX.fullmatch(texts[index]):
        index += 1
    if texts[index : index + 1] != ["git"]:
        return None
    index += 1
    while index < len(texts) and texts[index].startswith("-"):
        index += 2 if texts[index] in ("-C", "-c") else 1
    if texts[index : index + 1] != ["grep"]:
        return None
    anchor, moved, positional = words[index][1], [], False
    index += 1
    while index < len(texts):
        text = texts[index]
        if text == "--" or re.match(r"\d*[<>]|&>", text):
            break
        count = 2 if text in TAKES_VALUE else 1
        if positional and CONTEXT.fullmatch(text):
            moved.append((words[index][0], words[index][1]))
        elif positional and text in ("-A", "-B", "-C") and "".join(texts[index + 1 : index + 2]).isdigit():
            moved.append((words[index][0], words[index + 1][1]))
        elif not text.startswith("-"):
            positional, count = True, 1
        index += count
    return (anchor, moved) if moved else None


def rewrite(command):
    # A heredoc body is data, and this reader cannot tell where it ends.
    if "<<" in command:
        return command
    for words in reversed(segments(command) or []):
        found = late_options(words)
        if not found:
            continue
        anchor, moved = found
        options = "".join(" " + command[start:end] for start, end in moved)
        for start, end in reversed(moved):
            command = command[:start].rstrip(" \t") + command[end:]
        command = command[:anchor] + options + command[anchor:]
    return command


def main():
    tool_input = json.load(sys.stdin).get("tool_input") or {}
    command = tool_input.get("command") or ""
    changed = rewrite(command)
    if changed == command:
        return
    note = "[hook git-grep-option-order] Moved the context option before the pattern. git grep takes options only there."
    output = {"hookEventName": "PreToolUse", "updatedInput": {**tool_input, "command": changed}, "additionalContext": note}
    print(json.dumps({"hookSpecificOutput": output}))


main()

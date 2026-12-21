"""Detect advisory owner text rules without returning any input text."""

import collections
import json
import os
from pathlib import Path
import re
import subprocess
import sys


REFERENCE = re.compile(
    r"(?<![\w/#])(?:\b(?:PR|pull request|issues?|tasks?)\s+#?\d+\b|"
    r"(?:[\w.-]+/[\w.-]+)?#\d+\b)", re.IGNORECASE
)
TITLE = re.compile(r"^\s*(?:[:—–-]\s+|\(\s*|(?=[*_]*[^\W\d_]))[*_]*(\w+)")
CONTINUATION = re.compile(
    r"^(?:a|an|and|are|as|at|by|has|in|is|of|on|or|the|to|was|were|will|with)$",
    re.IGNORECASE,
)
FENCE = re.compile(r"^\s*(`{3,}|~{3,})(.*)$")
INLINE_CODE_OR_URL = re.compile(r"(`+)(.+?)\1|https?://[^\s<>]+")
LINK = re.compile(r"\[([^\[\]]+)\]\([^\s)]+\)")
SCOPE = re.compile(r"\b(?:globalState|global[ \t]+state|singleton)\b", re.IGNORECASE)
JS_EXTENSIONS = {".js", ".jsx", ".cjs", ".mjs", ".ts", ".tsx", ".cts", ".mts"}
JS_TEXT = re.compile(r"""//[^\n]*|/\*[\s\S]*?\*/|(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1""")
OWNER_ACCESS = re.compile(r"(?<![\w$])globalThis(?![\w$])|\bSymbol\s*\.\s*for\s*\(")


def final_reply(event):
    message = event.get("last_assistant_message")
    if isinstance(message, str):
        return message

    last = ""
    try:
        with open(event.get("transcript_path") or "", encoding="utf-8") as transcript:
            for line in transcript:
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if not isinstance(row, dict) or row.get("type") != "assistant" or row.get("isSidechain"):
                    continue
                message = row.get("message")
                blocks = message.get("content") if isinstance(message, dict) else None
                if isinstance(blocks, list):
                    parts = [
                        block["text"] for block in blocks
                        if isinstance(block, dict) and block.get("type") == "text"
                        and isinstance(block.get("text"), str)
                    ]
                    if parts:
                        last = "\n".join(parts)
    except (OSError, TypeError, UnicodeError, ValueError):
        pass
    return last


def has_bare_id(message):
    fence = ""
    for line in message.splitlines():
        marker = FENCE.match(line)
        if fence:
            if marker and marker[1].startswith(fence) and not marker[2].strip():
                fence = ""
            continue
        if marker:
            fence = marker[1]
            continue
        if line.startswith(("    ", "\t")) or line.lstrip().startswith(">"):
            continue

        # A link label can put the title before or after its reference.
        line = LINK.sub(
            lambda link: " " if re.search(r"[^\W\d_]", REFERENCE.sub("", link[1])) else link[1],
            line,
        )
        line = INLINE_CODE_OR_URL.sub(" ", line)
        refs = list(REFERENCE.finditer(line))
        for index, ref in enumerate(refs):
            end = refs[index + 1].start() if index + 1 < len(refs) else len(line)
            tail = line[ref.end():end]
            title = TITLE.match(tail) if tail[:1] in " \t:—–-(" and tail else None
            if title is None or CONTINUATION.fullmatch(title[1]):
                return True
    return False


def added_terms(pattern, old, new):
    return collections.Counter(hit.group().casefold() for hit in pattern.finditer(new)) - (
        collections.Counter(hit.group().casefold() for hit in pattern.finditer(old))
    )


def has_other_owner(path):
    root = subprocess.run(
        ["git", "-C", str(path.parent), "rev-parse", "--show-toplevel"],
        capture_output=True, timeout=2, check=True,
    )
    directory = Path(os.fsdecode(root.stdout.rstrip(b"\n")))
    matches = subprocess.run(
        ["git", "-C", str(directory), "grep", "--untracked", "-Ilz", "-E",
         r"globalThis|\bSymbol\b", "--",
         *(f":(glob)**/*{ext}" for ext in sorted(JS_EXTENSIONS))],
        capture_output=True, timeout=2,
    )
    if matches.returncode != 0:
        return False
    for item in matches.stdout.rstrip(b"\0").split(b"\0"):
        candidate = directory / os.fsdecode(item)
        if candidate.resolve() == path or candidate.is_symlink():
            continue
        try:
            if OWNER_ACCESS.search(JS_TEXT.sub(" ", candidate.read_text(encoding="utf-8"))):
                return True
        except (OSError, UnicodeError):
            continue
    return False


def edit_warning(event):
    tool = event.get("tool_name")
    edit = event.get("tool_input")
    if tool not in ("Edit", "Write") or not isinstance(edit, dict):
        return ""
    path = edit.get("file_path")
    old = edit.get("old_string", "") if tool == "Edit" else ""
    new = edit.get("new_string" if tool == "Edit" else "content")
    if not all(isinstance(value, str) for value in (path, old, new)) or not path:
        return ""

    warnings = []
    if added_terms(SCOPE, old, new):
        warnings.append("scope")

    path = Path(path)
    if path.suffix in JS_EXTENSIONS and added_terms(
        OWNER_ACCESS, JS_TEXT.sub(" ", old), JS_TEXT.sub(" ", new)
    ):
        try:
            if not path.is_absolute():
                path = Path(event.get("cwd") or os.getcwd()) / path
            if has_other_owner(path.resolve()):
                warnings.append("owner")
        except (OSError, subprocess.SubprocessError, TypeError, ValueError):
            pass
    return ",".join(warnings)


def main():
    try:
        event = json.load(sys.stdin)
    except (ValueError, UnicodeError):
        return
    if not isinstance(event, dict):
        return
    name = event.get("hook_event_name")
    if name == "Stop" and has_bare_id(final_reply(event)):
        print("id")
    elif name == "PostToolUse":
        print(edit_warning(event))


if __name__ == "__main__":
    main()

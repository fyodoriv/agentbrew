"""Resolve a simple gh PR command without evaluating shell source.

The selected target belongs to one hook invocation. Unsupported syntax clears
it; the helper prints no command text and writes no persistent state.
"""

import json
import os
import re
import runpy
import shlex
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import quote


PUNCTUATION = ";&|<>()\n"


# These are complete command shapes. Do not remove substrings from shell code.
LITERAL_WORD = r"""(?:'[^']*'|"(?:[^"\\$`]|\\[^\r\n])*"|[A-Za-z0-9_./:%=-]+)"""
PRINT_FORMAT = r"""(?:'%s(?:\\n)?'|"%s(?:\\n)?")"""
LITERAL_NOTE = re.compile(
    rf"[ \t]*(?:echo(?:[ \t]+{LITERAL_WORD})+|"
    rf"printf[ \t]+{PRINT_FORMAT}(?:[ \t]+{LITERAL_WORD})+|"
    rf"git[ \t]+commit[ \t]+(?:-m|--message)[ \t]+{LITERAL_WORD})[ \t]*\n?"
)
TEXT_REDIRECT = r"[ \t]+>>?[ \t]*[A-Za-z0-9_./-]+\.(?:md|txt|json)"
QUOTED_HEREDOC = re.compile(
    rf"""[ \t]*cat(?P<prior>{TEXT_REDIRECT})?[ \t]+<<[ \t]*(?P<quote>['"])"""
    rf"(?P<delimiter>[A-Za-z_][A-Za-z0-9_]*)(?P=quote)(?P<later>{TEXT_REDIRECT})?[ \t]*"
)
REPO = r"[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+"
HOST = r"[A-Za-z0-9][A-Za-z0-9.:-]*"
PUBLIC_PR_URL = re.compile(rf"https://github\.com/({REPO})/pull/([0-9]+)", re.IGNORECASE | re.ASCII)


def is_literal_note(command):
    if len(command) > 65536 or "\0" in command:
        return False
    if LITERAL_NOTE.fullmatch(command):
        return True
    header, separator, body = command.partition("\n")
    if not separator:
        return False
    doc = QUOTED_HEREDOC.fullmatch(header)
    if not doc or (doc["prior"] and doc["later"]):
        return False
    delimiter = doc["delimiter"]
    if body.endswith("\n"):
        body = body[:-1]
    lines = body.split("\n")
    return lines[-1] == delimiter and delimiter not in lines[:-1]


def command_words(command):
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=PUNCTUATION)
        lexer.whitespace = " \t"
        lexer.whitespace_split = True
        lexer.commenters = ""
        return list(lexer)
    except ValueError:
        return None


def repo_option(words, index):
    """Return a literal repository value and the next word index."""
    word = words[index]
    flag, equals, value = word.partition("=")
    if flag not in ("-R", "--repo"):
        if not word.startswith("-R"):
            return None
        value = word[2:]
    elif not equals:
        index += 1
        if index >= len(words):
            return None
        value = words[index]
    if not re.fullmatch(rf"(?:{HOST}/)?{REPO}", value):
        return None
    return value, index + 1


def pr_command(words, offset=0):
    """Return the PR action index and any repository flag before it."""
    if not words or os.path.basename(words[offset]) != "gh":
        return None
    index, repo = offset + 1, ""
    for subcommand in ("pr", None):
        if index < len(words) and words[index].startswith(("-R", "--repo")):
            option = repo_option(words, index)
            if option is None or repo:
                return None
            repo, index = option
        if index >= len(words) or (subcommand is not None and words[index] != subcommand):
            return None
        if subcommand is not None:
            index += 1
    return index, repo


def pr_options(action, words, strict=False, repo=""):
    values = {
        "checks": {"-i", "--interval", "-q", "--jq", "--json", "-t", "--template"},
        "create": {
            "-a", "--assignee", "--attach", "-B", "--base", "-b", "--body", "-F", "--body-file",
            "-H", "--head", "-l", "--label", "-m", "--milestone", "-p", "--project", "--recover",
            "-r", "--reviewer", "-T", "--template", "-t", "--title",
        },
        "merge": {"-A", "--author-email", "-b", "--body", "-F", "--body-file", "--match-head-commit", "-t", "--subject"},
        "view": {"-q", "--jq", "--json", "-t", "--template"},
        "ready": set(),
        "edit": {"--add-assignee", "--add-label", "--add-project", "--add-reviewer", "--attach", "-B", "--base", "-b", "--body", "-F", "--body-file", "-m", "--milestone", "--remove-assignee", "--remove-label", "--remove-project", "--remove-reviewer", "-t", "--title"},
    }[action]
    switches = {
        "checks": {"--fail-fast", "--required", "--watch", "-w", "--web"},
        "create": {"-d", "--draft", "-e", "--editor", "-f", "--fill", "--fill-first", "--fill-verbose", "--no-maintainer-edit"},
        "merge": {"--admin", "--auto", "-d", "--delete-branch", "--disable-auto", "-m", "--merge", "-r", "--rebase", "-s", "--squash"},
        "view": {"-c", "--comments", "-w", "--web"},
        "ready": {"--undo"},
        "edit": {"--remove-milestone"},
    }[action]
    head, i = "", 0
    while i < len(words):
        word = words[i]
        flag, equals, value = word.partition("=")
        if word.startswith("-R") or flag == "--repo":
            option = repo_option(words, i)
            if option is None or (strict and repo):
                return None
            repo, i = option
            continue
        if flag in values:
            if not equals:
                i += 1
                if i >= len(words):
                    return None
                value = words[i]
            if flag == "--match-head-commit":
                if strict and (head or not re.fullmatch(r"[0-9a-fA-F]{40}", value)):
                    return None
                head = value
        elif word not in switches:
            return None
        elif strict and word in ("--admin", "--disable-auto"):
            return None
        i += 1
    return repo, head


def has_unsupported_words(command, words):
    return any(character in command for character in "$`*?[]{}") or any(
        word.startswith("#") or (word and set(word) <= set(PUNCTUATION)) for word in words
    )


def target(command, words=None):
    words = command_words(command) if words is None else words
    position = pr_command(words)
    if position is None or has_unsupported_words(command, words):
        return None
    index, repo = position
    if len(words) <= index + 1:
        return None
    action, number = words[index:index + 2]
    if action not in ("checks", "view", "ready", "merge", "edit") or not number.isascii() or not number.isdigit():
        return None
    options = pr_options(action, words[index + 2:], repo=repo)
    return {"number": number, "repo": options[0]} if options is not None else None


def pending_create(command, words, tool_id):
    position = pr_command(words)
    if position is None or has_unsupported_words(command, words):
        return None
    index, repo = position
    if words[index] != "create":
        return None
    options = pr_options("create", words[index + 1:], repo=repo)
    # Transcripts without a tool ID can still supply the number via checks.
    if not isinstance(tool_id, str):
        tool_id = None
    return (tool_id, options[0]) if options is not None else None


def created_target(result, repo):
    if result.get("is_error", False) is not False:
        return None
    content = result.get("content")
    if isinstance(content, list) and len(content) == 1:
        block = content[0]
        if isinstance(block, dict) and block.get("type") == "text":
            content = block.get("text")
    url = PUBLIC_PR_URL.fullmatch(content.strip()) if isinstance(content, str) else None
    if not url:
        return None
    slug, number = url.groups()
    if repo and repo.lower() not in (slug.lower(), "github.com/" + slug.lower()):
        return None
    return {"number": number, "repo": repo or slug}


def check_ready(check):
    if not isinstance(check, dict):
        return False
    if check.get("__typename") == "CheckRun":
        return check.get("status") == "COMPLETED" and check.get("conclusion") in ("SUCCESS", "SKIPPED", "NEUTRAL")
    return check.get("__typename") == "StatusContext" and check.get("state") == "SUCCESS"


def read_github_json(args, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None
    try:
        probe = subprocess.run(
            ["gh", *args],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            check=True, timeout=remaining,
        )
        if len(probe.stdout) <= 1024 * 1024:
            return json.loads(probe.stdout)
    except (OSError, UnicodeError, ValueError, subprocess.SubprocessError):
        pass
    return None


def read_merge_readiness(argv, slug, expected_url, number, head):
    deadline = time.monotonic() + 5
    info = read_github_json(
        ["pr", "view", *argv, "--json",
         "number,url,state,isDraft,mergeStateStatus,headRefOid,baseRefName,baseRefOid,statusCheckRollup"],
        deadline,
    )
    if not isinstance(info, dict):
        return "unavailable"
    returned_url = info.get("url")
    returned_number = info.get("number")
    if (not isinstance(returned_url, str) or returned_url.lower() != expected_url.lower()
            or type(returned_number) is not int or str(returned_number) != number):
        return "unavailable"
    if info.get("headRefOid") != head.lower():
        return "changed-head"
    if info.get("state") != "OPEN" or info.get("isDraft") is not False or info.get("mergeStateStatus") != "CLEAN":
        return "not-ready"
    checks = info.get("statusCheckRollup")
    if not isinstance(checks, list) or not checks or not all(check_ready(check) for check in checks):
        return "checks-not-ready"
    branch = info.get("baseRefName")
    tested_base = info.get("baseRefOid")
    if not isinstance(branch, str) or not branch or not isinstance(tested_base, str):
        return "unavailable"
    if not re.fullmatch(r"[0-9a-fA-F]{40}", tested_base):
        return "unavailable"
    ref = read_github_json(
        ["api", "--hostname", "github.com", f"repos/{slug}/git/ref/heads/{quote(branch, safe='')}"],
        deadline,
    )
    if not isinstance(ref, dict) or ref.get("ref") != f"refs/heads/{branch}":
        return "unavailable"
    target = ref.get("object")
    if not isinstance(target, dict) or target.get("type") != "commit":
        return "unavailable"
    live_base = target.get("sha")
    if not isinstance(live_base, str) or not re.fullmatch(r"[0-9a-fA-F]{40}", live_base):
        return "unavailable"
    return "ready" if live_base.lower() == tested_base.lower() else "changed-base"


# Only these may stand beside a merge mention. Anything else keeps the refusal.
DATA_COMMANDS = ("cat", "echo", "printf", "ls", "cd", "true", "mkdir", "grep", "rg", "head", "tail", "wc")
GIT_ACTIONS = ("add", "commit", "status", "diff", "log", "show", "push")
GH_ACTIONS = ("create", "view", "list", "comment", "checks")
# Shell syntax that merge-guard.py can read differently from the shell.
UNSURE = re.compile(r"""\\\n|\$['\[{]|\(\(|\[\[|\$\{|\)#|\\[ \t;&|()<>]#""")
# The one substitution allowed: "$(cat <<'WORD'", a plain body, WORD, then `)"`.
# Bash 3.2 reads quotes and parentheses in that body to find where `$(` ends, so
# the body holds none. Nothing before it can open a quote or a comment.
CAT_MESSAGE = re.compile(
    r"""\A([^'"#\\<`$]*)"\$\(cat <<'([A-Za-z_]\w*)'\n(?:(?!\2\n)[^\n()`'\x22\\$]*\n)*\2\n\)\""""
)
# Substitutions, subshells and zsh glob code all need one of these.
BRACKETS = re.compile(r"[`()]")
# A here-document with a plain end word. Its line may not close a substitution.
PLAIN_HEREDOC = re.compile(r"""<<(-?)[ \t]*(\\?|'|")([A-Za-z_]\w*)(['"]?)(?=[ \t\n;&|<>]|$)([^\n()`]*)(?=\n|$)""")


def outside_heredocs(command):
    """The text outside here-document bodies, or None when a body end is unsure."""
    outside, start = [], 0
    for found in re.finditer(r"(?<!<)<<(?!<)", command):
        doc = PLAIN_HEREDOC.match(command, found.start())
        if doc is None or doc[4] != (doc[2] if doc[2] in ("'", '"') else ""):
            return None
        # A second here-document or an open quote moves where this body starts.
        if "<<" in doc[5] or "'" in doc[5] or '"' in doc[5]:
            return None
        # The first line that starts with the end word must be the end word alone.
        tabs = r"\t*" if doc[1] else ""
        end = re.compile(rf"^{tabs}{doc[3]}", re.M).search(command, doc.end())
        if end is None or command[end.end():end.end() + 1] not in ("", "\n"):
            return None
        # The shell runs substitutions in the body of an unquoted here-document.
        body = command[doc.end():end.start()]
        if not doc[2] and ("$(" in body or "`" in body):
            return None
        if found.start() >= start:
            outside.append(command[start:doc.end()])
            start = end.end()
    return "".join(outside) + command[start:]


def data_part(text):
    """True when one simple command cannot run its text or write a script."""
    lexer = shlex.shlex(text, posix=True, punctuation_chars="<>&|")
    lexer.whitespace_split = True
    lexer.commenters = ""
    words = list(lexer)
    if not words:
        return True
    for index, word in enumerate(words):
        if ">" not in word or not set(word) <= set("<>&|"):
            continue
        written = "".join(words[index + 1:index + 2])
        if not (written.endswith((".md", ".txt", ".json")) or written == "/dev/null" or (word == ">&" and written.isdigit())):
            return False
    name, args = words[0], words[1:]
    if name == "git":
        # No option before the action, so no -c or alias. These options run or write.
        return bool(args) and args[0] in GIT_ACTIONS and not any(
            "::" in arg or arg.startswith(("--e", "--rec", "--output")) for arg in args
        )
    if name == "gh":
        return len(args) > 1 and args[0] in ("pr", "issue") and args[1] in GH_ACTIONS
    if name == "rg":
        return not any(arg.startswith(("--pre", "--hostname-bin")) for arg in args)
    if name == "printf":
        return not any(arg.startswith("-v") for arg in args)
    return name in DATA_COMMANDS


def only_mentions_merge(command):
    """True when the merge words are only quoted text, comments or here-document data."""
    # Deep nesting makes the scan slow, and a slow hook may not block.
    nesting = sum(command.count(mark) for mark in ("(", "`", "<<"))
    if len(command) > 65536 or "\0" in command or nesting > 200:
        return False
    command = CAT_MESSAGE.sub(r'\1"message"', command)
    outside = None if UNSURE.search(command) else outside_heredocs(command)
    # Shells and the scanner disagree on where these end, so none may be left.
    if outside is None or BRACKETS.search(outside):
        return False
    # merge-guard.py knows which parts of a command the shell runs.
    shell = runpy.run_path(str(Path(__file__).resolve().parent / "merge-guard.py"))
    for kind, text in shell["scan"](command):
        try:
            if kind != "run" or not data_part(text):
                return False
        except ValueError:
            return False
    return True


def merge_preflight(command):
    decision = read_merge(command)
    if decision == "unsupported" and only_mentions_merge(command):
        return "irrelevant"
    return decision


def read_merge(command):
    if len(command) > 65536 or "\0" in command:
        return "unsupported"
    if is_literal_note(command):
        return "irrelevant"
    words = command_words(command)
    if words is None:
        return "unsupported"
    merges = []
    for offset, word in enumerate(words):
        if os.path.basename(word) != "gh":
            continue
        position = pr_command(words, offset)
        if position is not None and words[position[0]] == "merge":
            merges.append((offset, *position))
        elif position is None:
            # A PR merge with unsupported flags must still reach the guard.
            tail = []
            for arg in words[offset + 1:]:
                if arg and set(arg) <= set(PUNCTUATION):
                    break
                tail.append(arg)
            # A different subcommand can use "pr" and "merge" as option values.
            index = 0
            while index < len(tail):
                option = repo_option(tail, index)
                if option is None:
                    break
                _, index = option
            tail = tail[index:]
            if tail and (tail[0] == "pr" or tail[0].startswith("-")):
                if "pr" in tail and "merge" in tail[tail.index("pr") + 1:]:
                    return "unsupported"
    if not merges:
        return "irrelevant"
    if len(merges) != 1 or merges[0][0] != 0 or has_unsupported_words(command, words):
        return "unsupported"
    _, index, repo = merges[0]
    args = words[index + 1:]
    if args in (["--help"], ["--disable-auto"]):
        return "irrelevant"
    if not args:
        return "unsupported"
    options = pr_options("merge", args[1:], strict=True, repo=repo)
    if options is None:
        return "unsupported"
    repo, head = options
    if not head:
        return "unsupported"
    url = PUBLIC_PR_URL.fullmatch(args[0])
    if url is not None and not repo:
        slug, number = url.groups()
    elif re.fullmatch(r"[0-9]+", args[0]) and re.fullmatch(rf"github\.com/{REPO}", repo, re.IGNORECASE | re.ASCII):
        _, _, slug = repo.partition("/")
        number = args[0]
    else:
        return "unsupported"
    number = number.lstrip("0")
    if not number:
        return "unsupported"
    argv = [number, "--repo", f"github.com/{slug}"]
    return read_merge_readiness(argv, slug, f"https://github.com/{slug}/pull/{number}", number, head)


def reviewer_request(command):
    words = command_words(command)
    position = pr_command(words)
    if position is None or target(command, words) is None:
        return False
    index, _ = position
    if words[index] != "edit":
        return False
    args = words[index + 2:]
    if len(args) == 2 and args[0] == "--add-reviewer":
        value = args[1]
    elif len(args) == 1 and args[0].startswith("--add-reviewer="):
        value = args[0].partition("=")[2]
    else:
        return False
    return bool(value.strip() and not value.startswith("-"))


def main():
    latest = None
    pending = None
    activity = False
    unavailable = False
    try:
        with open(sys.argv[1], encoding="utf-8") as transcript:
            for line in transcript:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                # Skip copies of messages (api-request-blob rows, issue 2524).
                if isinstance(row, dict) and row.get("type") not in (None, "user", "assistant"):
                    continue
                message = row.get("message", {}) if isinstance(row, dict) else {}
                content = message.get("content", []) if isinstance(message, dict) else []
                if not isinstance(content, list):
                    continue
                for item in content:
                    if not isinstance(item, dict):
                        continue
                    if item.get("type") == "tool_result" and pending and pending[0] and item.get("tool_use_id") == pending[0]:
                        latest = created_target(item, pending[1])
                        pending = None
                        continue
                    if item.get("type") != "tool_use" or item.get("name") != "Bash":
                        continue
                    inputs = item.get("input", {})
                    command = inputs.get("command", "") if isinstance(inputs, dict) else ""
                    if not isinstance(command, str):
                        continue
                    words = command_words(command)
                    actions = []
                    for offset in range(len(words or [])):
                        position = pr_command(words, offset)
                        if position is not None:
                            actions.append(words[position[0]])
                    mentions_pr = (words is not None and "pr" in words) or re.search(
                        r"\bpr\s+(create|checks|ready|merge|view|edit)\b", command
                    )
                    if (not actions and not mentions_pr) or is_literal_note(command):
                        continue
                    # Reads cannot redirect a session's work or cancel a pending URL.
                    # A numbered checks command can fill in an unresolved creation.
                    if actions == ["view"]:
                        continue
                    if actions == ["checks"]:
                        if pending:
                            latest = target(command, words)
                            if latest:
                                pending = None
                        continue
                    pending = pending_create(command, words, item.get("id")) if actions else None
                    if actions:
                        activity = activity or any(action in ("create", "ready", "merge", "edit") for action in actions)
                        latest = target(command, words)
                    else:
                        activity = True
                        latest = None
    except (OSError, UnicodeError, IndexError):
        latest, unavailable = None, True
    print(json.dumps({"activity": activity, "unavailable": unavailable, **(latest or {})}))


if __name__ == "__main__":
    if sys.argv[1:] == ["--merge-preflight"]:
        print(merge_preflight(sys.stdin.read(65537)))
    else:
        main()

"""Refuse an agent merge that misses its S05 review record (issue #2658).

Reads the PreToolUse event on stdin and prints `allow`, or `block` and a message.
It never evaluates shell text: a merge whose target it cannot read is refused.
`pr-review.mjs ready` beside this file judges the pull request.
"""

import json
import os
import re
import runpy
import shlex
import signal
import subprocess
import sys
import time
from pathlib import Path


LIB = Path(__file__).resolve().parent
SHELL = runpy.run_path(str(LIB / "destructive-command.py"))
OWNER = "fyodoriv"
REPOS = ("agentbrew", "dotfiles", "careerbrew", "tasks.md")
NAMES = "|".join(map(re.escape, REPOS))
REMOTE = re.compile(rf"[:/]{OWNER}/({NAMES})(?:\.git)?/?$", re.IGNORECASE)
PR_URL = re.compile(r"https?://([^/]+)/([^/]+)/([^/]+)/pull/([0-9]+)(?:[/?#].*)?", re.IGNORECASE)
API_MERGE = re.compile(r"(?:https://api\.github\.com/)?/?repos/([^/]+)/([^/]+)/pulls/[^/]+/merge(?:\?.*)?")
REDIRECT = re.compile(r"(?:[0-9]*(?:>>?|<)|&>>?)(&[0-9-]+|.*)")
HEREDOC = re.compile(r"""<<(-?)[ \t]*('[^']*'|"[^"]*"|\\?[A-Za-z_][\w.-]*)""")
SHORT_VALUES = "AbFRt"
TEXT_COMMANDS = ("echo", "printf", "git", "grep", "rg")
SHELLS = ("bash", "sh", "zsh", "eval")
# Shell words that can come before a command in the same simple command.
LEADING = ("if", "then", "do", "else", "elif", "while", "until", "{", "!", "time", "builtin", "command")
# The manifest gives the hook 15 seconds, and a cancelled hook does not block.
SECONDS = 10
DIRECT = "Write it as literal text: gh pr merge NUMBER -R OWNER/REPO --match-head-commit SHA."


class Refusal(Exception):
    pass


def literal(value):
    return not any(character in value for character in "$`*?[]{}")


def heredoc_end(source, start, pending):
    """The index after the here-document bodies that start at `start`."""
    for tabs, delimiter in pending:
        prefix = r"^\t*" if tabs else "^"
        end = re.compile(prefix + re.escape(delimiter) + r"(?:\n|$)", re.M).search(source, start)
        start = end.end() if end else len(source)
    pending.clear()
    return start


def scan(source):
    """What a shell command runs, in order.

    Yields ("run", simple command), ("(", "") and (")", "") around a subshell, and
    ("sub", body) for each `$(...)` or backtick pair that is unquoted or double-quoted.
    Single-quoted text and here-document bodies are data.
    """
    frames, pending, words = [], [], []
    index = body = 0

    def inside():
        return "$(" in frames or "`" in frames

    def keep(text):
        if not inside():
            words.append(text)

    def command():
        text = "".join(words)
        words.clear()
        return ("run", text)

    while index < len(source):
        char, top = source[index], frames[-1] if frames else ""
        if char == "\\":
            keep(source[index:index + 2])
            index += 2
            continue
        if source.startswith("$(", index) or (char == "`" and top != "`"):
            width = 2 if char == "$" else 1
            if not inside():
                body = index + width
            frames.append("$(" if char == "$" else "`")
            index += width
            continue
        if (char == "`" and top == "`") or (char == ")" and top == "$("):
            frames.pop()
            if not inside():
                yield ("sub", source[body:index].replace("\\`", "`"))
                keep("$SUB")
        elif char == '"':
            keep(char)
            if top == '"':
                frames.pop()
            else:
                frames.append('"')
        elif top == '"':
            keep(char)
        elif char == "'":
            end = source.find("'", index + 1)
            end = len(source) if end < 0 else end
            keep(source[index:end + 1])
            index = end
        elif char == "#" and (index == 0 or source[index - 1] in " \t\n;&|()<>"):
            end = source.find("\n", index)
            index = len(source) if end < 0 else end
            continue
        elif source.startswith("<<<", index):
            keep("<<<")
            index += 2
        elif source.startswith("<<", index) and HEREDOC.match(source, index):
            found = HEREDOC.match(source, index)
            pending.append((found[1], found[2].strip("\\'\"")))
            index = found.end()
            continue
        elif source.startswith((">&", "<&", "&>", ">|"), index):
            keep(source[index:index + 2])
            index += 1
        elif char == "(" or (char == ")" and top == "("):
            if char == "(":
                frames.append("(")
            else:
                frames.pop()
            if not inside():
                yield command()
                yield (char, "")
        elif char == "\n":
            if not inside():
                yield command()
            index = heredoc_end(source, index + 1, pending)
            continue
        elif char in ";&|)" and not inside():
            yield command()
        else:
            keep(char)
        index += 1
    if inside():
        yield ("sub", source[body:])
    yield command()


def only_numbers(selector, command):
    """True when the command binds this variable to digits only, so it cannot hold a URL."""
    variable = re.fullmatch(r"\$\{?([A-Za-z_]\w*)\}?", selector)
    if variable is None:
        return False
    name = variable[1]
    if re.search(rf"\bread\b[^;\n]*\b{name}\b", command):
        return False
    loops = re.findall(rf"\bfor\s+{name}\s+in\s+([^;\n]*)", command)
    values = [value for loop in loops for value in loop.split()]
    values += re.findall(rf"(?<![\w$-]){name}=([^\s;&|)]*)", command)
    return bool(values) and all(re.fullmatch(r"[0-9]+|\{[0-9]+\.\.[0-9]+\}", value) for value in values)


def guarded(owner, name):
    """The canonical OWNER/REPO of a guarded repository, or None."""
    name = re.sub(r"\.git$", "", name.lower())
    return f"{OWNER}/{name}" if owner.lower() == OWNER and name in REPOS else None


def named_repo(value):
    """A literal --repo or GH_REPO value: its guarded slug, or None for any other repository."""
    if not literal(value):
        raise Refusal(f"The repository '{value}' is not literal text. {DIRECT}")
    value = re.sub(r"^git@github\.com:", "", value.strip("/"), flags=re.IGNORECASE)
    parts = re.sub(r"^[a-z]+://", "", value, flags=re.IGNORECASE).split("/")
    if len(parts) == 3 and parts[0].lower() == "github.com":
        parts = parts[1:]
    return guarded(*parts) if len(parts) == 2 else None


def run(args, deadline, cwd=None):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise Refusal("GitHub could not be read in time, so the review record is unknown. Merge one at a time.")
    try:
        # Its own process group: a child of node or gh would hold the pipes open past the deadline.
        process = subprocess.Popen(
            args, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True,
        )
        try:
            out, error = process.communicate(timeout=remaining)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            raise Refusal("GitHub could not be read in time, so the review record is unknown. Merge one at a time.")
    except (OSError, UnicodeError) as problem:
        raise Refusal(f"The review record check could not run {args[0]}: {problem}")
    return subprocess.CompletedProcess(args, process.returncode, out, error)


def checkout_is_guarded(cwd, deadline):
    if cwd is None or not os.path.isdir(cwd):
        raise Refusal(f"The folder of this merge is unknown. {DIRECT}")
    remotes = run(["git", "-C", cwd, "config", "--get-regexp", r"^remote\..*\.url$"], deadline)
    return any(REMOTE.search(line) for line in remotes.stdout.splitlines())


def view(selector, repo, cwd, deadline):
    """Let gh resolve a branch, or the current branch, to a pull request."""
    args = ["gh", "pr", "view", *([selector] if selector else []), *(["--repo", repo] if repo else [])]
    result = run([*args, "--json", "url"], deadline, cwd)
    try:
        url = PR_URL.fullmatch(json.loads(result.stdout)["url"]) if result.returncode == 0 else None
    except (ValueError, KeyError, TypeError):
        url = None
    if url is None:
        raise Refusal(f"GitHub could not be read, so this merge has no known review record. {DIRECT}")
    return url


def merge_options(words):
    """The selector and the flags of the words after `gh pr merge`."""
    found = {"selector": None, "repo": None, "head": None, "auto": False, "admin": False, "skip": False}
    words = iter(words)
    for word in words:
        flag, equals, value = word.partition("=")
        if flag in SHELL["GH_MERGE_LONG_OPTIONS_WITH_VALUE"]:
            value = value if equals else next(words, "")
            if flag == "--repo":
                found["repo"] = value
            elif flag == "--match-head-commit":
                found["head"] = value
        elif word.startswith("--"):
            enabled = not equals or value in SHELL["TRUE_BOOL_VALUES"]
            if flag in ("--help", "--disable-auto"):
                found["skip"] |= enabled
            elif flag == "--auto":
                found["auto"] = enabled
            elif flag == "--admin":
                found["admin"] = enabled
        elif word.startswith("-") and len(word) > 1:
            for index, short in enumerate(word[1:], start=1):
                if short in SHORT_VALUES:
                    value = word[index + 1:].lstrip("=") or next(words, "")
                    if short == "R":
                        found["repo"] = value
                    break
                found["skip"] |= short == "h"
        elif REDIRECT.fullmatch(word):
            if not REDIRECT.fullmatch(word)[1]:
                next(words, None)
        elif found["selector"] is None:
            found["selector"] = word
    return found


def target(options, repo, cwd, deadline, command):
    """(guarded slug, number) of one merge, or None when the repository is not guarded."""
    selector = options["selector"]
    url = PR_URL.fullmatch(selector or "")
    if url is None:
        if selector and not literal(selector) and not (repo and named_repo(repo) is None):
            numbers = only_numbers(selector, command)
            if numbers and not repo and not checkout_is_guarded(cwd, deadline):
                return None
            url_risk = "" if numbers else " and may hold a URL"
            raise Refusal(f"The pull request '{selector}' is not literal text{url_risk}. {DIRECT}")
        if repo:
            slug = named_repo(repo)
            if slug is None:
                return None
            if selector and selector.isascii() and selector.isdigit():
                return slug, selector
            url = view(selector, slug, cwd, deadline)
        else:
            if not checkout_is_guarded(cwd, deadline):
                return None
            url = view(selector, None, cwd, deadline)
    host, owner, name, number = url.groups()
    slug = guarded(owner, name) if host.lower() == "github.com" else None
    return (slug, number) if slug else None


def judge(slug, number, head, deadline):
    result = run(["node", str(LIB / "pr-review.mjs"), "ready", slug, number], deadline)
    error = result.stderr.strip()
    if result.returncode != 0:
        if "is not ready:" in error:
            raise Refusal(
                f"{slug} {error}. Save each missing review with agentbrew revamp/pr-review.mjs record, "
                "by an agent that did not write the change, or fix the named part.",
            )
        raise Refusal(f"The review record of {slug}#{number} could not be read from GitHub: {error[:300]}")
    ready = re.search(r"^[0-9a-f]{40}$", result.stdout, re.MULTILINE)
    if ready is None:
        raise Refusal(f"The review record check of {slug}#{number} gave no head commit.")
    if (head or "").lower() != ready[0]:
        raise Refusal(
            f"{slug}#{number} is ready at {ready[0]}. "
            f"Use --match-head-commit {ready[0]} as literal text, so that no later push merges unreviewed.",
        )


def api_method(words):
    """The method flag of the words after `gh api`, in capitals."""
    method = ""
    for index, word in enumerate(words):
        if word in ("-X", "--method"):
            method = "".join(words[index + 1:index + 2])
        elif word.startswith("--method="):
            method = word[9:]
        elif word.startswith("-X"):
            method = word[2:].lstrip("=")
    return method.upper()


def variable_merge_path(word):
    # A variable can hold the whole OWNER/REPO, so such a path is never judged by its text.
    return "$" in word and re.search(r"repos/.*/pulls/.*/merge", word)


def check_api(words, cwd, deadline):
    """`gh api -X PUT .../pulls/N/merge` merges too, and names no head."""
    if api_method(words) != "PUT":
        return
    refusal = f"A merge through the API skips the review record check. {DIRECT}"
    for word in words:
        if variable_merge_path(word):
            raise Refusal(refusal)
        path = API_MERGE.fullmatch(word)
        if not path:
            continue
        owner, name = path.groups()
        # gh fills {owner}/{repo} from the checkout.
        if guarded(owner, name) if literal(owner + name) else checkout_is_guarded(cwd, deadline):
            raise Refusal(refusal)


def repo_flag(words):
    """The last --repo value among the words before the merge options."""
    repo = None
    for index, word in enumerate(words):
        if word in ("-R", "--repo"):
            repo = "".join(words[index + 1:index + 2])
        elif word.startswith("--repo="):
            repo = word[7:]
        elif word.startswith("-R"):
            repo = word[2:].lstrip("=")
    return repo


def after_repo_flags(words, index):
    while index < len(words) and words[index].startswith(("-R", "--repo")):
        index += 2 if words[index] in ("-R", "--repo") else 1
    return index


def assigned_repo(words, default):
    return next((word[8:] for word in words if word.startswith("GH_REPO=")), default)


def check_words(words, cwd, env_repo, deadline, command):
    """Judge each `gh` call in the words of one simple command."""
    for start, word in enumerate(words):
        if os.path.basename(word) != "gh":
            continue
        first = after_repo_flags(words, start + 1)
        if words[first:first + 1] == ["api"]:
            check_api(words[first + 1:], cwd, deadline)
            continue
        second = after_repo_flags(words, first + 1)
        if words[first:first + 1] != ["pr"] or words[second:second + 1] != ["merge"]:
            continue
        options = merge_options(words[second + 1:])
        if options["skip"]:
            continue
        repo = options["repo"] or repo_flag(words[start + 1:second]) or assigned_repo(words[:start], env_repo)
        # xargs may pass a URL, so only a named repository that is not guarded is safe.
        piped = any(os.path.basename(before) == "xargs" for before in words[:start])
        if piped and not (repo and named_repo(repo) is None):
            raise Refusal(f"xargs hides the pull request of this merge. {DIRECT}")
        merge = target(options, repo, cwd, deadline, command)
        if merge is None:
            continue
        if options["auto"]:
            raise Refusal(f"--auto can merge a later, unreviewed head of {merge[0]}. Merge without it.")
        judge(*merge, options["head"], deadline)


def nested_command(name, words):
    if name == "eval":
        return " ".join(words[1:])
    for index, word in enumerate(words):
        if re.fullmatch(r"-[a-z]*c", word):
            return "".join(words[index + 1:index + 2])
    return ""


def check(script, cwd, env_repo, deadline, command, depth=0, visit=check_words, skip=TEXT_COMMANDS):
    """Judge each merge in `script`, a part of the whole `command`.

    pr-merge-guard.py passes its own `visit` to read the same commands.
    """
    outer = []
    for kind, text in scan(script.replace("\\\n", " ")):
        if kind == "(":
            outer.append((cwd, env_repo))
            continue
        if kind == ")":
            cwd, env_repo = outer.pop()
            continue
        if kind == "sub":
            check(text, cwd, env_repo, deadline, command, depth, visit, skip)
            continue
        try:
            words = shlex.split(text)
        except ValueError:
            # A broken piece of quoted text matters only when it can hold a merge.
            if not re.search(r"\bgh\b.*\bpr\b.*\bmerge\b", text, re.DOTALL):
                continue
            raise Refusal(f"This merge command could not be parsed. {DIRECT}")
        if not words:
            continue
        while words and words[0] in LEADING:
            words = words[1:]
        if not words:
            continue
        name = SHELL["executable_name"](iter(words))
        if words[0] in ("cd", "pushd"):
            folder = os.path.expanduser("".join(words[1:2]) or "~")
            cwd = os.path.join(cwd or "", folder) if literal(folder) and folder != "-" else None
        elif words[0] == "export":
            env_repo = assigned_repo(words, env_repo)
        elif name not in skip:
            visit(words, cwd, env_repo, deadline, command)
            # A wrapper such as timeout or nohup can stand before the shell.
            for index, word in enumerate(words):
                shell = os.path.basename(word)
                if shell in SHELLS and depth < 3:
                    nested = nested_command(shell, words[index:])
                    check(nested, cwd, env_repo, deadline, command, depth + 1, visit, skip)


def main():
    try:
        event = json.load(sys.stdin)
        cwd = event.get("cwd") or os.getcwd()
        command = event["tool_input"]["command"]
        check(command, cwd, os.environ.get("GH_REPO"), time.monotonic() + SECONDS, command)
    except Refusal as refusal:
        print(f"block\n{refusal}")
        return
    print("allow")


if __name__ == "__main__":
    main()

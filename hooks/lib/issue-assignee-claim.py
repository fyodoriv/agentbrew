"""Claim an issue before a `gh issue edit --add-assignee @me` command runs.

Exit 0: nothing to do. 10: claimed; stdout is context for the agent.
12: block; stdout is the reason.
"""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

# Under the 15 s hook timeout: a hook that the host cancels does not block.
DEADLINE_SECONDS = 12
HELD = 3
FLAGS = {"--add-assignee", "--remove-assignee", "--add-label", "--remove-label", "--add-project",
         "--remove-project", "--add-sub-issue", "--remove-sub-issue", "--add-blocked-by",
         "--remove-blocked-by", "--add-blocking", "--remove-blocking", "--parent", "--type",
         "-b", "--body", "-F", "--body-file", "-m", "--milestone", "-t", "--title", "-R", "--repo"}
SHELLS = {"sh", "bash", "zsh", "dash"}
ASSIGNMENT = re.compile(r"([A-Za-z_][A-Za-z_0-9]*)=(.*)", re.S)
SLUG = re.compile(r"(?:(?:https://)?([A-Za-z0-9.-]+\.[A-Za-z]+)/)?([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?")
ISSUE_URL = re.compile(r"https://([^/]+)/([^/]+/[^/]+)/issues/([0-9]+)/?(?:[?#].*)?")
HEREDOC = re.compile(r"<<-?[ \t]*(\\?[\w.-]+|'[^'\n]*'|\"[^\"\n]*\")")
PLAIN = ("run it as one plain command: [cd <literal folder> &&] gh issue edit <number> "
         "--add-assignee @me [| or > ...], so it can be claimed first.")


class Block(Exception):
    pass


class Command:
    def __init__(self, before):
        self.before = before  # the separator in front of it
        self.words = []
        self.expands = False  # an unquoted expansion can add words


class Reader:
    """Split shell text into commands. Comments, redirects and here-document
    bodies are dropped. A substitution is read as its own commands."""

    def __init__(self):
        self.top, self.nested, self.plain = [], [], True

    def read(self, text, i=0, closer=None, depth=0):
        commands = self.top if depth == 0 else self.nested
        command, word, redirected, heredocs = Command(""), None, False, []

        def end_word():
            nonlocal word, redirected
            if word is not None and not redirected:
                command.words.append(word)
            if word is not None:
                redirected = False
            word = None

        def end_command(separator):
            nonlocal command
            end_word()
            if command.words:
                commands.append(command)
                command = Command(separator)
            else:
                command.before += separator

        def substitute(start, end):
            nonlocal word
            self.plain = False
            word = (word or "") + "$()"
            return self.read(text, start, end, depth + 1)

        while i < len(text):
            char = text[i]
            if closer and char == closer:
                end_command("")
                return i + 1
            if text.startswith("\\\n", i):
                i += 2
            elif char == "\\":
                word, i = (word or "") + text[i + 1:i + 2], i + 2
            elif char == "'":
                end = text.find("'", i + 1)
                if end < 0:
                    raise Block(PLAIN)
                word, i = (word or "") + text[i + 1:end], end + 1
            elif char == '"':
                i, word = i + 1, word or ""
                while i < len(text) and text[i] != '"':
                    if text[i] == "\\":
                        word, i = word + text[i + 1:i + 2], i + 2
                    elif text.startswith("$(", i):
                        i = substitute(i + 2, ")")
                    elif text[i] == "`":
                        i = substitute(i + 1, "`")
                    else:
                        word, i = word + text[i], i + 1
                if i >= len(text):
                    raise Block(PLAIN)
                i += 1
            elif text.startswith(("$(", "<(", ">("), i):
                command.expands = True
                i = substitute(i + 2, ")")
            elif char == "`":
                command.expands = True
                i = substitute(i + 1, "`")
            elif char == "$":
                command.expands, word, i = True, (word or "") + char, i + 1
            elif char == "#" and word is None:
                stop = re.compile(r"\n|`" if closer == "`" else r"\n").search(text, i)
                i = stop.start() if stop else len(text)
            elif text.startswith("<<", i) and not text.startswith("<<<", i) and HEREDOC.match(text, i):
                end_word()
                found = HEREDOC.match(text, i)
                heredocs.append(found[1].strip("\\'\""))
                self.plain, i = False, found.end()
            elif char in "<>" or text.startswith("&>", i):
                if word is not None and word.isdigit():
                    word = None
                end_word()
                i = re.compile(r"&>>?|<<<|>>|>\||[<>]&|<>|[<>]").match(text, i).end()
                redirected = True
            elif char in " \t":
                end_word()
                i += 1
            elif char == "\n":
                shell = any(os.path.basename(w) in SHELLS for w in command.words + [word or ""])
                end_command("\n")
                i += 1
                for delimiter in heredocs:
                    stop = re.compile(rf"^\t*{re.escape(delimiter)}$", re.M).search(text, i)
                    if shell:  # the body is code, not data
                        self.read(text[i:stop.start() if stop else len(text)], depth=depth + 1)
                    i = stop.end() + 1 if stop else len(text)
                heredocs = []
            elif char in ";&|()":
                if char in "()":
                    self.plain = False
                operator = re.compile(r"&&|\|\||\|&|;;|[;&|()]").match(text, i)[0]
                end_command(operator)
                i += len(operator)
            else:
                word, i = (word or "") + char, i + 1
        if closer:
            raise Block(PLAIN)
        end_command("")
        return i


def gh_edit(words):
    """Return (issue words, flag values) of `gh issue edit`, or None."""
    positional, values = [], {}
    rest = iter(words[1:])
    for word in rest:
        flag, equals, value = word.partition("=")
        if word.startswith("-R") and len(word) > 2:
            flag, equals, value = "-R", "=", word[2:].lstrip("=")
        if flag in FLAGS:
            value = value if equals else next(rest, "")
            key = "--repo" if flag == "-R" else flag
            values.setdefault(key, []).extend(value.split(","))
        elif not word.startswith("-"):
            positional.append(word)
    if positional[:2] != ["issue", "edit"]:
        return None
    return positional[2:], values


def edits_assignee(words):
    """True when these words can change the caller's own assignment."""
    start = next((i for i, w in enumerate(words) if os.path.basename(w) == "gh" or w.startswith("$")), None)
    if start is None or os.path.basename(words[0]) in ("echo", "printf", "man"):
        return False
    rest = words[start + 1:]
    if "issue" not in rest or "edit" not in rest[rest.index("issue"):]:
        return False
    for index, word in enumerate(rest):
        flag, equals, value = word.partition("=")
        if flag in ("--add-assignee", "--remove-assignee"):
            value = value if equals else "".join(rest[index + 1:index + 2])
            if "@me" in value.split(",") or "$" in value:
                return True
    return False


def real_edits(commands, depth=0):
    """True when a command, or the text given to a shell, edits an assignee."""
    for command in commands:
        words = command.words
        if edits_assignee(words):
            return True
        for index, word in enumerate(words[:200]):  # capped: repeated `eval` scans grow fast
            name = os.path.basename(word)
            if depth < 4 and (name in SHELLS or name == "eval"):
                flag = next((i for i in range(index + 1, len(words))
                             if re.fullmatch(r"-[a-zA-Z]*c[a-zA-Z]*", words[i])), None)
                inner = words[index + 1:] if name == "eval" else words[flag + 1:flag + 2] if flag else []
                reader = Reader()
                reader.read(" ".join(inner))
                if real_edits(reader.top + reader.nested, depth + 1):
                    return True
                if name == "eval":
                    break  # its text already holds the later words
    return False


def folder(words, cwd):
    """The folder of a literal `cd`, or None."""
    if len(words) != 2 or words[1] == "-" or "$" in words[1]:
        return None
    target = os.path.join(cwd, os.path.expanduser(words[1]))
    return os.path.normpath(target) if os.path.isdir(target) else None


def plain_shape(reader, cwd):
    """Return (cwd, assignments, issues, flag values) of the plain shape, or None."""
    commands = list(reader.top)
    if not reader.plain or not commands or commands[0].before.strip():
        return None
    if commands[0].words[:1] == ["cd"]:
        cwd = folder(commands[0].words, cwd)
        if cwd is None or len(commands) < 2 or commands[1].before != "&&" or commands[0].expands:
            return None
        commands = commands[1:]
    edit, piped = commands[0], commands[1:]
    words, assigned = edit.words, {}
    while words and ASSIGNMENT.fullmatch(words[0]):
        name, value = ASSIGNMENT.fullmatch(words[0]).groups()
        assigned[name], words = value, words[1:]
    found = gh_edit(words) if words[:1] == ["gh"] else None
    if (found is None or edit.expands or set(assigned) - {"GH_REPO", "TASK_CLAIM_SESSION"}
            or any(c.before not in ("|", "|&") or edits_assignee(c.words) for c in piped)):
        return None
    return cwd, assigned, *found


def repo_root(cwd):
    return next((p for p in (Path(cwd), *Path(cwd).parents) if (p / ".git").exists()), None)


def github_issues(cwd):
    root = repo_root(cwd)
    return root is not None and backend(root) == "github-issues"


def slug(value):
    """The (host, owner/repo) that a --repo or GH_REPO value names."""
    match = None if "$" in value else SLUG.fullmatch(value)
    if not match:
        raise Block(f"write the repository as a literal owner/repo and {PLAIN}")
    return match[1], match[2]


def issue_target(word, repo):
    """The (host, owner/repo or None, number) of one issue argument."""
    url = ISSUE_URL.fullmatch(word)
    if url:
        if repo and repo[1].lower() != url[2].lower():
            raise Block("the issue URL and --repo or GH_REPO name different repositories. Keep one.")
        return url[1], url[2], str(int(url[3]))
    number = re.fullmatch(r"#?([0-9]+)", word)
    if not number:
        raise Block(f"write the issue number as a literal and {PLAIN}")
    return (*(repo or (None, None)), str(int(number[1])))


def backend(root):
    def declared(path):
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            return None
        match = re.search(r"^task_backend:[ \t]*[\"']?([A-Za-z-]+)", text, re.M)
        return match.group(1) if match else None

    for name in ("Agentfile.yaml", "Agentfile.yml", "Agentfile"):
        if (root / name).is_file():
            found = declared(root / name)
            if found:
                return found
            break
    found = declared(root / ".agents" / "tasks.config.yaml")
    if found:
        return found
    try:
        return json.loads((root / ".tasksmd.json").read_text(encoding="utf-8")).get("backend")
    except (OSError, ValueError, AttributeError):
        return None


def remote_for(root, host, repo, deadline):
    """The claim lives on the repo that holds the issue."""
    if not repo:
        return "origin"
    try:
        result = subprocess.run(["git", "-C", str(root), "remote", "get-url", "origin"],
                                capture_output=True, text=True,
                                timeout=max(deadline - time.monotonic(), 0.1))
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Block(f"cannot read the origin remote ({type(error).__name__}), so the issue is not claimed.")
    origin = result.stdout.strip()
    match = re.match(r"^(.*[:/])([^/:]+/[^/]+?)(\.git)?/?$", origin)
    if match and match[2].lower() == repo.lower():
        return "origin"
    if not match or (host and not re.search(rf"(?:^|[@/]){re.escape(host)}[:/]", origin, re.I)):
        raise Block(f"cannot find the remote of {repo}. Run the command from a checkout of that repo.")
    return f"{match[1]}{repo}.git"


def task_claim(script, cwd, remote, deadline, *args):
    try:
        return subprocess.run(["node", script, *args, "--remote", remote], cwd=cwd, capture_output=True,
                              text=True, timeout=max(deadline - time.monotonic(), 0.1))
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Block(f"the claim could not run ({type(error).__name__}). Do not treat the issue as yours.")


def main():
    script = sys.argv[1]
    try:
        event = json.load(sys.stdin)
        command = event["tool_input"]["command"]
    except (KeyError, TypeError, ValueError):
        return 0
    if not isinstance(command, str):
        return 0
    deadline = time.monotonic() + DEADLINE_SECONDS
    cwd = event.get("cwd") or os.getcwd()
    reader = Reader()
    try:
        reader.read(command)
        commands = reader.top + reader.nested
        real = real_edits(commands)
    except Block:
        # Unreadable text: it matters only where claims apply.
        if "-assignee" in command and "@me" in command and github_issues(cwd):
            raise
        return 0
    if not real:
        return 0
    plain = plain_shape(reader, cwd)
    if plain is None:
        # Refuse only where claims apply: here, or in a folder the command enters.
        folders = [folder(c.words, cwd) for c in commands if c.words[:1] in (["cd"], ["pushd"])]
        if None in folders or any(map(github_issues, [cwd, *filter(None, folders)])):
            raise Block(PLAIN)
        return 0
    cwd, assigned, issues, values = plain
    if not github_issues(cwd):
        return 0
    added = values.get("--add-assignee", [])
    if any("$" in value for value in added + values.get("--remove-assignee", [])):
        raise Block(f"write the assignee as a literal and {PLAIN}")
    action = "claim" if "@me" in added else "release"
    base = str(event.get("session_id") or "")
    agent = event.get("agent_id")
    # Parallel subagents share a session id, so each claims under its own name.
    mine = assigned.get("TASK_CLAIM_SESSION") or os.environ.get("TASK_CLAIM_SESSION") or (
        f"{base}.{agent}" if base and agent else base)
    if not mine:
        raise Block("no session id, so the issue cannot be claimed. Set TASK_CLAIM_SESSION.")
    named = (values.get("--repo") or [assigned.get("GH_REPO", os.environ.get("GH_REPO", ""))])[-1]
    repo = slug(named) if named else None
    root = repo_root(cwd)
    # Read every argument before the first claim, so a refusal leaves no claim.
    targets = [(remote_for(root, host, name, deadline), number)
               for host, name, number in (issue_target(word, repo) for word in issues)]
    claimed = []
    try:
        for remote, issue in targets:
            if action == "release":
                # Best effort: exit 3 (not ours) leaves the claim alone.
                for session in dict.fromkeys((mine, base or mine)):
                    task_claim(script, cwd, remote, deadline, "release", issue, "--session", session)
                continue
            result = task_claim(script, cwd, remote, deadline, "claim", issue, "--session", mine)
            if result.returncode == 0:
                claimed.append((remote, issue))
                continue
            holder = re.search(r": held by (\S+) until", result.stdout)
            if result.returncode == HELD and holder and holder[1] in (mine, base):
                continue
            if result.returncode == HELD:
                raise Block(f"another session holds this issue ({result.stdout.strip().split(' (')[0]}). "
                            "Pick another task. If you made that claim with --session <id>, "
                            "prefix this command with TASK_CLAIM_SESSION=<id>.")
            detail = (result.stderr or result.stdout).strip()[:300]
            raise Block(f"the claim failed, so do not treat the issue as yours: {detail}")
    except Block:
        # The command will not run, so give back what this run took.
        for remote, issue in claimed:
            task_claim(script, cwd, remote, deadline, "release", issue, "--session", mine)
        raise
    if claimed:
        numbers = ", ".join(f"#{issue}" for _, issue in claimed)
        print(f"task-claim: you now hold {numbers} as session {mine}. First check that no open PR closes it "
              f"(if one does, release and pick another, unless you resume that PR). Pass --session {mine} "
              "to task-claim renew and release.")
        return 10
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Block as block:
        print(block)
        sys.exit(12)
    except Exception as error:  # noqa: BLE001 - a crash must not let the assignment pass
        print(f"the claim check failed ({type(error).__name__}), so the issue is not claimed.")
        sys.exit(12)

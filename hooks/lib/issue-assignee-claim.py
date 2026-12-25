"""Claim an issue before a `gh issue edit --add-assignee @me` command runs.

Exit 0: nothing to do. 10: claimed; stdout is context for the agent.
12: block; stdout is the reason.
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

LIB = Path(__file__).resolve().parent
# Under the 15 s hook timeout: a hook that the host cancels does not block.
DEADLINE_SECONDS = 12
HELD = 3
FLAGS = {"--add-assignee", "--remove-assignee", "--add-label", "--remove-label", "--add-project",
         "--remove-project", "--add-sub-issue", "--remove-sub-issue", "--add-blocked-by",
         "--remove-blocked-by", "--add-blocking", "--remove-blocking", "--parent", "--type",
         "-b", "--body", "-F", "--body-file", "-m", "--milestone", "-t", "--title", "-R", "--repo"}
# Quoted text stays; a redirect goes with its file descriptor and its target.
REDIRECT = re.compile(
    r"""('[^']*'|"(?:\\.|[^"\\])*"|\\.)"""
    r"""|(?:(?<![^\s])[0-9]+)?(?:&>>?|<<<|<<-?|>>|>\||[<>]&|<>|[<>])[ \t]*"""
    r"""(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s<>'"]+)?""")
ASSIGNMENT = re.compile(r"([A-Za-z_][A-Za-z_0-9]*)=(.*)", re.S)
KEYWORDS = {"do", "then", "else", "elif", "if", "while", "until", "{", "!", "time",
            "command", "exec", "env", "nohup"}
SLUG = re.compile(r"(?:(?:https://)?([A-Za-z0-9.-]+\.[A-Za-z]+)/)?([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?")
ISSUE_URL = re.compile(r"https://([^/]+)/([^/]+/[^/]+)/issues/([0-9]+)/?")


class Block(Exception):
    pass


def expands(word):
    return "$" in word or "`" in word


def command_lines(source, shell, depth=0):
    """Yield (words, assignments) for each simple command, without redirects."""
    source = source.replace("\\\n", "").replace("`", "\n")
    for segment, _ in shell["simple_commands"](source):
        text = REDIRECT.sub(lambda match: match[1] or " ", segment)
        try:
            words = shlex.split(text)
        except ValueError:
            if "assignee" in segment and "gh" in segment:
                raise Block("cannot read this command. Run gh issue edit on its own line.")
            continue
        assigned = {}
        while words:
            assignment = ASSIGNMENT.fullmatch(words[0])
            if assignment:
                assigned[assignment[1]] = assignment[2]
                if depth < 4 and assignment[2].startswith("$("):
                    yield from command_lines(assignment[2][2:-1], shell, depth + 1)
                words = words[1:]
            elif words[0] in KEYWORDS:
                words = words[1:]
            elif os.path.basename(words[0]) in ("timeout", "gtimeout"):
                words = words[1:]
                while words and words[0].startswith("-"):
                    words = words[2 if words[0] in ("-k", "-s", "--kill-after", "--signal") else 1:]
                words = words[1:]  # the duration
            else:
                break
        name = os.path.basename(words[0]) if words else ""
        if depth < 4 and name in ("sh", "bash", "zsh", "dash", "eval"):
            flag = next((i for i, w in enumerate(words) if re.fullmatch(r"-[a-zA-Z]*c[a-zA-Z]*", w)), None)
            inner = " ".join(words[1:]) if name == "eval" else (words[flag + 1:] or [""])[0] if flag else ""
            yield from command_lines(inner, shell, depth + 1)
        yield words, assigned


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


def slug(value):
    """The (host, owner/repo) that a --repo or GH_REPO value names."""
    match = None if expands(value) else SLUG.fullmatch(value)
    if not match:
        raise Block("write the repository as a literal owner/repo, so the claim goes to the right one.")
    return match[1], match[2]


def issue_target(word, repo):
    """The (host, owner/repo or None, number) of one issue argument."""
    url = ISSUE_URL.fullmatch(word)
    if url:
        if repo and repo[1].lower() != url[2].lower():
            raise Block("the issue URL and --repo or GH_REPO name different repositories. Keep one.")
        return url[1], url[2], url[3]
    number = re.fullmatch(r"#?([0-9]+)", word)
    if not number:
        raise Block("write the issue number as a literal in gh issue edit (no variable or loop value), "
                    "so it can be claimed first.")
    return (*(repo or (None, None)), number[1])


def change_directory(words, cwd):
    """The folder after cd or pushd, or None when only the shell knows it."""
    args = [w for w in words[1:] if w not in ("-L", "-P", "--")]
    if words[0] == "popd" or args[:1] == ["-"]:
        return None
    target = os.path.expanduser(args[0] if args else "~")
    if expands(target):
        return None
    if not os.path.isabs(target):
        if cwd is None:
            return None
        target = os.path.join(cwd, target)
    return os.path.normpath(target) if os.path.isdir(target) else None


def self_edits(command, cwd):
    """Yield (action, targets, cwd) for each assignee change of the caller."""
    shell = runpy.run_path(str(LIB / "destructive-command.py"))
    exported = os.environ.get("GH_REPO", "")
    for words, assigned in command_lines(command, shell):
        if not words:
            continue
        name = os.path.basename(words[0])
        if name in ("cd", "pushd", "popd"):
            cwd = change_directory(words, cwd)
            continue
        if name == "export":
            exported = dict(w.split("=", 1) for w in words[1:] if "=" in w).get("GH_REPO", exported)
            continue
        edit = gh_edit(words) if name == "gh" else None
        if edit is None:
            text = " ".join(words)
            hidden = name not in ("gh", "echo", "printf", "git", "rg", "grep") and re.search(
                r"\bissue edit\b.*--(?:add|remove)-assignee[= ]@me\b", text)
            if hidden and (expands(words[0]) or "gh" in map(os.path.basename, words)):
                raise Block("cannot tell which issue this command assigns. Run gh issue edit on its own, "
                            "with a literal number.")
            continue
        issues, values = edit
        added = values.get("--add-assignee", [])
        removed = values.get("--remove-assignee", [])
        if any(map(expands, added)):
            raise Block("write the assignee as a literal, so a claim of your own is not missed.")
        action = "claim" if "@me" in added else "release" if "@me" in removed else None
        if action is None:
            continue
        if cwd is None:
            raise Block("cannot tell which folder this command runs in. Use a literal path of an "
                        "existing folder in cd, or run gh issue edit in its own command.")
        named = (values.get("--repo") or [assigned.get("GH_REPO", exported)])[-1]
        repo = slug(named) if named else None
        yield action, [issue_target(word, repo) for word in issues], cwd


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


def remote_for(root, host, repo):
    """The claim lives on the repo that holds the issue."""
    if not repo:
        return "origin"
    try:
        result = subprocess.run(["git", "-C", str(root), "remote", "get-url", "origin"],
                                capture_output=True, text=True, timeout=5)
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
    base = str(event.get("session_id") or "")
    override = re.search(r"(?:^|[\s;&|(])TASK_CLAIM_SESSION=['\"]?([A-Za-z0-9._:-]+)", command)
    agent = event.get("agent_id")
    # Parallel subagents share a session id, so each claims under its own name.
    mine = (override[1] if override else os.environ.get("TASK_CLAIM_SESSION")) or (
        f"{base}.{agent}" if base and agent else base)
    deadline = time.monotonic() + DEADLINE_SECONDS
    edits = []
    # Read the whole command before the first claim, so a refusal leaves no claim.
    for action, targets, cwd in list(self_edits(command, event.get("cwd") or os.getcwd())):
        root = next((p for p in (Path(cwd), *Path(cwd).parents) if (p / ".git").exists()), None)
        if root is None or backend(root) != "github-issues":
            continue
        if not mine:
            raise Block("no session id, so the issue cannot be claimed. Set TASK_CLAIM_SESSION.")
        edits += [(action, cwd, remote_for(root, host, repo), issue) for host, repo, issue in targets]
    claimed = []
    try:
        for action, cwd, remote, issue in edits:
            if action == "release":
                # Best effort: exit 3 (not ours) leaves the claim alone.
                for session in dict.fromkeys((mine, base or mine)):
                    task_claim(script, cwd, remote, deadline, "release", issue, "--session", session)
                continue
            result = task_claim(script, cwd, remote, deadline, "claim", issue, "--session", mine)
            if result.returncode == 0:
                claimed.append((cwd, remote, issue))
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
        for cwd, remote, issue in claimed:
            task_claim(script, cwd, remote, time.monotonic() + 1, "release", issue, "--session", mine)
        raise
    if claimed:
        numbers = ", ".join(f"#{issue}" for _, _, issue in claimed)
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

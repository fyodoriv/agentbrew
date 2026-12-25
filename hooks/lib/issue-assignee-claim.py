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


class Block(Exception):
    pass


def self_edits(command, cwd):
    """Yield (action, issue words, repo, cwd) for each assignee change of the caller."""
    banned = runpy.run_path(str(LIB / "banned-items.py"))
    shell = runpy.run_path(str(LIB / "destructive-command.py"))
    for name, args in banned["shell_commands"](command, shell):
        if name == "cd" and args:
            target = os.path.expanduser(args[0])
            cwd = os.path.normpath(os.path.join(cwd, target))
        if name != "gh issue":
            continue
        words = iter(args)
        if shell["gh_command_word"](words) != "edit":
            continue
        issues, values, repo = [], {}, None
        for word in words:
            flag, equals, value = word.partition("=")
            if word.startswith("-R") and len(word) > 2 and not equals:
                flag, equals, value = "-R", "=", word[2:]
            if flag in FLAGS:
                value = value if equals else next(words, "")
                if flag in ("-R", "--repo"):
                    repo = value
                values.setdefault(flag, []).extend(value.split(","))
            elif not word.startswith("-"):
                issues.append(word)
        if "@me" in values.get("--add-assignee", []):
            yield "claim", issues, repo, cwd
        elif "@me" in values.get("--remove-assignee", []):
            yield "release", issues, repo, cwd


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


def remote_for(root, repo):
    """The claim lives on the repo that holds the issue, which --repo can name."""
    if not repo:
        return "origin"
    result = subprocess.run(["git", "-C", str(root), "remote", "get-url", "origin"],
                            capture_output=True, text=True, timeout=5)
    origin = result.stdout.strip()
    slug = "/".join(repo.split("/")[-2:])
    match = re.match(r"^(.*[:/])([^/:]+/[^/]+?)(\.git)?/?$", origin)
    if not match:
        raise Block(f"cannot find the remote of {slug}. Run the command from a checkout of that repo.")
    return "origin" if match[2].lower() == slug.lower() else f"{match[1]}{slug}.git"


def number(word):
    match = re.fullmatch(r"#?([0-9]+)|https://[^/]+/[^/]+/[^/]+/issues/([0-9]+)", word)
    if not match:
        raise Block("write the issue number as a literal in gh issue edit, so it can be claimed first.")
    return match[1] or match[2]


def task_claim(script, cwd, remote, deadline, *args):
    try:
        return subprocess.run(["node", script, *args, "--remote", remote], cwd=cwd, capture_output=True,
                              text=True, timeout=max(deadline - time.monotonic(), 0.1))
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Block(f"the claim could not run ({type(error).__name__}). Do not treat the issue as yours.")


def main():
    script = sys.argv[1]
    event = json.load(sys.stdin)
    command = event["tool_input"]["command"]
    base = str(event.get("session_id") or "")
    override = re.search(r"(?:^|[\s;&|(])TASK_CLAIM_SESSION=['\"]?([A-Za-z0-9._:-]+)", command)
    agent = event.get("agent_id")
    # Parallel subagents share a session id, so each claims under its own name.
    mine = (override[1] if override else os.environ.get("TASK_CLAIM_SESSION")) or (
        f"{base}.{agent}" if base and agent else base)
    deadline = time.monotonic() + DEADLINE_SECONDS
    claimed = []
    for action, issues, repo, cwd in self_edits(command, event.get("cwd") or os.getcwd()):
        root = next((p for p in (Path(cwd), *Path(cwd).parents) if (p / ".git").exists()), None)
        if root is None or backend(root) != "github-issues":
            continue
        if not mine:
            raise Block("no session id, so the issue cannot be claimed. Set TASK_CLAIM_SESSION.")
        remote = remote_for(root, repo)
        for issue in map(number, issues):
            if action == "release":
                # Best effort: exit 3 (not ours) leaves the claim alone.
                for session in dict.fromkeys((mine, base or mine)):
                    task_claim(script, cwd, remote, deadline, "release", issue, "--session", session)
                continue
            result = task_claim(script, cwd, remote, deadline, "claim", issue, "--session", mine)
            if result.returncode == 0:
                claimed.append(issue)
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
    if claimed:
        numbers = ", ".join(f"#{issue}" for issue in claimed)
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
    except (KeyError, TypeError, ValueError):
        sys.exit(0)

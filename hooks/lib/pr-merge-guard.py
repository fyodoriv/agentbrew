"""Check `gh pr merge` and `gh pr comment` before they run (issue #1384).

Reads the PreToolUse event on stdin and prints `allow`, or `block` and a message.
merge-guard.py beside this file reads the shell command. A merge fails closed.
A comment fails open: only a comment that GitHub shows as a repeat is refused.
"""

import json
import os
import runpy
import sys
import time
from datetime import datetime, timezone
from pathlib import Path


SHELL = runpy.run_path(str(Path(__file__).resolve().parent / "merge-guard.py"))
Refusal = SHELL["Refusal"]
literal = SHELL["literal"]
# One limit for every GitHub read of one Bash call.
SECONDS = 5
DAY = 24 * 60 * 60
# Wrappers that only print their words.
SKIP = ("echo", "printf", "grep", "rg")
DIRECT = "Write it as literal text: gh pr merge NUMBER -R OWNER/REPO."
COMMENT_VALUES = ("-b", "--body", "-F", "--body-file")


def git_subcommand(words):
    """The git subcommand of one simple command, or None."""
    for start, word in enumerate(words):
        if os.path.basename(word) != "git":
            continue
        rest = iter(words[start + 1:])
        for option in rest:
            if option in ("-C", "-c", "--git-dir", "--work-tree"):
                next(rest, None)
            elif not option.startswith("-"):
                return option
    return None


def gh_pr(words):
    """(action, repo before the action, words after it) of each `gh pr ACTION`."""
    for start, word in enumerate(words):
        if os.path.basename(word) != "gh":
            continue
        first = SHELL["after_repo_flags"](words, start + 1)
        second = SHELL["after_repo_flags"](words, first + 1)
        if words[first:first + 1] == ["pr"] and len(words) > second:
            yield words[second], SHELL["repo_flag"](words[start + 1:second]), words[second + 1:], start
        elif words[first:first + 1] == ["api"]:
            yield "api", None, words[first + 1:], start


def reviewed_since_commit(path):
    """True when an Agent call that did not fail follows the last `git commit`."""
    commits = []

    def visit(words, *_):
        if git_subcommand(words) == "commit":
            commits.append(True)

    agents, reviewed = set(), False
    try:
        with open(path, encoding="utf-8", errors="replace") as transcript:
            for line in transcript:
                if '"tool_' not in line:
                    continue
                try:
                    row = json.loads(line)
                    content = row["message"]["content"]
                except (ValueError, KeyError, TypeError):
                    continue
                if row.get("isSidechain") or not isinstance(content, list):
                    continue
                for item in content:
                    if not isinstance(item, dict):
                        continue
                    if item.get("type") == "tool_result":
                        if item.get("tool_use_id") in agents and not item.get("is_error"):
                            reviewed = True
                        continue
                    if item.get("type") != "tool_use":
                        continue
                    if item.get("name") in ("Agent", "Task"):
                        agents.add(item.get("id"))
                        continue
                    text = (item.get("input") or {}).get("command")
                    if item.get("name") != "Bash" or not isinstance(text, str) or "commit" not in text:
                        continue
                    commits.clear()
                    try:
                        SHELL["check"](text, None, None, 0, text, visit=visit, skip=SKIP)
                    except Refusal:
                        commits.append(True)  # An unreadable command may have committed.
                    if commits:
                        # Only a review that starts after this commit has seen it.
                        agents.clear()
                        reviewed = False
    except (OSError, TypeError):
        raise Refusal("The session transcript could not be read, so no fresh review is known.")
    return reviewed


def read(args, cwd, deadline):
    try:
        result = SHELL["run"](args, deadline, cwd)
        return json.loads(result.stdout)
    except (Refusal, ValueError):
        return None


def check_merge(options, repo, cwd, transcript, deadline):
    if options["admin"]:
        raise Refusal("--admin skips the required checks and reviews. Merge without it.")
    if options["auto"]:
        raise Refusal("--auto merges later, without this check. Wait for green checks and merge without it.")
    selector = options["selector"]
    if any(value and not literal(value) for value in (selector, repo)):
        raise Refusal(f"The pull request of this merge is not literal text. {DIRECT}")
    if cwd is None and not (repo and selector) and not SHELL["PR_URL"].fullmatch(selector or ""):
        raise Refusal(f"The folder of this merge is unknown. {DIRECT}")
    args = ["gh", "pr", "checks", *([selector] if selector else []), *(["--repo", repo] if repo else [])]
    checks = read([*args, "--json", "name,bucket"], cwd, deadline)
    if not isinstance(checks, list) or not checks:
        raise Refusal(
            f"`gh pr checks` gave no result within {SECONDS} seconds, or the PR has no checks. "
            "Run it, and merge only when every check passed.",
        )
    buckets = [check.get("bucket") if isinstance(check, dict) else None for check in checks]
    bad = [str(check.get("name")) for check, bucket in zip(checks, buckets) if bucket not in ("pass", "skipping")]
    if bad or "pass" not in buckets:
        raise Refusal(f"Not every check passed: {', '.join(bad[:5]) or 'all checks were skipped'}. Wait, then merge.")
    if not reviewed_since_commit(transcript):
        raise Refusal(
            "No fresh review follows the last commit. Start a review with the Agent tool, "
            "wait for it, then merge in a later call.",
        )


def comment_target(words, repo):
    """(selector, repo, edits the last comment) of the words after `gh pr comment`."""
    selector, edit = None, False
    words = iter(words)
    for word in words:
        flag, equals, value = word.partition("=")
        if flag in ("-R", "--repo"):
            repo = value if equals else next(words, "")
        elif flag in COMMENT_VALUES:
            if not equals:
                next(words, None)
        elif word in ("--edit-last", "--delete-last", "--help", "-h", "-w", "--web"):
            edit = True
        elif word.startswith("-R"):
            repo = word[2:]
        elif SHELL["REDIRECT"].fullmatch(word):
            if not SHELL["REDIRECT"].fullmatch(word)[1]:
                next(words, None)
        elif not word.startswith("-") and selector is None:
            selector = word
    return selector, repo, edit


def check_comment(selector, repo, cwd, deadline, posted):
    """Refuse a comment right after the user's own comment of the last 24 hours."""
    refusal = Refusal(
        "Your comment is already the last one on this PR and is less than 24 hours old. "
        "Edit it instead: gh pr comment NUMBER --edit-last.",
    )
    place = (selector, repo, cwd)
    if place in posted:
        raise refusal
    posted.add(place)
    if any(value and not literal(value) for value in (selector, repo)):
        return
    args = ["gh", "pr", "view", *([selector] if selector else []), *(["--repo", repo] if repo else [])]
    info = read([*args, "--json", "comments"], cwd, deadline)
    try:
        last = info["comments"][-1]
        created = datetime.fromisoformat(last["createdAt"].replace("Z", "+00:00"))
        age = (datetime.now(timezone.utc) - created).total_seconds()
        mine = last["viewerDidAuthor"] is True
    except (KeyError, TypeError, ValueError, IndexError, AttributeError):
        return
    if mine and age < DAY:
        raise refusal


def check_command(command, cwd, env_repo, transcript):
    deadline = time.monotonic() + SECONDS
    earlier, posted = set(), set()

    def visit(words, cwd, env_repo, deadline, _command):
        earlier.add(git_subcommand(words))
        for action, repo, rest, start in gh_pr(words):
            repo = repo or SHELL["assigned_repo"](words[:start], env_repo)
            if action == "api":
                if any(SHELL["API_MERGE"].fullmatch(word) for word in rest) and "PUT" in " ".join(rest).upper():
                    raise Refusal(f"A merge through the API skips this check. {DIRECT}")
            elif action == "merge":
                options = SHELL["merge_options"](rest)
                if options["skip"]:
                    continue
                if any(os.path.basename(word) == "xargs" for word in words[:start]):
                    raise Refusal(f"xargs hides the pull request of this merge. {DIRECT}")
                if earlier & {"commit", "push"}:
                    raise Refusal("This command commits or pushes before it merges. Merge in a later call.")
                check_merge(options, options["repo"] or repo, cwd, transcript, deadline)
            elif action == "comment":
                selector, repo, edit = comment_target(rest, repo)
                if not edit:
                    check_comment(selector, repo, cwd, deadline, posted)

    SHELL["check"](command, cwd, env_repo, deadline, command, visit=visit, skip=SKIP)


def main():
    try:
        event = json.load(sys.stdin)
        check_command(
            event["tool_input"]["command"], event.get("cwd") or os.getcwd(),
            os.environ.get("GH_REPO"), event.get("transcript_path"),
        )
    except Refusal as refusal:
        print(f"block\n{refusal}")
        return
    print("allow")


if __name__ == "__main__":
    main()

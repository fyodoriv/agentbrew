"""Find missing closeout steps in the latest Claude Code user turn."""

import fcntl
import json
import mmap
import os
import re
import shlex
import sys
from datetime import datetime
from pathlib import Path


def footer_labels():
    """Follow the owner config's workflow reference when it delegates the footer."""
    dotfiles = Path(os.environ.get("DOTFILES_DIR") or Path.home() / "apps/tooling/dotfiles")
    config = dotfiles / "config/agentfile-owner-rules.yaml"
    try:
        rules = config.read_text(encoding="utf-8")
        workflow = re.search(r'~/.config/agentbrew/owner-rules/[\w-]+\.md\b', rules)
        if workflow:
            rules = Path(workflow[0]).expanduser().read_text(encoding="utf-8")
        section = re.search(r"(?m)^## Status footer[^\n]*\n([\s\S]*?)(?=^## |\Z)", rules)
        if section:
            return re.findall(r'^\s*"\*\*([^*\n]+:)\*\*\s*<', section[1], re.MULTILINE)
    except (OSError, UnicodeError):
        pass
    return []


def has_footer(reply, labels):
    expected = iter(labels)
    label = next(expected)
    fenced = False
    lines = reply.strip().splitlines()
    for index, line in enumerate(lines):
        line = line.strip()
        if line.startswith(("```", "~~~")):
            fenced = not fenced
        if not fenced and re.match(rf"^\*\*{re.escape(label)}\*\*\s*\S", line):
            label = next(expected, None)
            if label is None:
                return index == len(lines) - 1
    return False


def latest_turn(path):
    """Read backwards to the user prompt, then replay only that turn."""
    turn = []
    with path.open("rb") as transcript, mmap.mmap(
        transcript.fileno(), 0, access=mmap.ACCESS_READ
    ) as data:
        end = len(data)
        while end > 0:
            start = data.rfind(b"\n", 0, end) + 1
            raw = data[start:end]
            end = start - 1
            if not raw.strip():
                continue
            try:
                row = json.loads(raw)
            except (ValueError, UnicodeError):
                # A partial row may hide the last edit or publish result.
                return None
            if (not isinstance(row, dict) or row.get("type") not in {"user", "assistant"}
                    or row.get("isSidechain")):
                continue
            message = row.get("message")
            if not isinstance(message, dict):
                continue
            content = message.get("content")
            if isinstance(content, str):
                content = [{"type": "text", "text": content}]
            blocks = [block for block in content if isinstance(block, dict)] if isinstance(content, list) else []
            types = [block.get("type") for block in blocks]
            if row.get("type") == "user" and "text" in types and "tool_result" not in types:
                notice = any(str(block.get("text", "")).lstrip().startswith("<task-notification>")
                             for block in blocks)
                origin = row.get("origin")
                notice = notice or (isinstance(origin, dict) and origin.get("kind") == "task-notification")
                if not (row.get("isMeta") or row.get("isCompactSummary") or notice):
                    return list(reversed(turn))
            turn.append((row, blocks))
    return None


def source_edit(name, arguments):
    if name == "Bash":
        outputs = re.findall(r"""(?:>>?|\btee(?:[ \t]+-a)?[ \t]+)[ \t]*['"]?([^\s;&|<>'"]+)""",
                             str(arguments.get("command", "")))
        return any(source_edit("Write", {"file_path": target}) for target in outputs)
    if name not in {"Edit", "MultiEdit", "Write"}:
        return False
    path = Path(str(arguments.get("file_path", "")))
    return (path.name in {"SKILL.md", "shared-rules.md", "agentfile-owner-rules.yaml"}
            or "owner-rules" in path.parts or "skill-plugins" in path.parts
            or path.parts[-2:] == ("templates", "AGENTS.md"))


def sync_command(command):
    try:
        words = shlex.split(command)
    except ValueError:
        return False
    return (len(words) >= 2 and Path(words[0]).name == "agentbrew" and words[1] == "sync"
            and all(word in {"--verbose", "--no-prune", "--no-recommended", "--sequential"} for word in words[2:]))


def timestamp(row):
    try:
        return datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp()
    except (AttributeError, KeyError, TypeError, ValueError):
        return None


def closeout(turn):
    calls = {}
    edited = published = False
    reply = ""
    first_tool_at = last_reply_at = None
    for row, blocks in turn:
        if row["type"] == "assistant":
            reply = "\n".join(block["text"] for block in blocks
                              if block.get("type") == "text" and isinstance(block.get("text"), str))
            last_reply_at = timestamp(row)
        for block in blocks:
            if row["type"] == "assistant" and block.get("type") == "tool_use" and block.get("id"):
                calls[block["id"]] = block
                if first_tool_at is None:
                    first_tool_at = timestamp(row)
            if row["type"] != "user" or block.get("type") != "tool_result":
                continue
            call = calls.pop(block.get("tool_use_id"), None)
            if not call or block.get("is_error"):
                continue
            name, arguments = call.get("name"), call.get("input")
            if not isinstance(name, str) or not isinstance(arguments, dict):
                continue
            if source_edit(name, arguments):
                edited = True
            elif name == "Bash" and sync_command(str(arguments.get("command", ""))):
                edited = False
            elif name == "Artifact" and arguments.get("action", "publish") == "publish":
                published = True
    long_run = (first_tool_at is not None and last_reply_at is not None
                and last_reply_at - first_tool_at >= 300)
    return reply, edited, long_run and not published


def new_reminders(session, reminders):
    # One cache file per session. It holds only reminder IDs and can be removed
    # after the session ends. Lock the read and update to prevent duplicate blocks.
    state_dir = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    state_dir = state_dir / "agentbrew/closeout-before-stop"
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state_dir / session).open("a+", encoding="utf-8") as state:
        fcntl.flock(state, fcntl.LOCK_EX)
        state.seek(0)
        seen = set(state.read().splitlines())
        pending = {key: reason for key, reason in reminders.items() if key not in seen}
        state.writelines(key + "\n" for key in pending)
    return pending.values()


def main():
    event = json.load(sys.stdin)
    session = event.get("session_id")
    if (event.get("hook_event_name") != "Stop" or event.get("stop_hook_active")
            or event.get("agent_id") or event.get("agent_transcript_path")
            or not isinstance(session, str) or not re.fullmatch(r"[\w-]{1,128}", session)):
        return
    path = Path(event["transcript_path"]).expanduser()
    if "subagents" in path.parts or not path.is_file():
        return
    turn = latest_turn(path)
    if turn is None:
        return
    reply, needs_sync, needs_artifact = closeout(turn)
    if isinstance(event.get("last_assistant_message"), str):
        reply = event["last_assistant_message"]
    reminders = {}
    labels = footer_labels()
    if labels and reply.strip() and not has_footer(reply, labels):
        reminders["footer"] = "Add the status footer from the owner workflow to your final reply."
    if needs_sync:
        reminders["sync"] = "Run agentbrew sync after the rule or skill source edit."
    if needs_artifact:
        reminders["artifact"] = "Close the long run with a published Artifact or the owner workflow's private report fallback."
    if reminders:
        reasons = new_reminders(session, reminders)
        print(" ".join(reasons))


if __name__ == "__main__":
    main()

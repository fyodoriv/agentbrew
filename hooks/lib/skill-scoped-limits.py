#!/usr/bin/env python3
"""Evaluate one Claude Code PreToolUse event without logging input data."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
LIMITS = {"read-only", "no-questions-when-unattended", "no-installs"}
SKILL_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*")
INSTALL = re.compile(
    r"(?:npm\s+(?:install|i|ci|add)|(?:pnpm|yarn|bun)\s+(?:install|i|add)"
    r"|(?:pip3?|python3?\s+-m\s+pip|uv\s+pip|brew)\s+install)(?=\s|$)"
)
SECRET_VAR = re.compile(
    r"(?<!\\)\$(?:\{(?P<braced>[A-Za-z_]\w*)\}|(?P<plain>[A-Za-z_]\w*))",
)
SECRET_NAME = re.compile(
    r"(?:^|_)(?:TOKEN|API_KEY|SECRET|PASSWORD|CREDENTIALS?|PRIVATE_KEY)$",
    re.IGNORECASE,
)


def latest_skill(transcript, current_id):
    """Track Skill calls in the transcript's session scope, skipping failed calls."""
    calls = {}
    try:
        with Path(transcript).open(encoding="utf-8", errors="replace") as rows:
            for row in rows:
                try:
                    entry = json.loads(row)
                except ValueError:
                    continue
                if not isinstance(entry, dict) or entry.get("type") not in ("assistant", "user"):
                    continue
                message = entry.get("message")
                blocks = message.get("content") if isinstance(message, dict) else None
                if not isinstance(blocks, list):
                    continue
                blocks = [block for block in blocks if isinstance(block, dict)]
                if current_id and any(block.get("id") == current_id for block in blocks):
                    break
                for block in blocks:
                    if entry["type"] == "assistant" and block.get("type") == "tool_use" and block.get("name") == "Skill":
                        args = block.get("input")
                        call_id = block.get("id")
                        if isinstance(call_id, str):
                            calls[call_id] = args.get("skill") if isinstance(args, dict) else None
                    if entry["type"] == "user" and block.get("type") == "tool_result" and block.get("is_error") is True:
                        call_id = block.get("tool_use_id")
                        if isinstance(call_id, str):
                            calls.pop(call_id, None)
    except OSError:
        return None
    return next(reversed(calls.values()), None)


def skill_frontmatter(event):
    name = latest_skill(event.get("transcript_path") or "", event.get("tool_use_id"))
    if not isinstance(name, str) or not SKILL_NAME.fullmatch(name):
        return {}
    cwd = Path(os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ".").resolve()
    config = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    for root in (config, *(base / ".claude" for base in (cwd, *cwd.parents))):
        try:
            with (root / "skills" / name / "SKILL.md").open(encoding="utf-8") as body:
                if body.readline().rstrip() != "---":
                    return {}
                fields = {}
                for line in body:
                    if line.rstrip() == "---":
                        return fields
                    key, colon, value = line.partition(":")
                    if colon and key in ("limits", "disallowed-tools"):
                        if key in fields:
                            return {}
                        fields[key] = value.strip()
                return {}
        except FileNotFoundError:
            continue
        except (OSError, UnicodeError):
            return {}
    return {}


def declares_limit(fields, limit):
    try:
        values = json.loads(fields.get("limits", "[]"))
    except ValueError:
        return False
    return isinstance(values, list) and all(
        isinstance(item, str) and item in LIMITS for item in values
    ) and limit in values


def edit_denied(event, tool):
    fields = skill_frontmatter(event)
    # Claude also uses this declaration natively for the current turn.
    return tool in re.split(r"[ ,]+", fields.get("disallowed-tools", "")) or declares_limit(fields, "read-only")


def shell_limits(command, background):
    # Reuse the hook shell filter so examples in quotes and heredocs stay data.
    code = subprocess.run(
        ["perl", str(Path(__file__).with_name("shell-code-only.pl")), "--skill-limits"],
        input=command, capture_output=True, text=True, check=True,
    ).stdout
    code = re.sub(r"[<>]&[0-9-]+", "", code)
    parts = re.split(r"(&&|\|\||[;&|\n])", code)
    installs = False
    for index in range(0, len(parts), 2):
        part = parts[index].strip()
        end = parts[index + 1] if index + 1 < len(parts) else ""
        part = re.sub(r"^(?:(?:[A-Za-z_]\w*=\S*|command|exec|env)\s+)+", "", part)
        if re.search(r"(?:^|\s)--watch(?:\s|=|$)", part) and not re.match(
            r"(?:echo|printf|rg|grep|git\s+grep)(?=\s|$)", part
        ):
            return "Use a one-shot command. --watch keeps the shell running.", False
        if re.match(r"npm\s+run\s+dev(?=\s|$)", part) and not (background or end == "&"):
            return "Run npm run dev with Bash run_in_background enabled.", False
        # Captured or redirected output does not go to the tool transcript.
        if end != "|" and not re.search(r"(?:^|\s)(?:1)?>(?!&)", part):
            if (
                re.match(r"(?:gh\s+auth\s+token|printenv)(?=\s|$)", part)
                or part == "env"
                or re.match(r"security\s+find-(?:generic|internet)-password\b.*\s-[\w]*[gw](?=\s|$)", part)
                or (
                    re.match(r"(?:echo|printf)\s+", part)
                    and any(SECRET_NAME.search(match["braced"] or match["plain"]) for match in SECRET_VAR.finditer(part))
                )
            ):
                return "Keep credential values out of Bash output. Print presence or status only.", False
        installs |= bool(INSTALL.match(part))
    return "", installs


def evaluate(event):
    tool = event.get("tool_name")
    if event.get("hook_event_name") != "PreToolUse":
        return ""
    if tool == "Bash":
        args = event.get("tool_input") or {}
        reason, installs = shell_limits(args.get("command") or "", args.get("run_in_background") is True)
        if reason:
            return reason
        fields = skill_frontmatter(event)
        denied = set(re.split(r"[ ,]+", fields.get("disallowed-tools", "")))
        if declares_limit(fields, "read-only") or EDIT_TOOLS.intersection(denied):
            # Only simple probes. Unknown programs can write even without redirects.
            if not re.fullmatch(r"(?:pwd|git status(?: --short)?|(?:cat|ls)(?: [a-zA-Z0-9_./][a-zA-Z0-9_./-]*)*)",
                                args.get("command") or ""):
                return "The active skill is read-only. Use a file reader or a simple status check."
        if installs and declares_limit(fields, "no-installs"):
            return "The active skill declares no-installs. Use the existing dependencies."
    elif tool in EDIT_TOOLS and edit_denied(event, tool):
        return "The active skill declares read-only. Report findings without editing."
    elif tool == "AskUserQuestion" and (
        os.environ.get("AGENTBREW_UNATTENDED") == "1"
        or os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith("sdk")
    ) and declares_limit(skill_frontmatter(event), "no-questions-when-unattended"):
        return "The active skill disallows questions in unattended runs. Record the pending decision."
    return ""


if __name__ == "__main__":
    try:
        event = json.load(sys.stdin)
        if isinstance(event, dict):
            print(evaluate(event))
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        # A broken transcript or shell helper cannot be treated as policy data.
        sys.exit(1)

"""Evaluate the text pilot in a private per-attempt directory. Emit only check IDs."""

import json
from pathlib import Path
import runpy
import sys
from uuid import UUID


def main():
    data = json.load(sys.stdin)
    session = data["session"]
    if str(UUID(session)) != session or not UUID(session).int:
        return 1
    root = Path.cwd()
    if root != Path.home().resolve() or any(root.iterdir()):
        return 1
    # The pilot has no active Skill. Never open a supplied transcript path.
    trace = root / "trial.jsonl"
    trace.write_text(json.dumps({"sessionId": session, "type": "user", "message": {"content": []}}) + "\n")
    path = root / "sample.txt"
    content = data["content"]
    path.write_text(content, encoding="utf-8")
    event = {
        "tool_name": "Write", "hook_event_name": "PreToolUse",
        "session_id": session, "transcript_path": str(trace), "cwd": str(root),
        "tool_input": {"file_path": str(path), "content": content},
    }
    lib = Path(__file__).resolve().parents[2] / "hooks" / "lib"
    # Call the evaluators directly. The live wrappers can bypass on error.
    limits = runpy.run_path(str(lib / "skill-scoped-limits.py"))
    if limits["evaluate"](event) != "":
        return 1
    banned = runpy.run_path(str(lib / "banned-items.py"))
    rules = list(banned["load_rules"]())
    if not rules or banned["check_config"](str(path), content, "", rules) is not None:
        return 1
    event["hook_event_name"] = "PostToolUse"
    owner = runpy.run_path(str(lib / "owner-text-warnings.py"))
    if owner["edit_warning"](event) != "":
        return 1
    print("skill-scoped-limits banned-items owner-text-warnings")
    return 0


if __name__ == "__main__":
    sys.exit(main())

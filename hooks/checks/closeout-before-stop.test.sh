#!/bin/bash
set -euo pipefail

hook_dir="${BASH_SOURCE[0]%/*}"
# shellcheck source=../lib/stdin-json.sh
source "$hook_dir/../lib/stdin-json.sh"

hook_python -S - "$hook_dir/closeout-before-stop.sh" <<'PY'
import json
import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory


def row(kind, content, seconds=0, **extra):
    instant = datetime(2026, 11, 22, tzinfo=timezone.utc) + timedelta(seconds=seconds)
    return {"type": kind, "timestamp": instant.isoformat(), "message": {"content": content}, **extra}


def call(tool_id, name, **arguments):
    return row("assistant", [{"type": "tool_use", "id": tool_id, "name": name, "input": arguments}])


def result(tool_id, failed=False):
    return row("user", [{"type": "tool_result", "tool_use_id": tool_id, "is_error": failed}])


with TemporaryDirectory(prefix="closeout-stop-") as scratch:
    root = Path(scratch)
    env = dict(os.environ, HOME=scratch, DOTFILES_DIR=str(root / "dotfiles"),
               XDG_CACHE_HOME=str(root / "cache"), HOOK_DECISIONS_LOG=str(root / "decisions"),
               HOOK_REPORT_ONLY_FILE="/dev/null", HOOK_BYPASS_CLOSEOUT_BEFORE_STOP="0",
               ALWAYS_ON_STOP_GUARD="off")
    config = root / "dotfiles/config/agentfile-owner-rules.yaml"
    config.parent.mkdir(parents=True)
    config.write_text("rules: |\n  Follow ~/.config/agentbrew/owner-rules/workflow.md\n")
    workflow = root / ".config/agentbrew/owner-rules/workflow.md"
    workflow.parent.mkdir(parents=True)
    # Changed labels prove the hook reads the dotfiles rule at runtime.
    workflow.write_text('''## Status footer and judge
"**Next work:** <next>"
"**In flight:** <work>"
"**Owner action:** <action>"
## Shared memory
''')
    transcript = root / "transcript.jsonl"
    footer = "**Next work:** none\n**In flight:** none\n**Owner action:** none"
    prompt = row("user", "Run the fixtures.")

    def check(label, session, expected, *rows, reasons=(), dispatcher=False, **event_fields):
        transcript.write_text("".join(json.dumps(r) + "\n" for r in rows))
        event = {"hook_event_name": "Stop", "session_id": session,
                 "transcript_path": str(transcript), "stop_hook_active": False, **event_fields}
        command = ["bash", sys.argv[1]]
        if dispatcher:
            dispatch = Path(sys.argv[1]).parent.parent / "dispatch.sh"
            command = ["bash", str(dispatch), "always-on-watch-stop", "closeout-before-stop"]
        run = subprocess.run(command, input=json.dumps(event),
                             text=True, capture_output=True, env=env)
        assert run.returncode == expected and not run.stdout, (label, run)
        for reason in reasons:
            assert reason in run.stderr, (label, run.stderr)
        print(label)

    missing = row("assistant", "Done.")
    complete = row("assistant", footer)
    edit = call("edit", "Edit", file_path="/fixture/skills/workflow/SKILL.md")
    rule = call("rule", "Write", file_path="/fixture/docs/shared-rules.md")
    sync = call("sync", "Bash", command="agentbrew sync")
    build = call("build", "Bash", command="npm run build")
    publish = call("artifact", "Artifact", action="publish", file_path="/fixture/report.html")
    long_reply = row("assistant", footer, seconds=301)

    check("missing footer blocks", "footer", 2, prompt, missing, reasons=("status footer",))
    check("second Stop in the same session allows", "footer", 0, prompt, missing)
    check("configured footer allows", "complete", 0, prompt, complete)
    check("Stop payload can supply text still pending in transcript", "payload", 0,
          prompt, missing, last_assistant_message=footer)
    check("Stop payload can be the first reply evidence", "payload-only", 2,
          prompt, last_assistant_message="Done.", reasons=("status footer",))
    check("footer in another message does not count", "old-footer", 2,
          prompt, complete, missing, reasons=("status footer",))
    check("active Stop allows", "active", 0, prompt, missing, stop_hook_active=True)
    check("subagent payload allows", "subagent", 0, prompt, missing, agent_id="child")
    check("subagent event allows", "subagent-event", 0,
          prompt, missing, hook_event_name="SubagentStop")
    check("Bash source write needs sync", "shell-source", 2, prompt,
          call("out", "Bash", command="echo text > SKILL.md"), result("out"), complete, reasons=("agentbrew sync",))
    check("source edit without sync blocks", "edit", 2,
          prompt, edit, result("edit"), complete, reasons=("agentbrew sync",))
    check("rule edit without sync blocks", "rule", 2,
          prompt, rule, result("rule"), complete, reasons=("agentbrew sync",))
    check("a later missing step gets its own reminder", "footer", 2,
          prompt, edit, result("edit"), missing, reasons=("agentbrew sync",))
    check("sync after edit allows", "synced", 0,
          prompt, edit, result("edit"), sync, result("sync"), complete)
    check("sync before edit blocks", "early-sync", 2,
          prompt, sync, result("sync"), edit, result("edit"), complete, reasons=("agentbrew sync",))
    check("failed sync blocks", "failed-sync", 2,
          prompt, edit, result("edit"), sync, result("sync", True), complete, reasons=("agentbrew sync",))
    check("sync dry run blocks", "dry-sync", 2,
          prompt, edit, result("edit"), call("dry", "Bash", command="agentbrew sync --dry-run"),
          result("dry"), complete, reasons=("agentbrew sync",))
    check("failed source edit allows", "failed-edit", 0,
          prompt, edit, result("edit", True), complete)
    check("long run without Artifact blocks", "long", 2,
          prompt, build, result("build"), long_reply, reasons=("published Artifact",))
    check("long run with confirmed Artifact allows", "published", 0,
          prompt, build, result("build"), publish, result("artifact"), long_reply)
    check("listing Artifacts does not count as publication", "list", 2,
          prompt, build, result("build"), call("list", "Artifact", action="list"),
          result("list"), long_reply, reasons=("published Artifact",))
    check("failed publication blocks", "failed-publish", 2,
          prompt, build, result("build"), publish, result("artifact", True), long_reply,
          reasons=("published Artifact",))
    notice = row("user", "<task-notification>Done</task-notification>", origin={"kind": "task-notification"})
    check("a task notice does not reset the turn", "notice", 2,
          prompt, edit, result("edit"), notice, complete, reasons=("agentbrew sync",))
    check("previous turn does not trigger a reminder", "old-edit", 0,
          prompt, edit, result("edit"), prompt, complete)
    check("invalid session ID allows", "../outside", 0, prompt, missing)
    check("dispatcher relays a missing footer block", "dispatcher", 2,
          prompt, missing, dispatcher=True, reasons=("status footer",))
    check("dispatcher allows the second Stop", "dispatcher", 0, prompt, missing, dispatcher=True)
    config.unlink()
    check("missing owner config allows a short turn", "configless", 0, prompt, missing)
PY

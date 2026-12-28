#!/bin/bash
# agentbrew/hooks/checks/tasks-md-backend-guard.sh
#
# **Hook**: tasks-md-backend-guard
# **Event**: PreToolUse on Bash|Write|Edit
# **Verdict**: block
# **Source rule**: shared-rules.md "Task queues" (one task source per repo)
#
# Blocks an agent Write or Edit to a TASKS.md when the repo's declared task
# backend is `github-issues` or `jira`. A repo has one task source; parallel
# sessions conflict when they also write a TASKS.md.
# Checks the prediction fields when a command creates a GitHub task.
#
# The backend is read at the git root that holds the file, in order:
# Agentfile.yaml / Agentfile.yml / Agentfile `task_backend:`, then
# `.agents/tasks.config.yaml`, then `.tasksmd.json` `backend`.
#
# **Bypass**: `HOOK_BYPASS_TASKS_MD_BACKEND_GUARD=1`.
# **Test**: `bash tasks-md-backend-guard.test.sh`

set -euo pipefail

export PATH=/usr/bin:/bin

# The pinned PATH holds no Homebrew folder, so look there for jq by name.
if ! type -P jq >/dev/null && [ ! -x "${DOTFILES_JQ:-}" ]; then
  for brew_jq in /opt/homebrew/bin/jq /usr/local/bin/jq /home/linuxbrew/.linuxbrew/bin/jq; do
    [ -x "$brew_jq" ] || continue
    export DOTFILES_JQ="$brew_jq"
    break
  done
fi

hook_dir="${BASH_SOURCE[0]%/*}"
[[ "${BASH_SOURCE[0]}" == */* ]] || hook_dir=.
hook_dir="$(CDPATH='' cd -- "${hook_dir:-/}" && pwd)"
if [ -d "$hook_dir/lib" ]; then hook_lib="$hook_dir/lib"; else hook_lib="$hook_dir/../lib"; fi
# shellcheck source=../lib/stdin-json.sh
source "$hook_lib/stdin-json.sh"
# shellcheck source=../lib/verdict.sh
source "$hook_lib/verdict.sh"

readonly HOOK_ID=tasks-md-backend-guard

if [ "${HOOK_BYPASS_TASKS_MD_BACKEND_GUARD:-0}" = "1" ]; then
  verdict_bypass "$HOOK_ID" "HOOK_BYPASS_TASKS_MD_BACKEND_GUARD=1"
fi

INPUT="$(read_hook_stdin)"

status=0
result=$(/usr/bin/python3 -I -S - "$hook_lib" 3<<<"$INPUT" 2>/dev/null <<'PY'
from pathlib import Path
import json
import os
import re
import runpy
import sys

try:
    with os.fdopen(3) as stream:
        event = json.load(stream)
    if event.get("hook_event_name") != "PreToolUse":
        sys.exit(14)
    tool = event["tool_name"]
    if tool == "Bash":
        command = event["tool_input"].get("command", "")
        if isinstance(command, str) and all(word in command.lower() for word in ("gh", "issue", "tasks.md")):
            working_dir = Path(event.get("cwd") or os.getcwd())
            issue_guard = runpy.run_path(str(Path(sys.argv[1]) / "banned-items.py"))
            missing = issue_guard["missing_task_issue_fields"](command, working_dir)
            if missing:
                print(f"{tool} {', '.join(missing)}")
                sys.exit(12)
        sys.exit(14)
    if tool not in ("Edit", "Write"):
        sys.exit(14)
    file = Path(event["tool_input"]["file_path"])
    if file.name != "TASKS.md":
        sys.exit(14)
    working_dir = Path(event.get("cwd") or os.getcwd())
except (KeyError, TypeError, ValueError):
    sys.exit(14)

if not file.is_absolute():
    file = working_dir / file
directory = file.parent
root = next((p for p in (directory, *directory.parents) if (p / ".git").exists()), None)
if root is None:
    sys.exit(10)

def yaml_backend(path):
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    match = re.search(r"^task_backend:[ \t]*[\"']?([A-Za-z-]+)", text, re.M)
    return match.group(1) if match else None

backend = None
for name in ("Agentfile.yaml", "Agentfile.yml", "Agentfile"):
    if (root / name).is_file():
        backend = yaml_backend(root / name)
        break
if backend is None:
    backend = yaml_backend(root / ".agents" / "tasks.config.yaml")
if backend is None:
    try:
        backend = json.loads((root / ".tasksmd.json").read_text(encoding="utf-8")).get("backend")
    except (OSError, ValueError, AttributeError):
        backend = None
print(f"{tool} {backend or 'tasks-md'}")
sys.exit(11 if backend in ("github-issues", "jira") else 0)
PY
) || status=$?

if [[ -n "$result" ]]; then
  export HOOK_EVENT_NAME=PreToolUse HOOK_TOOL_NAME="${result%% *}"
fi
backend="${result#* }"

case "$status" in
  0) verdict_allow "$HOOK_ID" "TASKS.md is this repo's task source" ;;
  11)
    if [ "$backend" = jira ]; then
      verdict_block "$HOOK_ID" "This repo's task backend is jira, not TASKS.md. A repo has one task source. File or update the task in Jira instead; do not create or edit TASKS.md."
    fi
    verdict_block "$HOOK_ID" "This repo's task backend is github-issues, not TASKS.md. File it with scripts/add-task.sh or gh issue create with all five fields and --label tasks.md. Claim with the task-claim skill, then gh issue edit <N> --add-assignee @me. Close with Closes #N in the PR."
    ;;
  12) verdict_block "$HOOK_ID" "Missing or blank GitHub task fields: $backend. Pass --body-file with the absolute path of an existing file containing Hypothesis, Measurement, Success, Pivot and Anchor." ;;
  10) verdict_bypass "$HOOK_ID" "TASKS.md is not inside a git repo" ;;
  *) verdict_bypass "$HOOK_ID" "outside task file edit events" ;;
esac

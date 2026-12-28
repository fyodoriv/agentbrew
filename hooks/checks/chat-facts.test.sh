#!/bin/bash
set -euo pipefail

hook_dir="${BASH_SOURCE[0]%/*}"
# shellcheck source=../lib/stdin-json.sh
source "$hook_dir/../lib/stdin-json.sh"

hook_python -S - "$hook_dir/chat-facts.sh" <<'PY'
import json
import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory

hook = sys.argv[1]
reader = Path(hook).resolve().parent.parent / "lib/chat-facts.py"
SECRET = "synthetic-private-text"


def write(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))


def assistant(message_id, blocks, output):
    usage = {"input_tokens": 1, "cache_creation_input_tokens": 2,
             "cache_read_input_tokens": 3, "output_tokens": output}
    return {"type": "assistant", "message": {"id": message_id, "model": "model-a",
                                             "content": blocks, "usage": usage}}


def use(call, name="Bash"):
    return {"type": "tool_use", "id": call, "name": name, "input": {"command": SECRET}}


def result(call, text="", failed=False, **extra):
    block = {"type": "tool_result", "tool_use_id": call, "is_error": failed, "content": text + SECRET}
    return {"type": "user", "message": {"content": [block]}, **extra}


def codex(kind, **payload):
    return {"type": kind, "timestamp": "2026-11-03T10:00:00Z", "payload": payload}


def command(code):
    return codex("event_msg", type="item_completed",
                 item={"type": "CommandExecution", "exit_code": code, "command": SECRET})


with TemporaryDirectory(prefix="chat-facts-") as scratch:
    root = Path(scratch)
    env = dict(os.environ, HOME=scratch, XDG_STATE_HOME=str(root / "state"),
               XDG_CACHE_HOME=str(root / "cache"), HOOK_DECISIONS_LOG=str(root / "decisions"),
               HOOK_REPORT_ONLY_FILE="/dev/null", HOOK_BYPASS_CHAT_FACTS="0",
               CHAT_FACTS_FOREGROUND="1")
    env.pop("CLAUDE_CONFIG_DIR", None)
    env.pop("CODEX_HOME", None)
    repo = root / "apps/demo-repo"
    (repo / ".git").mkdir(parents=True)

    claude = root / ".claude/projects/-demo/11111111-aaaa.jsonl"
    write(claude, [
        {"type": "user", "timestamp": "2026-11-02T09:00:00Z", "cwd": str(repo),
         "message": {"content": SECRET}},
        # One streamed message has one row per block. Its usage counts once.
        assistant("m1", [use("ok")], 4),
        assistant("m1", [use("one")], 4),
        assistant("m2", [use("high"), use("hook"), use("denied"), use("read", "Read")], 10),
        result("ok"),
        result("one", "Exit code 1\n", True),
        result("high", "Exit code 127\n", True),
        result("hook", "PreToolUse:Bash hook error: ", True),
        result("denied", "", True, toolDenialKind="permission-rule"),
        result("read", "", True),
        {"type": "system", "subtype": "compact_boundary"},
    ])
    session = "22222222-bbbb-cccc-dddd-eeeeeeeeeeee"
    write(root / f".codex/sessions/2026/11/03/rollout-2026-11-03T10-00-00-{session}.jsonl", [
        codex("session_meta", id=session, cwd="/gone",
              git={"repository_url": "git@example.com:owner/other-repo.git"}),
        codex("turn_context", model="model-b"),
        command(0), command(1), command(2), command(None),
        codex("response_item", type="custom_tool_call_output",
              output="Script failed\nOutput:\nScript error:\nCommand blocked by PreToolUse hook: " + SECRET),
        # A command that only prints the refusal words is not a refusal.
        codex("response_item", type="custom_tool_call_output",
              output="x" * 400 + "Command blocked by PreToolUse hook"),
        codex("event_msg", type="item_completed", item={"type": "McpToolCall", "status": "failed"}),
        codex("compacted"),
        codex("event_msg", type="token_count", info={"total_token_usage": {"total_tokens": 50}}),
        codex("event_msg", type="token_count", info={"total_token_usage": {"total_tokens": 90}}),
    ])
    write(root / ".claude/projects/-demo/journal.jsonl", [{"type": "started", "note": SECRET}])

    database = root / "state/agentbrew/chat-facts.sqlite3"
    columns = ("session_id agent model day repo commands exit_1 exit_higher "
               "failures refusals compactions tokens").split()

    lock = root / "state/agentbrew/chat-facts.lock"

    def run(extra=None, minutes_since_last=11):
        # The hook starts a sweep only when the last one is 10 minutes old.
        if lock.exists():
            then = time.time() - 60 * minutes_since_last
            os.utime(lock, (then, then))
        return subprocess.run(["bash", hook], input=json.dumps({"hook_event_name": "Stop"}),
                              env=dict(env, **(extra or {})), capture_output=True, text=True, timeout=60)

    def rows():
        if not database.exists():
            return {}
        with sqlite3.connect(database) as db:
            # The background sweep creates the private file before it creates the table.
            if not db.execute("select 1 from sqlite_master where type='table' and name='facts'").fetchone():
                return {}
            return {row[0]: row[1:] for row in db.execute(f"select {','.join(columns)} from facts")}

    def check(name, got, want):
        if got != want:
            sys.exit(f"chat-facts: {name}: got {got!r}, want {want!r}")
        print(f"ok {name}")

    done = run({"HOOK_BYPASS_CHAT_FACTS": "1"})
    check("bypass writes nothing", (done.returncode, database.exists()), (0, False))

    done = run()
    check("Stop is never held", done.returncode, 0)
    want = {
        "11111111-aaaa": ("claude", "model-a", "2026-11-02", "demo-repo", 5, 1, 1, 3, 2, 1, 26),
        f"codex:{session}": ("codex", "model-b", "2026-11-03", "other-repo", 4, 1, 1, 3, 1, 1, 90),
    }
    check("one row for each session", rows(), want)
    check("no text or path is saved", [word for word in (SECRET, str(repo), "/gone")
                                       if word.encode() in database.read_bytes()], [])
    check("the table is private", database.stat().st_mode & 0o777, 0o600)

    claude.unlink()
    run()
    check("a row outlives its file", rows(), want)

    write(claude, [{"type": "user", "timestamp": "2026-11-02T09:00:00Z", "cwd": str(repo),
                    "message": {"content": "x"}}, assistant("m9", [use("again")], 1), result("again")])
    done = run(minutes_since_last=9)
    check("a stop within 10 minutes starts no sweep", (done.returncode, rows()), (0, want))
    run()
    check("an old lock starts a sweep; a changed file updates its row", rows()["11111111-aaaa"][4:], (1, 0, 0, 0, 0, 0, 7))

    database.unlink()
    database.touch(mode=0o600)
    check("the sweep has created the file but not the table", rows(), {})
    database.unlink()
    done = run({"CHAT_FACTS_FOREGROUND": "0"})
    for _ in range(100):
        if len(rows()) == 2:
            break
        time.sleep(0.1)
    check("the default run works in the background", (done.returncode, len(rows())), (0, 2))

    viewer = root / ".agentsview/sessions.db"
    viewer.parent.mkdir()
    with sqlite3.connect(viewer) as db:
        db.execute("create table sessions(id text, agent text, started_at text)")
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        db.executemany("insert into sessions values (?, ?, ?)", [
            ("11111111-aaaa", "claude", now), ("lost", "claude", now), ("kimi:x", "kimi", now),
            ("old", "claude", "2020-01-01T00:00:00Z")])
    done = subprocess.run([sys.executable, "-I", str(reader), "coverage"], env=env,
                          capture_output=True, text=True, timeout=60, check=True)
    report = json.loads(done.stdout)
    check("coverage counts the last 7 days", (report["sessions"], report["with_row"], report["share"]),
          (2, 1, 50.0))
    check("a row is 1 KB or less", 0 < report["bytes_per_row"] <= 1024, True)
PY

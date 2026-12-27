"""Keep one row of numbers for each agent chat, so it outlives the chat file.

  chat-facts.py sweep      update the rows of the chat files that changed
  chat-facts.py coverage   share of the viewer's recent sessions that have a row

A row holds no text, command line or path. See docs/observability.md "Chat facts".
"""

from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

COLUMNS = ("session_id", "agent", "model", "day", "repo", "commands", "exit_1", "exit_higher",
           "failures", "refusals", "compactions", "tokens")
# The size and time of the file tell the next sweep whether to read it again.
SEEN = ("file_size", "file_mtime_ns")
CODEX_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
# A refusal starts the output. The same words later are only text a command read.
CODEX_REFUSAL = re.compile(r"\A(?:Script failed\n.{0,120}?Script error:\n)?Command blocked by PreToolUse hook", re.DOTALL)
EXIT = re.compile(r"Exit code (\d+)")
TOKEN_KEYS = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")


def state_dir():
    return Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "agentbrew"


def chat_files():
    """Yield (agent, session id, path), with the session id that AgentsView uses."""
    claude = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "projects"
    for path in claude.rglob("*.jsonl"):
        yield "claude", path.stem, path
    codex = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "sessions"
    for path in codex.rglob("*.jsonl"):
        found = CODEX_ID.search(path.stem)
        if found:
            yield "codex", f"codex:{found[0]}", path


def records(path):
    with path.open("rb") as lines:
        for line in lines:
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict):
                yield record


def text_of(content):
    if isinstance(content, list):
        return "\n".join(str(block.get("text", "")) for block in content if isinstance(block, dict))
    return content if isinstance(content, str) else ""


def repo_name(folder):
    """The repository name of a session folder, never its path."""
    if not folder:
        return ""
    path = Path(folder)
    for parent in (path, *path.parents):
        marker = parent / ".git"
        if marker.is_dir():
            return parent.name
        if marker.is_file():
            # A worktree names its repository in "gitdir: <repo>/.git/worktrees/<name>".
            common = re.search(r"gitdir: (.*?)/\.git/worktrees/", marker.read_text(errors="replace"))
            return Path(common[1]).name if common else parent.name
    # The folder is removed already. Orca keeps the repository name above the workspace.
    orca = re.search(r"/orca/workspaces/([^/]+)/", folder)
    return orca[1] if orca else path.name


def claude_facts(path, row):
    commands, results, usage = set(), {}, {}
    seen = False
    folder = ""
    for record in records(path):
        kind = record.get("type")
        folder = folder or record.get("cwd") or ""
        row["day"] = row["day"] or str(record.get("timestamp") or "")[:10]
        if kind == "system" and record.get("subtype") == "compact_boundary":
            row["compactions"] += 1
        message = record.get("message")
        if kind not in ("user", "assistant") or not isinstance(message, dict):
            continue
        seen = True
        content = message.get("content")
        blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
        if kind == "assistant":
            model = message.get("model")
            if model and model != "<synthetic>":
                row["model"] = model
            used = message.get("usage")
            if isinstance(used, dict):
                # One streamed message repeats its usage on each of its rows.
                usage[message.get("id")] = sum(used.get(key) or 0 for key in TOKEN_KEYS)
            commands.update(b.get("id") for b in blocks if b.get("type") == "tool_use" and b.get("name") == "Bash")
            continue
        for block in blocks:
            if block.get("type") == "tool_result" and block.get("is_error"):
                text = text_of(block.get("content"))
                denial = record.get("toolDenialKind")
                if "hook error:" in text[:300] or denial in ("permission-rule", "user-rejected"):
                    results[block.get("tool_use_id")] = ("refusal", 0)
                elif denial not in ("cancelled", "interrupted"):
                    code = EXIT.match(text)
                    results[block.get("tool_use_id")] = ("failure", int(code[1]) if code else 0)
    for call, (kind, code) in results.items():
        if kind == "refusal":
            row["refusals"] += 1
            continue
        row["failures"] += 1
        if call in commands and code:
            row["exit_1" if code == 1 else "exit_higher"] += 1
    row["commands"] = len(commands)
    row["tokens"] = sum(usage.values())
    row["repo"] = repo_name(folder)
    return seen


def codex_facts(path, row):
    meta = None
    for record in records(path):
        kind, payload = record.get("type"), record.get("payload")
        if not isinstance(payload, dict):
            continue
        row["day"] = row["day"] or str(record.get("timestamp") or "")[:10]
        item = payload.get("item")
        if kind == "session_meta":
            meta = meta or payload
        elif kind == "turn_context":
            row["model"] = payload.get("model") or row["model"]
        elif kind == "compacted":
            row["compactions"] += 1
        elif payload.get("type") == "token_count":
            total = ((payload.get("info") or {}).get("total_token_usage") or {}).get("total_tokens")
            row["tokens"] = total or row["tokens"]
        elif payload.get("type") in ("function_call_output", "custom_tool_call_output"):
            row["refusals"] += bool(CODEX_REFUSAL.match(text_of(payload.get("output"))))
        elif payload.get("type") == "item_completed" and isinstance(item, dict):
            code = item.get("exit_code")
            if item.get("type") == "CommandExecution":
                row["commands"] += 1
                if type(code) is int and code:
                    row["failures"] += 1
                    row["exit_1" if code == 1 else "exit_higher"] += 1
            elif item.get("status") == "failed":
                row["failures"] += 1
    if meta is None:
        return False
    url = (meta.get("git") or {}).get("repository_url")
    row["repo"] = re.split(r"[/:]", url.rstrip("/"))[-1].removesuffix(".git") if url else repo_name(meta.get("cwd"))
    return True


def open_table():
    folder = state_dir()
    folder.mkdir(parents=True, exist_ok=True)
    database = folder / "chat-facts.sqlite3"
    os.close(os.open(database, os.O_CREAT, 0o600))
    db = sqlite3.connect(database, timeout=10)
    numbers = ", ".join(f"{name} integer not null" for name in COLUMNS[5:] + SEEN)
    db.execute(f"create table if not exists facts(session_id text primary key, agent text, model text, "
               f"day text, repo text, {numbers})")
    return db


def sweep():
    folder = state_dir()
    folder.mkdir(parents=True, exist_ok=True)
    with open(folder / "chat-facts.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return  # Another sweep is running; a later one reads what it misses.
        os.utime(lock.fileno())  # The hook reads this time as the last start.
        db = open_table()
        seen = {row[0]: row[1:] for row in db.execute("select session_id, file_size, file_mtime_ns from facts")}
        insert = f"insert or replace into facts values ({', '.join('?' * len(COLUMNS + SEEN))})"
        for agent, session, path in chat_files():
            try:
                stat = path.stat()
                stamp = (stat.st_size, stat.st_mtime_ns)
                if seen.get(session) == stamp:
                    continue
                row = dict.fromkeys(COLUMNS, 0)
                row.update(session_id=session, agent=agent, model="", day="", repo="")
                read = claude_facts if agent == "claude" else codex_facts
                if not read(path, row):
                    continue
                with db:
                    db.execute(insert, [row[name] for name in COLUMNS] + list(stamp))
            except Exception as error:  # One odd file must not stop the rows of the others.
                print(f"chat-facts: skipped one {agent} file: {type(error).__name__}", file=sys.stderr)
        db.close()


def coverage(days=7):
    since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    viewer = sqlite3.connect(f"file:{Path.home() / '.agentsview/sessions.db'}?mode=ro", uri=True)
    recent = [row[0] for row in viewer.execute(
        "select id from sessions where agent in ('claude', 'codex') and started_at >= ?", (since,))]
    viewer.close()
    database = state_dir() / "chat-facts.sqlite3"
    table = open_table()
    size = " + ".join(f"length(cast({name} as blob))" for name in COLUMNS + SEEN)
    sizes = dict(table.execute(f"select session_id, {size} from facts"))
    table.close()
    found = [sizes[session] for session in recent if session in sizes]
    return {"days": days, "sessions": len(recent), "with_row": len(found),
            "share": round(100 * len(found) / len(recent), 1) if recent else None,
            "bytes_per_row": max(found, default=0), "rows": len(sizes),
            "file_bytes": database.stat().st_size}


if __name__ == "__main__":
    if sys.argv[1:] == ["sweep"]:
        sweep()
    elif sys.argv[1:] == ["coverage"]:
        print(json.dumps(coverage()))
    else:
        sys.exit("usage: chat-facts.py sweep | coverage")

#!/usr/bin/env python3
"""Install the agent message board, turn it on or off, and report on it.

Usage: trial.py on | off | report | usage   (docs: docs/agent-board.md)
`agentbrew sync` runs `on` or `off` from the `agentBoard` setting. `hook` is what
the SessionStart hook runs; it never fails the agent.
"""

from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import hashlib
import http.client
import json
import os
import re
import shlex
import shutil
import sqlite3
import statistics
import subprocess
import sys
import urllib.request
from contextlib import closing, contextmanager
from pathlib import Path

from board import (
    KEEP_DAYS,
    PIN_SHA256,
    PIN_URL,
    SEEDER,
    THREADS,
    WEB_PINS,
    WEB_URL,
    WRAPPER_MARK,
    BoardError,
    Reply,
    board_dir,
    brief,
    display_rows,
    has_secret,
    home,
    load_upstream,
    off_reason,
    pin_ok,
    purge,
    trial_dir,
    upstream_path,
)

HOOK_MARK = "agent-board/trial.py"
BASELINE_DAYS = 14
USAGE_DAYS = 14
CHARS_PER_TOKEN = 4
WEB_TIMEOUT_SECONDS = 10
USED_RE = re.compile(r"^\s*used:?\s*#(\d+)\b", re.IGNORECASE)

# The same query is in docs/agent-board.md; a test keeps the two equal.
READ_RATE_SQL = """with p as (
  select e.id, exists(
    select 1 from read_receipts r
    where r.entry_id = e.id and r.agent <> e.author
      and julianday(r.read_at) - julianday(e.created_at) < 1) as seen
  from entries e
  where e.kind in ('finding','warning','decision','question')
    and e.author <> 'human:trial'
    and julianday(:now) - julianday(e.created_at) >= 1
    and julianday(e.created_at) between julianday(:start) and julianday(:end))
select count(*), coalesce(sum(seen), 0) from p"""

def tool_path() -> Path:
    return home() / ".local" / "bin" / "agent-board"


def db_path() -> Path:
    return board_dir() / "board.db"


def now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def parse_time(value: str) -> dt.datetime:
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt.timezone.utc)


def load_state() -> dict:
    try:
        state = json.loads((trial_dir() / "state.json").read_text())
        if not isinstance(state, dict) or not isinstance(state.get("startedAt"), str):
            raise ValueError("missing trial start")  # noqa: TRY004 - load_state converts ValueError to BoardError.
        parse_time(state["startedAt"])
        if "stoppedAt" in state:
            if not isinstance(state["stoppedAt"], str):
                raise ValueError("invalid trial stop")
            parse_time(state["stoppedAt"])
        return state
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise BoardError(
            "Cannot read the board trial record. Restore it from backup before restarting the trial. "
            "If you have no backup, move state.json aside and sync to start a new trial."
        ) from exc


def write_atomic(path: Path, text: str, mode: int = 0o600) -> None:
    target = path.resolve() if path.is_symlink() else path
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        mode = target.stat().st_mode & 0o777
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.chmod(mode)
    tmp.replace(target)


def hook_files() -> dict[str, Path]:
    """The hook file of each agent that is set up on this machine."""
    files = {"claude": home() / ".claude" / "settings.json", "codex": home() / ".codex" / "hooks.json"}
    undetected = os.environ.get("AGENTBREW_BOARD_UNDETECTED", "").split(",")
    for name, agent in (("claude-code", "claude"), ("codex", "codex")):
        if name in undetected:
            del files[agent]
    return {agent: path for agent, path in files.items() if path.parent.is_dir()}


def read_json(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}")
    except ValueError as exc:
        raise BoardError(f"{path} is not valid JSON; fix it first. Nothing was changed there.") from exc
    if not isinstance(data, dict) or not isinstance(data.get("hooks", {}), dict):
        raise BoardError(f"{path} does not hold a hooks object. Nothing was changed there.")
    return data


def without_our_hooks(data: dict) -> dict:
    hooks = data.get("hooks", {})
    groups = []
    for group in hooks.get("SessionStart", []):
        kept = [h for h in group.get("hooks", []) if HOOK_MARK not in str(h.get("command", ""))]
        if len(kept) == len(group.get("hooks", [])):
            groups.append(group)
        elif kept:
            groups.append({**group, "hooks": kept})
    if groups:
        hooks["SessionStart"] = groups
    else:
        hooks.pop("SessionStart", None)
    return data


def hook_is_current(data: dict) -> bool:
    """True when one of our hooks is there and its interpreter and script still exist."""
    for group in data.get("hooks", {}).get("SessionStart", []):
        for hook in group.get("hooks", []):
            command = str(hook.get("command", ""))
            if HOOK_MARK in command:
                words = shlex.split(command)
                return len(words) > 1 and all(Path(word).exists() for word in words[:2])
    return False


def set_hook(agent: str, path: Path, enabled: bool) -> bool:
    """Add or remove our hook. True when the file changed."""
    if not enabled and (not path.exists() or HOOK_MARK not in path.read_text(errors="replace")):
        return False
    data = read_json(path)
    if enabled and hook_is_current(data):
        return False
    data = without_our_hooks(data)
    if enabled:
        command = shlex.join([sys.executable, str(trial_dir() / "trial.py"), "hook", "--agent", agent])
        group = {"hooks": [{"type": "command", "command": command, "timeout": 10}]}
        data.setdefault("hooks", {}).setdefault("SessionStart", []).append(group)
    write_atomic(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    return True


def fetch_tool(source: str) -> bytes:
    if source.startswith("https://"):
        with urllib.request.urlopen(source, timeout=60) as response:
            payload = response.read(2_000_000)
    else:
        payload = Path(source).read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    if digest != PIN_SHA256:
        raise BoardError(f"agent-board hash mismatch: got {digest}, pinned {PIN_SHA256}. Nothing was installed.")
    return payload


def install_web(source: str) -> None:
    """Put the pinned viewer files beside the tool. The board works without them."""
    remote = source.startswith("https://")
    target = trial_dir() / "web"
    local = "Viewer installation failed. Check local file permissions and free space"
    try:
        for name, pin in WEB_PINS.items():
            advice = local
            path = target / name
            if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == pin:
                continue
            if remote:
                advice = "Viewer download failed. Check connectivity"
                with urllib.request.urlopen(f"{WEB_URL}/{name}", timeout=WEB_TIMEOUT_SECONDS) as response:
                    payload = response.read(2_000_000)
            else:
                try:
                    payload = (Path(source).parent / "web" / name).read_bytes()
                except FileNotFoundError:
                    return  # Local tool copies can omit the viewer.
            if hashlib.sha256(payload).hexdigest() != pin:
                advice = "Viewer verification failed. Verify the viewer source"
                raise BoardError(f"{name} does not match its pinned hash")
            advice = local
            target.mkdir(mode=0o700, parents=True, exist_ok=True)
            replace_file(path, payload, 0o600)
    except (BoardError, OSError, http.client.HTTPException) as exc:
        print(
            f"Warning: Board installed. {advice} and rerun "
            f"agentbrew sync --only hooks (viewer files not installed: {exc}).",
            flush=True,
        )


def wrapper_is_ours() -> bool:
    path = tool_path()
    return path.is_file() and WRAPPER_MARK.encode() in path.read_bytes()


def replace_file(target: Path, data: bytes, mode: int) -> None:
    """Atomic: a running command sees the old file or the new one, never half."""
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    tmp.write_bytes(data)
    tmp.chmod(mode)
    tmp.replace(target)


def install(source: Path, target: Path, mode: int) -> None:
    if source.resolve() != target.resolve():
        replace_file(target, source.read_bytes(), mode)
    target.chmod(mode)


def seed_threads() -> None:
    ab = load_upstream()
    board = ab.Board(ab.DB_PATH)
    have = {thread["topic"] for thread in board.list_threads(archived=True)}
    for slug, title in THREADS.items():
        if slug not in have:
            thread_id, _ = board.create_thread(title, [slug], SEEDER, None)
            board.set_topic(str(thread_id), slug)


def sync_sandbox() -> None:
    """agentbrew sync owns the one sandbox folder setting; it reads state.json."""
    agentbrew = shutil.which("agentbrew")
    run = agentbrew and subprocess.run([agentbrew, "sync", "--only", "hooks"], capture_output=True, check=False)
    if not run or run.returncode != 0:
        print("Run `agentbrew sync --only hooks` to update the sandbox setting for ~/.agent-board.")


def install_command() -> None:
    """Put the wrapper on PATH as `agent-board`, so the plain tool is never that command."""
    path = tool_path()
    if path.exists() and not wrapper_is_ours():
        if hashlib.sha256(path.read_bytes()).hexdigest() != PIN_SHA256:
            raise BoardError(f"{path} exists and agentbrew did not write it. Move it away first.")
        path.unlink()
    scripts = Path(__file__).resolve().parent
    trial_dir().mkdir(mode=0o700, parents=True, exist_ok=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    install(scripts / "board.py", trial_dir() / "board.py", 0o600)
    install(scripts / "trial.py", trial_dir() / "trial.py", 0o600)
    install(scripts / "board.py", path, 0o755)


def turn_on(source: str, sync: bool) -> list[str]:
    """Install and turn on. Returns lines the user must see, only when something changed."""
    if sys.version_info < (3, 10):  # noqa: UP036 -- the guard an older Python must reach
        raise BoardError("agent-board needs Python 3.10 or newer.")
    files = hook_files()
    if not files:
        return []
    state = load_state()
    for path in files.values():
        read_json(path)
    install_command()
    if not pin_ok():
        payload = fetch_tool(source)
        upstream_path().parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Not executable: the plain tool must not be run by accident.
        replace_file(upstream_path(), payload, 0o600)
    board_dir().mkdir(mode=0o700, parents=True, exist_ok=True)
    seed_threads()
    purge()

    if not state or "stoppedAt" in state:
        current = now()
        start = current.replace(microsecond=0)  # Board posts have whole-second timestamps.
        stopped_at = state.pop("stoppedAt", None)
        if stopped_at and "startedAt" in state:
            stopped = parse_time(stopped_at)
            state["previousInterval"] = {"startedAt": state["startedAt"], "stoppedAt": stopped.isoformat()}
            if start <= stopped:
                start = current  # Do not include posts from a stop in the same second.
        state["startedAt"] = start.isoformat()
        state["baseline"] = session_median(start - dt.timedelta(days=BASELINE_DAYS), start)
        write_atomic(trial_dir() / "state.json", json.dumps(state) + "\n")
    changed = [agent for agent, path in files.items() if set_hook(agent, path, True)]
    if sync:
        sync_sandbox()
    # Last: a slow or silent network must not stop the hooks above.
    install_web(source)
    if not changed:
        return []
    lines = [
        f"The agent board is on for: {', '.join(changed)}. New sessions see it.",
        "Turn it off: agentbrew config set agentBoard off, then agentbrew sync.",
    ]
    if "codex" in changed:
        lines.append("Codex: open /hooks once and trust the new SessionStart hook.")
    return lines


def turn_off(sync: bool) -> list[str]:
    """Remove the hooks. The command stays, so `agent-board status` can say it is off."""
    files = hook_files()
    lines = []
    try:
        state = load_state()
    except BoardError as exc:
        state = {}
        lines.append(f"Warning: {exc}")
    if state and "stoppedAt" not in state:
        state["stoppedAt"] = now().isoformat()
        write_atomic(trial_dir() / "state.json", json.dumps(state) + "\n")
    # Never installed: `off` installs nothing.
    if not files or not (state or lines or wrapper_is_ours()):
        return lines
    changed = [agent for agent, path in files.items() if set_hook(agent, path, False)]
    if not tool_path().exists() or wrapper_is_ours():
        install_command()
    if sync:
        sync_sandbox()
    purge()  # posts still expire while the board is off
    if changed:
        lines.append(f"The agent board is off for: {', '.join(changed)}. Posts stay in {db_path()}.")
    return lines


def hook_context(agent: str, payload: dict) -> Reply:
    cwd = payload.get("cwd")
    if cwd and Path(cwd).is_dir():
        os.chdir(cwd)
    # The variables the tool uses to name an agent, so hook reads and later command reads match.
    for name in ("AGENT_BOARD_NAME", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"):
        os.environ.pop(name, None)
    os.environ["AGENT_BOARD_ENGINE"] = agent
    variable = "CLAUDE_CODE_SESSION_ID" if agent == "claude" else "CODEX_THREAD_ID"
    os.environ[variable] = str(payload.get("session_id") or os.getppid())
    purge()
    return brief(load_upstream())


def run_hook(agent: str) -> None:
    try:
        payload = json.loads(sys.stdin.read(1_000_000) or "{}")
        if off_reason():
            return
        reply = hook_context(agent, payload)
        context = reply.text()
        output = {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": context}}
        try:
            print(json.dumps(output, ensure_ascii=False), flush=True)
        except OSError:
            # Do not retry the failed flush at interpreter shutdown (exit 120).
            sys.stdout = None
            raise
        reply.record(context)
    except Exception as exc:  # noqa: BLE001 - a hook must never break the agent
        print(f"agent-board trial hook error: {type(exc).__name__}", file=sys.stderr)


def jsonl_records(root: Path, since: dt.datetime, needle: str):
    if not root.is_dir():
        return
    for path in root.rglob("*.jsonl"):
        try:
            if path.stat().st_mtime < since.timestamp():
                continue
            with path.open(errors="replace") as lines:
                for line in lines:
                    if needle not in line:
                        continue
                    try:
                        yield path, json.loads(line)
                    except ValueError:
                        continue
        except OSError:
            continue


def session_tokens(start: dt.datetime, end: dt.datetime) -> dict[str, int]:
    """Uncached input plus output tokens of each Claude Code and Codex session."""
    seen: dict[tuple, int] = {}
    projects = home() / ".claude" / "projects"
    for path, record in jsonl_records(projects, start, '"usage"'):
        message = record.get("message") or {}
        usage = message.get("usage")
        if not usage or not record.get("timestamp") or not start <= parse_time(record["timestamp"]) <= end:
            continue
        total = sum(usage.get(k) or 0 for k in ("input_tokens", "cache_creation_input_tokens", "output_tokens"))
        # A subagent log lives in <session>/subagents/, so its tokens count for that session.
        session = path.parent.parent.name if path.parent.name == "subagents" else path.stem
        key = (session, message.get("id") or record.get("uuid"))
        seen[key] = max(seen.get(key, 0), total)
    for path, record in jsonl_records(home() / ".codex" / "sessions", start, '"token_count"'):
        info = (record.get("payload") or {}).get("info") or {}
        usage = info.get("last_token_usage")
        if not usage or not record.get("timestamp") or not start <= parse_time(record["timestamp"]) <= end:
            continue
        key = (path.stem, (info.get("total_token_usage") or {}).get("total_tokens"))
        fresh = (usage.get("input_tokens") or 0) - (usage.get("cached_input_tokens") or 0)
        seen[key] = fresh + (usage.get("output_tokens") or 0)
    sessions: dict[str, int] = {}
    for (session, _), tokens in seen.items():
        sessions[session] = sessions.get(session, 0) + tokens
    return sessions


def session_median(start: dt.datetime, end: dt.datetime) -> dict:
    sessions = session_tokens(start, end)
    return {"sessions": len(sessions), "median": statistics.median(sessions.values()) if sessions else None}


def display_stats(start: dt.datetime, end: dt.datetime) -> tuple[int, str, list]:
    """Group shown text by UTC day. Damaged lines may have no usable date."""
    daily = {}
    starts = []
    damaged = total = 0
    for row in display_rows():
        if row is None:
            damaged += 1
            continue
        at = parse_time(row["at"])
        # A post near the cutoff still has a full day to appear in a start note.
        if at >= start and row.get("start"):
            starts.append((at, row))
        if not start <= at <= end:
            continue
        day = at.astimezone(dt.timezone.utc).date()
        stats = daily.setdefault(day, {"chats": set(), "looks": 0, "chars": 0})
        stats["chats"].add(row["agent"])
        stats["looks"] += 1
        stats["chars"] += row["chars"]
        total += row["chars"]
    days = [
        f"{day} {s['looks'] / len(s['chats']):.2f} looks/chat, {s['chars'] // CHARS_PER_TOKEN} tokens"
        for day, s in sorted(daily.items())
    ]
    summary = "; ".join(days) or "no looks"
    if damaged:
        summary += f" ({damaged} unreadable shown.jsonl row(s) in log)"
    return total, summary, starts


def shown_at_start(conn: sqlite3.Connection, start: dt.datetime, end: dt.datetime, starts: list) -> int:
    """Useful posts that another session's start note showed within a day."""
    rows = conn.execute("SELECT id, author, kind, created_at FROM entries WHERE author <> ?", (SEEDER,))
    useful = {
        row[0]: (row[1], parse_time(row[3]))
        for row in rows
        if row[2] != "answer" and start <= parse_time(row[3]) <= end and now() - parse_time(row[3]) >= dt.timedelta(1)
    }
    seen = set()
    for at, record in starts:
        for entry in record.get("start", []):
            if entry in useful and record["agent"] != useful[entry][0] and at - useful[entry][1] < dt.timedelta(1):
                seen.add(entry)
    return len(seen)


def measure(conn: sqlite3.Connection, start: dt.datetime, end: dt.datetime) -> dict:
    span = {"start": start.isoformat(), "end": end.isoformat(), "now": now().isoformat()}
    useful, read = conn.execute(READ_RATE_SQL, span).fetchone()
    posts = conn.execute(
        "SELECT author, body, kind FROM entries WHERE julianday(created_at) BETWEEN julianday(:start) AND julianday(:end)",
        span,
    ).fetchall()
    authors = dict(conn.execute("SELECT id, author FROM entries").fetchall())
    used = set()
    for author, body, kind in posts:
        if kind != "answer":
            continue
        match = USED_RE.match(body)
        if match and authors.get(int(match.group(1)), author) != author:
            used.add((author, int(match.group(1))))
    values = {"useful": useful, "read": read, "used": len(used)}
    try:
        chars, daily, starts = display_stats(start, end)
    except OSError:
        return {**values, "shown": None, "board_tokens": None, "daily": "not readable"}
    chars += sum(len(body) for _, body, _ in posts)
    shown = shown_at_start(conn, start, end, starts)
    return {**values, "shown": shown, "board_tokens": chars // CHARS_PER_TOKEN, "daily": daily}


def stored_secrets(conn: sqlite3.Connection) -> int:
    texts = conn.execute(
        "SELECT body FROM entries UNION ALL SELECT title FROM threads UNION ALL SELECT path FROM attachments "
        "UNION ALL SELECT note FROM acks"
    )
    return sum(1 for (text,) in texts if has_secret(text or ""))


def verdict(value: float | None, success: bool, pivot: bool, complete: bool = True) -> str:
    if value is None:
        return "no data"
    if pivot and complete:
        return "REMOVE"
    return "success" if success else "not yet"


def median_line(baseline: dict, sessions: dict[str, int], done: bool) -> str:
    before, during = baseline.get("median"), statistics.median(sessions.values()) if sessions else None
    line = f"  Median new tokens per session: {during} now, {before} in the {BASELINE_DAYS} days before"
    if not before or during is None:
        return line + "  [no data]"
    change = during / before - 1
    word = "success" if change <= 0 else "REMOVE unless the used replies explain it" if change > 0.05 and done else "not yet"
    return line + f" ({change:+.0%})  [{word}; remove over +5%]"


def day_14_path(start: dt.datetime) -> Path:
    stamp = start.astimezone(dt.timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    return trial_dir() / f"day-14.{stamp}.json"


def day_14_uses(start: dt.datetime, end: dt.datetime) -> int | None:
    if end - start < dt.timedelta(days=USAGE_DAYS):
        return None
    try:
        data = json.loads(day_14_path(start).read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("startedAt") != start.isoformat():
        return None
    days, used = data.get("days"), data.get("used")
    if type(days) is int and days == USAGE_DAYS and type(used) is int and used >= 0:
        return used
    return None


def save_day_14_uses(start: dt.datetime, end: dt.datetime, used: int, previous: dict | None = None) -> int:
    if end - start != dt.timedelta(days=USAGE_DAYS):
        raise BoardError("expected the complete day-14 board window")
    path = day_14_path(start)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # A full read can replace a count without a duration. The first verified
    # receipt wins even when the report and G24 publish at the same time.
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        saved = day_14_uses(start, end)
        if saved is not None:
            return saved
        receipt = {"startedAt": start.isoformat(), "days": (end - start).days, "used": used}
        if previous:
            receipt["previousInterval"] = {
                key: parse_time(previous[key]).isoformat() for key in ("startedAt", "stoppedAt")
            }
        replace_file(path, (json.dumps(receipt) + "\n").encode(), 0o600)
        return used


@contextmanager
def trial_snapshot():
    with closing(sqlite3.connect(db_path().resolve().as_uri() + "?mode=ro", uri=True, timeout=30)) as conn:
        conn.execute("begin")
        # Acquire the read snapshot before checking whether posts may have expired.
        conn.execute("select 1 from sqlite_schema limit 1").fetchone()
        yield conn, now()


def usage() -> None:
    """Print G24's real uses and elapsed days, using the saved day-14 total."""
    state = load_state()
    if not state:
        raise BoardError("no trial start date")
    start = parse_time(state["startedAt"])
    limit = start + dt.timedelta(days=USAGE_DAYS)
    stop = parse_time(state["stoppedAt"]) if "stoppedAt" in state else limit
    current = now()
    used = day_14_uses(start, min(stop, current))
    if used is not None:
        print(used, USAGE_DAYS)
        return
    max_age = dt.timedelta(days=KEEP_DAYS)
    if current - start > max_age:
        raise BoardError("the board posts expired before the day-14 use count was saved")
    with trial_snapshot() as (conn, current):
        if current - start > max_age:
            used = day_14_uses(start, min(stop, current))
            if used is None:
                raise BoardError("the board posts expired before the day-14 use count was saved")
            print(used, USAGE_DAYS)
            return
        end = min(limit, stop, current)
        used = measure(conn, start, end)["used"]
    if end >= limit:
        used = save_day_14_uses(start, end, used, state.get("previousInterval"))
    print(used, (end - start).days)


def receipt_report(saved: int | None, reason: str) -> None:
    for day in (7, USAGE_DAYS):
        print(f"\nDay {day}: no verdict. {reason}")
    if saved is not None:
        print(f"  Real uses: {saved}  [saved at day {USAGE_DAYS}]")


def report() -> None:
    state = load_state()
    if not state:
        raise BoardError("no data yet. Run `agentbrew sync` first.")
    start = parse_time(state["startedAt"])
    stop = parse_time(state["stoppedAt"]) if "stoppedAt" in state else None
    max_age = dt.timedelta(days=KEEP_DAYS)
    current = now()
    expired = current - start > max_age
    missing_db = not expired and not db_path().is_file()
    saved = day_14_uses(start, min(stop or current, current)) if expired or missing_db else None
    if missing_db and saved is None:
        raise BoardError("no data yet. Run `agentbrew sync` first.")
    print(f"Agent board, started {start:%Y-%m-%d}" + (f", stopped {stop:%Y-%m-%d}" if stop else ""))
    if expired:
        receipt_report(saved, f"Posts older than {KEEP_DAYS} days are deleted.")
        return
    if missing_db:
        receipt_report(saved, "The board database is missing.")
        return
    with trial_snapshot() as (conn, current):
        if current - start > max_age:
            saved = day_14_uses(start, min(stop or current, current))
            receipt_report(saved, f"Posts older than {KEEP_DAYS} days are deleted.")
            return
        secrets = stored_secrets(conn)
        for day in (7, USAGE_DAYS):
            limit = start + dt.timedelta(days=day)
            end = min(limit, stop or current, current)
            values = measure(conn, start, end)
            sessions = session_tokens(start, end)
            tokens = sum(sessions.values())
            rate = values["read"] / values["useful"] if values["useful"] else None
            board_tokens = values["board_tokens"]
            share = board_tokens / tokens if tokens and board_tokens is not None else None
            used = values["used"]
            done = end >= limit
            if day == USAGE_DAYS and done:
                used = save_day_14_uses(start, end, used, state.get("previousInterval"))
            print(f"\nDay {day}" + ("" if done else " (so far)"))
            shown = "not readable" if values["shown"] is None else f"{values['shown']}/{values['useful']}"
            print(f"  Useful posts shown at start within a day: {shown}")
            print(
                f"  Useful posts opened by an agent (read, search, inbox) within a day: {values['read']}/{values['useful']}"
                + (f" = {rate:.0%}" if rate is not None else "")
                + f"  [{verdict(rate, (rate or 0) >= 0.40, (rate or 0) < 0.15, done)}; success 40%, remove under 15%]"
            )
            print(f"  Real uses: {used}  [{verdict(used, used >= 10, used < 3, done)}; success 10, remove under 3]")
            if board_tokens is None:
                print("  Board text: not readable")
            else:
                print(
                    f"  Board text: {board_tokens} of {tokens} new tokens (estimate)"
                    + (f" = {share:.2%}" if share is not None else "")
                    + f"  [{verdict(share, (share or 0) <= 0.01, (share or 0) > 0.01, done)}; over 1% means remove]"
                )
            print(f"  Looks per chat and tokens per day (UTC): {values['daily']}")
            print(f"  Secrets stored: {secrets}  [{verdict(secrets, secrets == 0, secrets > 0)}; one means remove]")
            print(median_line(state.get("baseline") or {}, sessions, done))
        print("\nCheck by hand: five used replies are real, and no post was obeyed as an order.")
        print("A number between success and remove at day 14: run 7 more days once, then decide.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="trial.py", description="The agent message board.")
    sub = parser.add_subparsers(dest="command", required=True)
    on = sub.add_parser("on", help="Install the pinned agent-board and hook it into agent session start.")
    source = os.environ.get("AGENT_BOARD_PINNED_FILE") or PIN_URL
    on.add_argument("--source", default=source, help="Local copy of the pinned agent-board file (same hash).")
    off = sub.add_parser("off", help="Remove the hooks. The command and the posts stay.")
    for command in (on, off):
        command.add_argument("--no-sync", action="store_true", help="Set by `agentbrew sync` itself.")
    sub.add_parser("report", help="Print the numbers for day 7 and day 14.")
    sub.add_parser("usage", help="Print the real-use count and elapsed days for G24.")
    hook = sub.add_parser("hook", help="SessionStart hook (run by the agent).")
    hook.add_argument("--agent", choices=("claude", "codex"), default="claude")
    args = parser.parse_args(argv)
    os.umask(0o077)
    if args.command == "hook":
        run_hook(args.agent)
        return 0
    try:
        if args.command == "report":
            report()
        elif args.command == "usage":
            usage()
        else:
            sync = not args.no_sync
            for line in turn_on(args.source, sync) if args.command == "on" else turn_off(sync):
                print(line)
    except (BoardError, OSError, sqlite3.Error) as exc:
        print(f"agent-board trial: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

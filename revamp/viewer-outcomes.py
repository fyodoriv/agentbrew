"""Read G11 and G19 from AgentsView and Codex session files and print counts only."""

import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
from itertools import groupby
import json
from pathlib import Path
import sqlite3
import subprocess


def session_exits(path, since_ms=None):
    """Return ({call id: exit class}, unowned command count) for one Codex session file.

    A command belongs to a call only when its recorded id is that call's id. Order
    proves nothing: a background command can end after its own call returned. The
    class is None when an exit code is missing and no nonzero exit proves a failure.
    With since_ms, only commands with a recorded end time from then on count.
    """
    try:
        if path.exists():
            text = path.read_text(errors="replace")
        else:
            # Codex compresses older session files.
            text = subprocess.run(["zstd", "-dcq", f"{path}.zst"], capture_output=True, check=True,
                                  timeout=20).stdout.decode(errors="replace")
    except (OSError, subprocess.SubprocessError):
        return {}, 0
    calls, commands = set(), []
    for line in text.split("\n"):
        if '"call_id"' not in line and '"CommandExecution"' not in line:
            continue
        try:
            payload = json.loads(line)["payload"]
            if payload["type"] in ("function_call", "custom_tool_call"):
                calls.add(payload["call_id"])
            elif payload["type"] == "item_completed" and payload["item"]["type"] == "CommandExecution":
                if since_ms is not None and not payload.get("completed_at_ms", 0) >= since_ms:
                    continue
                commands.append((payload["item"].get("id"), payload["item"].get("exit_code")))
        except (ValueError, KeyError, TypeError, AttributeError):
            continue
    codes = {}
    for owner, code in commands:
        if owner in calls:
            codes.setdefault(owner, []).append(code if type(code) is int else None)
    exits = {}
    for owner, found in codes.items():
        classes = [code if code in (0, 1) else 2 for code in found if code is not None]
        exits[owner] = max(classes, default=None)
        if exits[owner] == 0 and None in found:
            exits[owner] = None
    return exits, sum(owner not in calls for owner, _ in commands)


def read_session_files(db, since, events):
    """Load exit classes from Codex's session files; return the unowned command count."""
    db.execute("create temp table session_files(session_id primary key)")
    db.execute("create temp table removed_folders(session_id primary key)")
    db.execute("create temp table file_exits(session_id, tool_use_id, kind, primary key (session_id, tool_use_id))")
    oldest = datetime.fromisoformat(since + "+00:00").timestamp()
    unowned = 0
    for session, name, folder, recent in db.execute(
            "select id, file_path, cwd, started_at >= ? from sessions where agent = 'codex'", (since,)).fetchall():
        if not name:
            continue
        path = Path(name)
        found = next((p for p in (path, Path(f"{name}.zst")) if p.is_file()), None)
        if found is None:
            # Orca can delete a session's file when it removes the session's workspace.
            if folder and not Path(folder).is_dir():
                db.execute("insert into removed_folders values (?)", (session,))
            continue
        db.execute("insert into session_files values (?)", (session,))
        if (events or recent) and found.stat().st_mtime >= oldest:
            exits, count = session_exits(path, oldest * 1000 if events else None)
            unowned += count
            db.executemany("insert or ignore into file_exits values (?, ?, ?)",
                           ((session, call, code) for call, code in exits.items()))
    return unowned


def g11(db, since, events):
    clock = "s.ended_at" if events else "s.started_at"
    volume, abandoned, classified = db.execute(f"""
        select count(*), coalesce(sum(outcome = 'abandoned'), 0),
               coalesce(sum(outcome in ('completed', 'errored')), 0)
        from sessions s
        where agent = 'claude' and {clock} >= ?
    """, (since,)).fetchone()
    # Do not infer a local command from an untyped user row after a compaction.
    rows = db.execute(f"""
        select s.id, case
          when m.is_compact_boundary = 1 or m.source_subtype = 'compact_boundary' then 'compact'
          when m.source_subtype = 'local_command' then 'local'
          when m.is_system = 1 or m.role in ('system', 'tool')
            or m.source_subtype = 'tool_result' then 'skip'
          when m.role = 'user' and (m.prompt_source = 'sdk'
            or m.source_subtype = 'accepted_plan') then 'prompt'
          -- Claude Code runs /compact itself: it never waits for a reply.
          when m.role = 'user' and (trim(m.content) = '/compact'
            or m.content like '/compact %') then 'compact'
          when m.role = 'assistant' and (m.source_subtype = 'api_error'
            or s.final_failure_streak > 0) then 'error'
          when m.role = 'assistant' and coalesce(m.has_tool_use, 0) = 0 then 'reply'
          else 'unknown' end
        from sessions s join messages m on m.session_id = s.id
        where s.agent = 'claude' and s.outcome = 'abandoned' and {clock} >= ?
        order by s.id, m.ordinal desc
    """, (since,))
    compact = local = known_abandoned = 0
    for _, tail in groupby(rows, key=lambda row: row[0]):
        has_compact = has_local = False
        for _, kind in tail:
            if kind == "skip":
                continue
            elif kind == "compact":
                has_compact = True
            elif kind == "local":
                has_local = True
            else:
                if kind in ("prompt", "error"):
                    known_abandoned += 1
                elif kind == "reply" and (has_compact or has_local):
                    known_abandoned += 1
                    compact += has_compact
                    local += has_local and not has_compact
                break
    known = classified + known_abandoned
    return {"volume": volume, "known": known, "not_known": volume - known,
            "viewer_abandoned": abandoned, "abandoned_not_known": abandoned - known_abandoned,
            "terminal_compact": compact, "terminal_local_command": local, "viewer_misses": compact + local}


def g19(db, since, events):
    result_window = "and e.timestamp >= :since" if events else ""
    cohort = "and (m.timestamp >= :since or e.timestamp >= :since)" if events else "and s.started_at >= :since"
    # Extract only recorded exit fields from result envelopes in SQLite.
    # A completed command result with no exit field remains unknown.
    unowned = read_session_files(db, since, events)
    volume, known, one, other, no_file, removed = db.execute(f"""
        with evidence as (
          select t.rowid as call_id, t.tool_name,
            lower(coalesce(t.observed_outcome, '')) in ('errored','error','failed','cancelled')
              or lower(coalesce(e.status, '')) in ('errored','error','failed','cancelled') as seen,
            lower(coalesce(e.status, '')) in ('completed','success','ok') as completed,
            case when length(e.content) <= 1048576 and json_valid(e.content) then e.content else 'null' end as envelope,
            f.kind as file_kind, f.tool_use_id is not null as file_row,
            -- 0 has a session file, 1 has none, 2 has none and its folder is removed.
            case when s.id in (select session_id from session_files) then 0
              when s.id in (select session_id from removed_folders) then 2 else 1 end as no_file
          from sessions s join tool_calls t on t.session_id = s.id
          left join messages m on m.id = t.message_id and m.session_id = s.id
          left join tool_result_events e on e.session_id = s.id and e.tool_call_message_ordinal = m.ordinal
            and e.call_index = coalesce(t.call_index, 0)
            and (nullif(e.tool_use_id, '') is null or nullif(t.tool_use_id, '') is null or e.tool_use_id = t.tool_use_id)
            {result_window}
          left join file_exits f on f.session_id = s.id and f.tool_use_id = t.tool_use_id
          where s.agent = 'codex' {cohort}
        ), payloads as (
          select call_id, tool_name, seen, completed, no_file, envelope as payload from evidence
          union all
          select call_id, tool_name, seen, completed, no_file,
            json_object('chunk_id', 'session file', 'exit_code', file_kind)
          from evidence where file_row
          union all
          select call_id, tool_name, seen, completed, no_file,
            case when block.type = 'object' and json_valid(block.value ->> '$.text')
              then block.value ->> '$.text' else 'null' end
          from evidence, json_each(case when json_type(envelope) = 'array' then envelope else '[]' end) block
          where case when block.type = 'object' then block.value ->> '$.type' end in ('text','input_text')
        ), exits as (
          select call_id, tool_name, max(seen) as seen, max(completed) as completed, max(no_file) as no_file,
            max(case when json_type(payload, '$.exit_code') = 'integer'
                       and json_type(payload, '$.chunk_id') = 'text'
              then case payload ->> '$.exit_code' when 0 then 0 when 1 then 1 else 2 end end) as kind,
            max(json_type(payload, '$.chunk_id') = 'text'
              and coalesce(json_type(payload, '$.exit_code'), '') != 'integer') as missing
          from payloads group by call_id, tool_name
        )
        select count(*),
          -- A missing exit code leaves a call unknown unless a nonzero exit or a status proves failure.
          coalesce(sum(seen or coalesce(kind > 0, 0) or (coalesce(missing, 0) = 0 and (kind is not null
            or (completed and lower(tool_name) not in
              ('exec','exec_command','shell_command','write_stdin','shell','local_shell','bash',''))))), 0),
          coalesce(sum(kind = 1 and seen = 0), 0), coalesce(sum(kind = 2 and seen = 0), 0),
          coalesce(sum(no_file > 0), 0), coalesce(sum(no_file = 2), 0)
        from exits
    """, {"since": since}).fetchone()
    return {"volume": volume, "known": known, "not_known": volume - known,
            "exit_one": one, "other_nonzero_exit": other, "viewer_misses": one + other,
            "calls_without_session_file": no_file, "calls_without_file_in_removed_folder": removed,
            "commands_without_owner": unowned}


def enough_evidence(counts):
    return (
        counts["known"] * 10 >= counts["volume"] * 9
        and counts.get("abandoned_not_known", 0) * 10 <= counts.get("viewer_abandoned", 0)
    )


def cutoff(value):
    try:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if instant.tzinfo is not None:
            return instant.astimezone(timezone.utc)
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Use an ISO timestamp with a time zone.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gap", choices=("G11", "G19"))
    parser.add_argument("--since", type=cutoff, default=datetime.now(timezone.utc) - timedelta(days=14))
    parser.add_argument("--events", action="store_true", help="Use Claude end times and Codex result times.")
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--details", action="store_true", help="Print separate evidence counts (the default).")
    output.add_argument("--for-gap", action="store_true", help="Print the worst-case count and known volume.")
    args = parser.parse_args()
    # Archive timestamps use UTC with variable fractional precision.
    since = args.since.strftime("%Y-%m-%dT%H:%M:%S")
    archive = Path.home() / ".agentsview/sessions.db"
    try:
        with closing(sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True, timeout=20)) as db:
            db.execute("begin")
            fresh, = db.execute("select julianday('now') - julianday(max(started_at)) between 0 and 1 from sessions").fetchone()
            if not fresh:
                return 1
            counts = (g11 if args.gap == "G11" else g19)(db, since, args.events)
    except (OSError, sqlite3.Error):
        parser.exit(1, "viewer-outcomes: cannot read the local AgentsView archive.\n")
    upper_bound = counts["viewer_misses"] + counts["not_known"]
    if not args.for_gap:
        counts["upper_bound"] = upper_bound
        print(json.dumps(counts))
    elif not enough_evidence(counts):
        return 1
    else:
        print(upper_bound, counts["known"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Read G11 and G19 from AgentsView and print counts only."""

import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
from itertools import groupby
import json
from pathlib import Path
import re
import sqlite3


# Recognize a tool status at the start of a retained result block. Do not
# search command output for a sentence about an exit code.
EXIT_HEADER = re.compile(r"^(?:Exit code:? |Process exited with code )(-?[0-9]{1,9})(?:\r?\n|$)")
MAX_RESULT = 1024 * 1024


def decode(text):
    try:
        return json.loads(text)
    except (ValueError, RecursionError):
        return None


def command_exit(text, value):
    if (isinstance(value, dict) and isinstance(value.get("chunk_id"), str)
            and isinstance(value.get("output"), str) and type(value.get("exit_code")) is int):
        return value["exit_code"]
    match = EXIT_HEADER.match(text)
    return int(match[1]) if match else 0


def exit_class(content):
    if not isinstance(content, str) or len(content) > MAX_RESULT:
        return 0
    value = decode(content)
    codes = [command_exit(content, value)]
    if isinstance(value, list):
        for block in value:
            if isinstance(block, dict) and block.get("type") in ("text", "input_text"):
                raw = block.get("text")
                if isinstance(raw, str):
                    codes.append(command_exit(raw, decode(raw)))
    return max((0 if code == 0 else 1 if code == 1 else 2 for code in codes), default=0)


def g11(db, since, events):
    clock = "s.ended_at" if events else "s.started_at"
    volume, abandoned = db.execute(f"""
        select count(*), coalesce(sum(outcome = 'abandoned'), 0) from sessions s
        where agent = 'claude' and {clock} >= ?
    """, (since,)).fetchone()
    # Some archives store startup hook records as user messages. Only
    # classify a terminal tail if removing it exposes an actual reply.
    rows = db.execute(f"""
        select s.id, case
          when m.role = 'user' and (trim(m.content) = '/compact'
            or ltrim(m.content) like '<command-name>/compact</command-name>%') then 'compact'
          when m.role = 'user' and m.content like 'Hook name: SessionStart%' then 'hook'
          when m.role = 'assistant' and trim(m.content) <> ''
            and lower(ltrim(m.content)) not like 'api error:%' then 'reply'
          else 'other' end as class
        from sessions s join messages m on m.session_id = s.id
        where s.agent = 'claude' and s.outcome = 'abandoned' and {clock} >= ?
          and m.role in ('user', 'assistant')
        order by s.id, m.ordinal desc
    """, (since,))
    compact = hooks = 0
    for _, tail in groupby(rows, key=lambda row: row[0]):
        has_compact = has_hook = False
        for _, kind in tail:
            if kind == "compact":
                has_compact = True
            elif kind == "hook":
                has_hook = True
            else:
                if kind == "reply":
                    compact += has_compact
                    hooks += has_hook and not has_compact
                break
    return {"volume": volume, "viewer_abandoned": abandoned, "terminal_compact": compact,
            "terminal_start_hook": hooks, "viewer_misses": compact + hooks}


def g19(db, since, events):
    clock = "e.timestamp" if events else "s.started_at"
    db.create_function("exit_class", 1, exit_class, deterministic=True)
    volume, one, other = db.execute(f"""
        with calls as (
          select max(exit_class(e.content)) as kind,
                 max(lower(coalesce(e.status, '')) in ('errored', 'error', 'failed', 'cancelled')) as seen
          from sessions s join tool_result_events e on e.session_id = s.id
          where s.agent = 'codex' and {clock} >= ?
          group by e.session_id, case
            when e.tool_use_id <> '' then 'id:' || e.tool_use_id
            when e.tool_call_message_ordinal is not null
              then printf('slot:%d:%d', e.tool_call_message_ordinal, coalesce(e.call_index, 0))
            else 'row:' || e.rowid end
        )
        select count(*), coalesce(sum(kind = 1 and seen = 0), 0),
                         coalesce(sum(kind = 2 and seen = 0), 0) from calls
    """, (since,)).fetchone()
    if not events:
        volume, = db.execute("""
            select count(*) from tool_calls
            where session_id in (select id from sessions where agent = 'codex' and started_at >= ?)
        """, (since,)).fetchone()
    return {"volume": volume, "exit_one": one, "other_nonzero_exit": other, "viewer_misses": one + other}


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
    parser.add_argument("--details", action="store_true")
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
    if args.details:
        print(json.dumps(counts))
    else:
        print(counts["viewer_misses"], counts["volume"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Print G16 coverage and sample size from the local viewer and startup receipts."""

import re
import sqlite3
from pathlib import Path


CHAT_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE)
PROFILE_HEADER = re.compile(r"^\s*(?:=== BEHAVIORAL PROFILE\b|# Bootstrap Profile\b)")
PROFILE_FAILURE = re.compile(r"bootstrap disabled|^\s*No data available yet\.\s*$", re.IGNORECASE | re.MULTILINE)


def returned_profile(text):
    return bool(text and PROFILE_HEADER.match(text) and not PROFILE_FAILURE.search(text))


def main():
    home = Path.home()
    database = home / ".agentsview/sessions.db"
    receipts = home / ".local/state/agentbrew/memory-profile-receipts"
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=20) as db:
        db.create_function("returned_profile", 1, returned_profile, deterministic=True)
        db.execute("begin")
        fresh, = db.execute(
            "select julianday('now') - julianday(max(started_at)) <= 1 from sessions"
        ).fetchone()
        if not fresh:
            return 1
        # AgentsView stores Claude tool outputs separately from message text.
        # A row carrying only a tool result has no prompt text.
        chats = db.execute("""
            select s.id, exists (
                select 1 from tool_calls t
                join tool_result_events e on e.session_id = t.session_id and e.tool_use_id = t.tool_use_id
                where t.session_id = s.id
                and (t.tool_name glob 'mcp__memory__get_bootstrap*'
                     or t.tool_name = 'mcp__memory__memory_bootstrap_profile')
                and e.status in ('', 'completed') and returned_profile(e.content)
                and not exists (
                    select 1 from messages m
                    where m.session_id = s.id and m.role = 'user' and m.source_type = 'user'
                    and length(trim(m.content, ' ' || char(9, 10, 13))) > 0
                    and m.ordinal < e.tool_call_message_ordinal
                    limit 1 offset 1
                )
            )
            from sessions s
            where s.agent = 'claude' and coalesce(s.parent_session_id, '') = ''
            and s.message_count >= 30
            and s.started_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-14 days')
        """).fetchall()
    if not chats:
        return 1
    covered = sum(
        bool(called or (CHAT_ID.fullmatch(chat_id) and (receipts / chat_id).is_file()))
        for chat_id, called in chats
    )
    print(f"{100 * covered / len(chats):.1f} {len(chats)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Mean recorded input per assistant turn. Print only public buckets and numbers."""
import json
from pathlib import Path
import sqlite3
import sys


def readings(db, start, split, end, agents):
    # Claude can split one response across several message rows. Codex uses
    # separate message IDs. Never select prompt or tool content.
    rows = db.execute("""
        with turns as (
          select m.timestamp >= ? as recent, s.agent, max(m.context_tokens) as tokens
          from messages m join sessions s on s.id = m.session_id
          where m.timestamp >= ? and m.timestamp < ? and s.deleted_at is null
            and m.role = 'assistant' and m.context_tokens > 0
          group by recent, s.id, coalesce(nullif(m.claude_message_id, ''), m.id)
        )
        select recent, agent, sum(tokens), count(*) from turns group by recent, agent
    """, (split, start, end))
    totals = [{}, {}]
    for recent, agent, tokens, count in rows:
        bucket = agent if agent in agents else "other"
        week = totals[0 if recent else 1]
        n, turns = week.get(bucket, (0, 0))
        week[bucket] = n + tokens, turns + count
    return [{a: n / turns for a, (n, turns) in week.items()} or None for week in totals]


if __name__ == "__main__":
    archive = Path.home() / ".agentsview/sessions.db"
    with sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True) as db:
        print(json.dumps(readings(db, *sys.argv[1:4], sys.argv[4:])))

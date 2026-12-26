"""Aggregate recorded assistant input without selecting prompts or tool output."""
from datetime import date, timedelta
import json
from pathlib import Path
import sqlite3
import sys


def readings(db, period, folders, agents):
    end = date.fromisoformat(period["through"]) + timedelta(days=1)
    where = ""
    if folders:
        # Prefer the launch directory. A later cd must not move a session
        # between cohorts. Include subfolders but not similarly named siblings.
        where = """
          and exists (
            select 1 from json_each(:folders) f
            where instr(coalesce(nullif(s.start_cwd,''),s.cwd) || '/', f.value || '/') = 1
          )
        """
    # Claude can split one response across several rows. Codex uses separate IDs.
    rows = db.execute(f"""
        with turns as (
          select s.agent, max(m.context_tokens) as tokens
          from messages m join sessions s on s.id = m.session_id
          where m.timestamp >= :start and m.timestamp < :end and s.deleted_at is null
            and m.role = 'assistant' and m.context_tokens > 0 {where}
          group by s.id, coalesce(nullif(m.claude_message_id, ''), m.id)
        )
        select agent, sum(tokens), count(*) from turns group by agent
    """, {"start": period["from"], "end": end.isoformat(), "folders": json.dumps(folders)})
    inputs, turns = {}, {}
    for agent, tokens, count in rows:
        bucket = agent if agent in agents else "other"
        inputs[bucket] = inputs.get(bucket, 0) + tokens
        turns[bucket] = turns.get(bucket, 0) + count
    if not turns:
        return None
    total = sum(turns.values())
    return {
        "turns": total,
        "turnsByAgent": turns,
        "meanInputPerTurn": {a: inputs[a] / n for a, n in turns.items()},
        "tokensPerTurn": sum(inputs.values()) / total,
    }


if __name__ == "__main__":
    archive = Path.home() / ".agentsview/sessions.db"
    request = json.loads(sys.argv[1])
    with sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True) as db:
        db.execute("begin")
        print(json.dumps([readings(db, r, request.get("folders"), sys.argv[2:]) for r in request["ranges"]]))

"""Aggregate recorded assistant input without selecting prompts or tool output."""
from datetime import date, timedelta
import json
from pathlib import Path
import re
import sqlite3
import sys


COORDINATORS = {str(Path.home() / "apps"), str(Path.home() / "apps/tooling")}
ALIASES = {"ab": "agentbrew", "df": "dotfiles", "cb": "careerbrew"}


def project(folder, repos):
    # Classify recorded launch paths even after worktree removal.
    if not folder or not folder.startswith("/") or ".." in folder.split("/"):
        return "unknown"
    if folder.rstrip("/") in COORDINATORS:
        return "plan"
    worker = re.search(r"/orca/workspaces/([^/]+)/[^/]+", folder)
    checkout = re.search(r"/apps/(?:tooling/)?([^/]+)", folder)
    if worker:
        name = worker[1]
    elif checkout and checkout[1] in ("wt", "wt.noindex"):
        leaf = folder[checkout.end() + 1:].split("/")[0]
        prefix, dash, suffix = leaf.partition("-")
        name = ALIASES.get(prefix, prefix) if dash and suffix else leaf
        if name not in repos and name not in ALIASES.values() and name != "tasks.md":
            return "unknown"
    elif checkout and checkout[1] != "tooling":
        name = checkout[1]
    else:
        return "unknown"
    return "plan" if name in repos else "other"


def attribution(db, period, repos):
    bounds = (period["from"], (date.fromisoformat(period["through"]) + timedelta(days=1)).isoformat())
    totals = dict(plan=0, other=0, unknown=0)
    # Match session-cost.py's message identity and the daily report's token kinds.
    seen = set()
    fields = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
    messages = any(row[1] == "token_usage" for row in db.execute("pragma table_info(messages)"))
    events = db.execute("select 1 from sqlite_master where name='usage_events'").fetchone()
    if not messages and not events:
        return None
    if messages:
        for folder, message, request, raw in db.execute("""
            select coalesce(nullif(s.start_cwd,''),s.cwd), m.claude_message_id,
                   m.claude_request_id, m.token_usage
            from messages m join sessions s on s.id=m.session_id
            where m.timestamp >= ? and m.timestamp < ? and s.deleted_at is null
              and m.token_usage != '' and m.model != '' and m.model != '<synthetic>'
        """, bounds):
            usage = json.loads(raw)
            if not usage or (message and (message, request) in seen):
                continue
            if message:
                seen.add((message, request))
            totals[project(folder, repos)] += sum(usage.get(k, 0) for k in fields)
    if events:
        for folder, tokens in db.execute("""
            select coalesce(nullif(s.start_cwd,''),s.cwd),
                   sum(e.input_tokens + e.cache_creation_input_tokens + e.cache_read_input_tokens + e.output_tokens)
            from usage_events e join sessions s on s.id=e.session_id
            where e.occurred_at >= ? and e.occurred_at < ? and s.deleted_at is null
            group by s.id
        """, bounds):
            totals[project(folder, repos)] += tokens
    return totals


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
        if "repos" in request:
            results = [attribution(db, period, request["repos"]) for period in request["ranges"]]
        else:
            results = [readings(db, period, request.get("folders"), sys.argv[2:]) for period in request["ranges"]]
        print(json.dumps(results))

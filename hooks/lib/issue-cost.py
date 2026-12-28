"""Report Claude and Codex costs by repository and UTC day. See docs/observability.md."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3


def readonly(path):
    return closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1))


def costs(db, facts):
    # One snapshot keeps session and token windows aligned during a viewer import.
    db.execute("begin")
    now, = db.execute("select julianday('now')").fetchone()
    recent = """agent in ('claude','codex')
                and julianday(started_at) between :now - 14 and :now"""
    sessions = {}
    for key, project, day, hours, parent in db.execute(f"""
            select id, project, date(started_at),
                   max(0, (julianday(ended_at) - julianday(started_at)) * 24),
                   case when relationship_type = 'subagent' then parent_session_id end
            from sessions where {recent}""", {"now": now}):
        sessions[key] = (project, day, hours or 0, parent)

    groups = defaultdict(Counter)
    by_session = {}
    for key, (_, _, hours, parent) in sessions.items():
        root = key
        seen = {key}
        while parent in sessions and parent not in seen:
            seen.add(parent)
            root = parent
            parent = sessions[root][3]
        project, day = sessions[root][:2]
        repo = Path(project or "").name or "unknown"
        row = groups[("".join(c if c.isprintable() else "?" for c in repo), day)]
        by_session[key] = row
        row.update(sessions=1, hours=hours)
        if key in facts:
            failed, refused = facts[key]
            row.update(failed=failed, refused=refused, facts=1)

    # Match the viewer's partial covering index. Avoid loading message bodies.
    seen_messages = set()
    measured = set()
    for key, message, request, raw in db.execute(f"""
            select session_id, claude_message_id, claude_request_id, token_usage
            from sessions s cross join messages m on m.session_id = s.id
            where {recent} and token_usage != '' and model != '' and model != '<synthetic>'""", {"now": now}):
        if key not in by_session:
            continue
        usage = json.loads(raw)
        if not usage:
            continue
        measured.add(key)
        if message:
            identity = (message, request)
            if identity in seen_messages:
                continue
            seen_messages.add(identity)
        row = by_session[key]
        row["fresh"] += usage.get("input_tokens", 0) + usage.get("cache_creation_input_tokens", 0)
        row["cached"] += usage.get("cache_read_input_tokens", 0)
        row["output"] += usage.get("output_tokens", 0)
    for key in measured:
        by_session[key]["usage"] += 1
    return groups


def display(repo, day, row):
    print(repo, day, row["sessions"], f'{row["hours"]:.2f}', row["fresh"], row["cached"],
          row["output"], row["failed"] if row["facts"] else "NA",
          row["refused"] if row["facts"] else "NA", row["facts"], row["usage"], sep="\t")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--merged-prs", type=int, required=True,
                        help="PRs merged across these repositories in the last 14 days")
    count = parser.parse_args().merged_prs
    if count < 0:
        parser.error("expected a nonnegative PR count")
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    path = state / "agentbrew/chat-facts.sqlite3"
    facts = {}
    try:
        if path.is_file():
            with readonly(path) as db:
                facts = {key: (failed, refused) for key, failed, refused in db.execute(
                    "select session_id, failures, refusals from facts")}
        with readonly(Path.home() / ".agentsview/sessions.db") as db:
            groups = costs(db, facts)
    except (sqlite3.Error, OSError, ValueError, TypeError):
        parser.exit(1, "Cannot read the local viewer or chat facts. Check the archive format.\n")

    print("repo\tday\tsessions\thours\tfresh\tcached\toutput\tfailed\trefusals\tfacts\tusage")
    total = Counter()
    for (repo, day), row in sorted(groups.items()):
        display(repo, day, row)
        total.update(row)
    display("TOTAL", "-", total)
    tokens = total["fresh"] + total["cached"] + total["output"]
    ratio = f"{tokens / count:.2f}" if count else "NA"
    print(f"merged_prs={count} tokens_per_merged_pr={ratio}")


if __name__ == "__main__":
    main()

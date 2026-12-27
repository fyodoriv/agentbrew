"""Read AgentsView skill activity and prepare a local skillsOff plan."""

import argparse
from collections import Counter
from contextlib import closing
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_UP
import json
import os
from pathlib import Path
import re
import sqlite3


DAY = timedelta(days=1)
SKILL_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*")


def timestamp(value):
    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("Use a timestamp with a time zone.")
    return instant.astimezone(timezone.utc)


def inventory(home):
    skills = home / ".claude/skills"
    return {
        path.name: path for path in skills.iterdir()
        if not path.name.startswith(".") and (path / "SKILL.md").is_file()
    }


def unused_skills(db, skills, now):
    window = ((now - 28 * DAY).isoformat(), now.isoformat())
    where = "julianday(started_at) between julianday(?) and julianday(?)"
    (volume,) = db.execute(f"select count(*) from sessions where {where}", window).fetchone()
    rows = db.execute(f"""
        select distinct skill_name from tool_calls
        where skill_name is not null and session_id in (select id from sessions where {where})
    """, window)
    used = {skill.lower().rsplit(":", 1)[-1] for (skill,) in rows}
    return {name for name in skills if name.lower() not in used}, volume


def measure(installed, unused):
    if not installed:
        raise ValueError("No active skills to measure.")
    percent = (Decimal(100) * unused / installed).quantize(Decimal("0.01"), rounding=ROUND_UP)
    return {"installed": installed, "unused": unused, "percent": float(percent)}


def link_target(path):
    return Path(os.path.abspath(path.parent / path.readlink()))


def propose(home, skills, unused, keep_file):
    keep = {
        name.strip().lower() for name in keep_file.read_text().splitlines()
        if name.strip() and not name.lstrip().startswith("#")
    }
    if not keep:
        raise ValueError("List the protected skills in the keep file before making a plan.")
    config = home / ".config/agentbrew"
    manifest = json.loads((config / "manifest.json").read_text())
    receipts = manifest.get("localSkillLinks", {})
    selected = {}
    for name in sorted(unused):
        path = skills[name]
        if name.lower() in keep or not SKILL_NAME.fullmatch(name) or not path.is_symlink():
            continue
        target = receipts.get(str(path))
        staged = config / "installed-skills" / name
        if target:
            owned = path.resolve() == Path(target).resolve()
        else:
            link = link_target(path)
            shared = home / ".agents/skills" / name
            if link == shared and shared.is_symlink():
                link = link_target(shared)
            owned = not staged.is_symlink() and link == staged
        if owned:
            selected[name] = "no use in 28 days"
    return selected


def audit(db, selected, start, now, newest):
    # Select names and times only. One slash command and its subsequent tool
    # call in the same session count as one request.
    end = start + 14 * DAY
    rows = db.execute("""
        with chosen as (select value as skill from json_each(:names)),
        hits as (
          select skill, s.id as session_id, julianday(coalesce(m.timestamp, s.started_at)) as at
          from tool_calls c join sessions s on s.id = c.session_id
          left join messages m on m.id = c.message_id
          join chosen on lower(c.skill_name) = skill
                      or substr(lower(c.skill_name), -length(skill)-1) = ':' || skill
          where c.skill_name is not null
          union all
          select skill, m.session_id, julianday(m.timestamp) as at
          from messages m join chosen
            on substr(lower(ltrim(m.content)), 1, length(skill)+1) = '/' || skill
           and substr(ltrim(m.content), length(skill)+2, 1) in ('', ' ', char(9), char(10), char(13))
          where m.role = 'user'
        )
        select skill, min(at) from hits where at >= julianday(:start) and at < julianday(:end)
        group by skill, session_id order by min(at)
    """, {
        "names": json.dumps(sorted(name.lower() for name in selected)),
        "start": start.isoformat(),
        "end": min(end, now).isoformat(),
    })
    times = []
    counts = Counter()
    for name, at in rows:
        counts[name] += 1
        times.append(at)
    if any(later - earlier < 7 for earlier, later in zip(times, times[1:])):
        status = "pivot"
    elif counts:
        status = "requested"
    else:
        status = "passed" if newest >= end else "monitoring"
    return {"status": status, "requests": dict(counts)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--as-of", type=timestamp, default=datetime.now(timezone.utc))
    modes = parser.add_subparsers(dest="mode", required=True)
    modes.add_parser("baseline")
    plan = modes.add_parser("plan")
    plan.add_argument("--keep-file", type=Path, required=True)
    check = modes.add_parser("audit")
    check.add_argument("--plan", type=Path, required=True)
    check.add_argument("--since", type=timestamp, required=True)
    args = parser.parse_args()
    now = args.as_of
    home = Path.home()
    archive = home / ".agentsview/sessions.db"
    try:
        with closing(sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True, timeout=20)) as db:
            db.execute("begin")
            oldest, newest = db.execute("select min(started_at), max(started_at) from sessions").fetchone()
            if not newest or not now - DAY <= timestamp(newest) <= now:
                raise ValueError("AgentsView has no fresh session.")
            if args.mode == "audit":
                if not timestamp(oldest) <= args.since <= now:
                    raise ValueError("AgentsView does not cover the rollout start.")
                selected = json.loads(args.plan.read_text())["skillsOff"]
                if not isinstance(selected, dict) or not selected or not all(map(SKILL_NAME.fullmatch, selected)):
                    raise ValueError("The rollout plan needs valid skill names.")
                print(json.dumps(audit(db, selected, args.since, now, timestamp(newest))))
                return
            skills = inventory(home)
            unused, volume = unused_skills(db, skills, now)
            baseline = measure(len(skills), len(unused))
            if args.mode == "baseline":
                print(f"{baseline['percent']:g} {volume}")
                return
            if timestamp(oldest) > now - 28 * DAY:
                raise ValueError("AgentsView has less than 28 days of history.")
            selected = propose(home, skills, unused, args.keep_file)
            projected = measure(len(skills) - len(selected), len(unused) - len(selected))
            print(json.dumps({
                "baseline": baseline, "projected": projected, "skillsOff": selected,
            }, indent=2))
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        parser.exit(1, "skill-retirement: missing, stale, or invalid local data. Check the inputs.\n")


if __name__ == "__main__":
    main()

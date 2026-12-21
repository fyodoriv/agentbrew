#!/usr/bin/env python3
"""Append Orca route events to a local ledger and summarize them.

The ledger is `~/.local/state/agentbrew/orca-goals.jsonl`. It never leaves the
machine and holds no goal text. Issue #1590 reads it to compare Orca goals
with terminal goals, count orphaned worktrees, and check that parked tasks
resume after a quota reset. Each line is one JSON object with `event`, `at`
(UTC, second precision) and the fields below.

Commands:
  quota    --agent codex|claude [--reset-at ISO] [--goal ID]
           event `quota_exhausted`: an agent reported a usage limit.
  goal     --goal ID --route orca|native --duration-s N
           event `goal_finished`: wall time of one finished goal.
  orphans  --goal ID --count N
           event `worktrees_orphaned`: worktrees left behind at wrap-up.
  park     --task ID --agent codex|claude [--reset-at ISO]
           event `task_parked`: writing work paused until the reset.
  resume   --task ID
           event `task_resumed`: a parked task started again.
  summary  [--days N]
           print the 14-day (default) comparison as JSON.

Options: --ledger FILE (default above), --at ISO (default now; for tests).
"""

import argparse
import datetime
import json
import os
import re
import statistics
import sys
from pathlib import Path

AGENTS = ("codex", "claude")
ROUTES = ("orca", "native")
ID = re.compile(r"^[A-Za-z0-9_#.-]{1,40}$")
# One appended line stays far below the size where a write can interleave.
MAX_LINE = 1024


class LedgerError(Exception):
    pass


def short_id(value: str) -> str:
    if not ID.match(value):
        raise argparse.ArgumentTypeError(f"not a short id (letters, digits, - _ . #; at most 40): {value}")
    return value


def whole(value: str) -> int:
    if not re.fullmatch(r"\d{1,9}", value):
        raise argparse.ArgumentTypeError(f"not a whole number: {value}")
    return int(value)


def iso(value: str) -> str:
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as e:
        raise argparse.ArgumentTypeError(f"not an ISO time: {value}") from e
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    return parsed.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def append(ledger: Path, row: dict) -> None:
    line = json.dumps(row, separators=(",", ":")) + "\n"
    if len(line) > MAX_LINE:
        raise LedgerError("row too long")
    try:
        ledger.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(ledger, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    except OSError as e:
        raise LedgerError(f"cannot write {ledger}: {e.strerror}") from e
    try:
        os.write(fd, line.encode("utf-8"))
    finally:
        os.close(fd)


def read(ledger: Path) -> list:
    rows = []
    try:
        text = ledger.read_text(encoding="utf-8")
    except FileNotFoundError:
        return rows
    except OSError as e:
        raise LedgerError(f"cannot read {ledger}: {e.strerror}") from e
    for line in text.splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and isinstance(row.get("event"), str) and isinstance(row.get("at"), str):
            rows.append(row)
    return rows


def summarize(rows: list, days: int, at: str) -> dict:
    end = datetime.datetime.fromisoformat(at.replace("Z", "+00:00"))
    start = end - datetime.timedelta(days=days)
    window = []
    for row in rows:
        try:
            when = datetime.datetime.fromisoformat(row["at"].replace("Z", "+00:00"))
        except ValueError:
            continue
        if start <= when <= end:
            window.append(row)

    durations = {route: [] for route in ROUTES}
    for row in window:
        if row["event"] == "goal_finished" and row.get("route") in ROUTES and isinstance(row.get("duration_s"), int):
            durations[row["route"]].append(row["duration_s"])
    median = {route: (statistics.median(values) if values else None) for route, values in durations.items()}
    change = None
    if median["orca"] is not None and median["native"]:
        change = round((median["orca"] - median["native"]) / median["native"] * 100, 1)

    parked = {r["task"] for r in window if r["event"] == "task_parked" and "task" in r}
    resumed = {r["task"] for r in window if r["event"] == "task_resumed" and r.get("task") in parked}
    quota = {agent: 0 for agent in AGENTS}
    for row in window:
        if row["event"] == "quota_exhausted" and row.get("agent") in quota:
            quota[row["agent"]] += 1

    return {
        "days": days,
        "goals": {route: len(values) for route, values in durations.items()},
        "median_goal_s": median,
        "orca_vs_native_pct": change,
        "worktrees_orphaned": sum(
            r["count"] for r in window if r["event"] == "worktrees_orphaned" and isinstance(r.get("count"), int)
        ),
        "quota_exhausted": quota,
        "parked": len(parked),
        "resumed": len(resumed),
        "resume_rate_pct": round(len(resumed) / len(parked) * 100, 1) if parked else None,
    }


def parser() -> argparse.ArgumentParser:
    home = Path(os.environ.get("HOME", str(Path.home())))
    ap = argparse.ArgumentParser(description="Orca route ledger for goals.")
    ap.add_argument("--ledger", default=str(home / ".local/state/agentbrew/orca-goals.jsonl"))
    ap.add_argument("--at", type=iso, default=None, help="event time (default now)")
    sub = ap.add_subparsers(dest="command", required=True)

    quota = sub.add_parser("quota")
    quota.add_argument("--agent", choices=AGENTS, required=True)
    quota.add_argument("--reset-at", type=iso)
    quota.add_argument("--goal", type=short_id)

    goal = sub.add_parser("goal")
    goal.add_argument("--goal", type=short_id, required=True)
    goal.add_argument("--route", choices=ROUTES, required=True)
    goal.add_argument("--duration-s", type=whole, required=True)

    orphans = sub.add_parser("orphans")
    orphans.add_argument("--goal", type=short_id, required=True)
    orphans.add_argument("--count", type=whole, required=True)

    park = sub.add_parser("park")
    park.add_argument("--task", type=short_id, required=True)
    park.add_argument("--agent", choices=AGENTS, required=True)
    park.add_argument("--reset-at", type=iso)

    resume = sub.add_parser("resume")
    resume.add_argument("--task", type=short_id, required=True)

    summary = sub.add_parser("summary")
    summary.add_argument("--days", type=whole, default=14)
    return ap


def row_for(args: argparse.Namespace, at: str) -> dict:
    row = {"event": "", "at": at}
    if args.command == "quota":
        row.update(event="quota_exhausted", agent=args.agent)
        if args.reset_at:
            row["reset_at"] = args.reset_at
        if args.goal:
            row["goal"] = args.goal
    elif args.command == "goal":
        row.update(event="goal_finished", goal=args.goal, route=args.route, duration_s=args.duration_s)
    elif args.command == "orphans":
        row.update(event="worktrees_orphaned", goal=args.goal, count=args.count)
    elif args.command == "park":
        row.update(event="task_parked", task=args.task, agent=args.agent)
        if args.reset_at:
            row["reset_at"] = args.reset_at
    else:
        row.update(event="task_resumed", task=args.task)
    return row


def main() -> int:
    args = parser().parse_args()
    ledger = Path(args.ledger)
    at = args.at or now()
    try:
        if args.command == "summary":
            print(json.dumps(summarize(read(ledger), args.days, at), separators=(",", ":")))
            return 0
        row = row_for(args, at)
        append(ledger, row)
    except LedgerError as e:
        print(f"orca-ledger: {e}; nothing written", file=sys.stderr)
        return 1
    print(json.dumps(row, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())

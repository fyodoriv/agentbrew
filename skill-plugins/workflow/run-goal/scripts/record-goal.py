#!/usr/bin/env python3
"""Append one line per finished goal to the goal record.

The record is `~/.local/state/agentbrew/goal-retros.jsonl`. Revamp story S02
and the `goals_zero_skill_edits_28d` gauge read it to find successful goals
that ended with no skill or eval edit. Each line is:

  {"goal": "<short id>", "finished": "YYYY-MM-DD", "outcome": "success", "skill_edits": 0}

- goal: a short id (the first 8 characters of the session id), never the
  goal text.
- outcome: `success` (Goal result: met), `partial` (partly met) or `blocked`.
- skill_edits: skills used that got an edit, a weekly batch line or a task.
  `goal met, no edit` and `host-served, no source` lines do not count.

With `--retro`, the id comes from the retro file name and the outcome from
its `Goal result:` line. A retro with no final result (missing, or
`in progress`) writes nothing and exits 1. The line for the same goal id is
replaced, so a resumed goal keeps one line. Other lines keep their bytes.
Writers take turns through a lock on `<log>.lock`; the system drops it when a
process ends, so the file stays.

Usage:
  record-goal.py --retro <state dir>/<session id>.retro.md --skill-edits N
  record-goal.py --goal ID --outcome success|partial|blocked --skill-edits N
Options: --finished YYYY-MM-DD (default today), --log FILE.
"""

import argparse
import contextlib
import datetime
import fcntl
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

RESULT = re.compile(
    r"^[\s>*_-]*goal result:?[*_]*\s*(met|partly met|blocked|in progress)\b",
    re.IGNORECASE | re.MULTILINE,
)
OUTCOME = {"met": "success", "partly met": "partial", "blocked": "blocked"}
GOAL_ID = re.compile(r"^[A-Za-z0-9_-]{4,16}$")
ID_LEN = 8
LOCK_WAIT_S = 10


class RecordError(Exception):
    pass


def from_retro(path: Path) -> tuple:
    """Return (goal id, outcome) from a retro file, or raise RecordError."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as e:
        raise RecordError(f"cannot read retro file {path}: {e.strerror}") from e
    found = RESULT.findall(text)
    if not found:
        raise RecordError(f"no 'Goal result:' line in {path}; the goal is not finished")
    result = found[-1].lower()
    if result not in OUTCOME:
        raise RecordError(f"the goal result in {path} is '{result}'; the goal is not finished")
    goal = path.name.split(".")[0][:ID_LEN]
    if not GOAL_ID.match(goal):
        raise RecordError(f"cannot take a short goal id from the file name {path.name}")
    return goal, OUTCOME[result]


def real_date(value: str) -> str:
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value) and datetime.date.fromisoformat(value):
            return value
    except ValueError:
        pass
    raise argparse.ArgumentTypeError(f"not a real YYYY-MM-DD date: {value}")


def count(value: str) -> int:
    if not re.fullmatch(r"\d{1,4}", value):
        raise argparse.ArgumentTypeError(f"not a whole number of skill edits: {value}")
    return int(value)


def line_goal(line: str):
    try:
        row = json.loads(line)
    except ValueError:
        return None
    return row.get("goal") if isinstance(row, dict) else None


@contextlib.contextmanager
def locked(log: Path):
    """Hold the writers' lock for one read, change and replace of the record."""
    try:
        log.parent.mkdir(parents=True, exist_ok=True)
        handle = open(f"{log}.lock", "a", encoding="utf-8")
    except OSError as e:
        raise RecordError(f"cannot write goal record {log}: {e.strerror}") from e
    with handle:
        deadline = time.monotonic() + LOCK_WAIT_S
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as e:
                if not isinstance(e, BlockingIOError) or time.monotonic() >= deadline:
                    raise RecordError(f"cannot lock goal record {log} within {LOCK_WAIT_S} s: {e.strerror}") from e
                time.sleep(0.05)
        yield


def write(log: Path, row: dict) -> None:
    """Replace the line for row's goal, or append one. Lock, then write atomically."""
    with locked(log):
        kept = []
        if log.exists():
            try:
                old = log.read_text(encoding="utf-8")
            except OSError as e:
                raise RecordError(f"cannot read goal record {log}: {e.strerror}") from e
            kept = [line for line in old.splitlines() if line.strip() and line_goal(line) != row["goal"]]
        kept.append(json.dumps(row, separators=(",", ":")))
        try:
            fd, tmp = tempfile.mkstemp(prefix=".goal-retros.", dir=str(log.parent))
        except OSError as e:
            raise RecordError(f"cannot write goal record {log}: {e.strerror}") from e
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write("\n".join(kept) + "\n")
            os.replace(tmp, log)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise


def main() -> int:
    home = Path(os.environ.get("HOME", str(Path.home())))
    ap = argparse.ArgumentParser(description="Append one finished goal to the goal record.")
    ap.add_argument("--retro", help="the goal's retro file; gives the goal id and outcome")
    ap.add_argument("--goal", help="short goal id (4 to 16 letters, digits, - or _), never the goal text")
    ap.add_argument("--outcome", choices=sorted(set(OUTCOME.values())))
    ap.add_argument("--skill-edits", type=count, required=True)
    ap.add_argument("--finished", type=real_date, default=datetime.date.today().isoformat())
    ap.add_argument("--log", default=str(home / ".local/state/agentbrew/goal-retros.jsonl"))
    args = ap.parse_args()
    try:
        if args.retro:
            if args.goal or args.outcome:
                raise RecordError("use --retro alone, or --goal with --outcome")
            goal, outcome = from_retro(Path(args.retro))
        else:
            if not (args.goal and args.outcome):
                raise RecordError("give --retro, or both --goal and --outcome")
            if not GOAL_ID.match(args.goal):
                raise RecordError("--goal must be a short id (4 to 16 letters, digits, - or _), not the goal text")
            goal, outcome = args.goal, args.outcome
        row = {"goal": goal, "finished": args.finished, "outcome": outcome, "skill_edits": args.skill_edits}
        write(Path(args.log), row)
    except RecordError as e:
        print(f"record-goal: {e}; nothing written", file=sys.stderr)
        return 1
    print(json.dumps(row, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())

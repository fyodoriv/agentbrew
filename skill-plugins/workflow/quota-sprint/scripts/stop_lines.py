"""Stop lines on weekly and monthly limits, for worker starts outside a sprint.

Codex and Kimi take no new job at 90% and end with a handoff at 95%. Claude may
use up to 100%, so it only saves a handoff at 95%. Exit 3 means: do not start
(or, with --running, save a handoff now).
"""

import argparse
import shlex
import shutil
import sys
import time
from pathlib import Path

from capacity import command
from models import read_settings
from usage import WINDOWS, orca_accounts, read

NO_NEW_JOBS = 90
HANDOFF = 95
# Claude's limit is reset by hand: it has no line for new jobs.
CAPPED = ("codex", "kimi")
LONG = ("weekly", "monthly")
MARK = "## Stop line"
STOP = 3


def meter(agent, accounts):
    """The fullest weekly or monthly window, or None when no reading can be trusted."""
    rows = [r for r in read(agent, accounts, int(time.time())) if r["window"] in LONG]
    # After the read: a stamp newer than "now" would count as stale.
    now = int(time.time())
    live = [r for r in rows if r["used"] is not None and r["reset"] > now]
    # Use only rises inside a window, so an old reading over the line still holds.
    over = [r for r in live if r["used"] >= NO_NEW_JOBS]
    if over:
        return max(over, key=lambda r: r["used"])
    fresh = len(live) == len(rows) and all(0 <= now - r["stamp"] <= 900 for r in live)
    return max(live, key=lambda r: r["used"]) if live and fresh else None


def may_start(agent, row):
    return agent not in CAPPED or (row is not None and row["used"] < NO_NEW_JOBS)


def describe(agent, row):
    if row is None:
        return f"{agent} meter unreadable"
    return f"{agent} {row['window']} {row['used']:g}% used"


def other_agents(agent, accounts):
    """Installed agents that can take the job, in the configured order."""
    configured = read_settings(command)[0]["implementerAgents"].split(",")
    names = []
    for other in dict.fromkeys([*configured, *WINDOWS]):
        if other == agent or other not in WINDOWS or not shutil.which(other):
            continue
        row = meter(other, accounts)
        if may_start(other, row) and (row is None or row["used"] < 100):
            names.append(other)
    return names


def brief_section(agent, row=None):
    """The stop line a worker reads: how to check, and what a handoff is."""
    check = f"python3 -B {shlex.quote(str(Path(__file__).resolve()))} --agent {agent} --running"
    after = "End your turn." if agent in CAPPED else "Then go on with the task."
    now = ""
    if row is not None and row["used"] >= HANDOFF:
        now = f"{describe(agent, row)}. Save a handoff now, before any long step.\n"
    return (
        f"{MARK}\n\n{now}"
        "After each major step, and at least once an hour, run:\n"
        f"`{check}`\n"
        "When it exits 3, save a handoff: commit your work, push your branch, and list the\n"
        f"remaining steps under `## Pending` in a draft PR, as the repo rules allow. {after}\n"
    )


def add_to_brief(path, agent, row):
    text = path.read_text()
    if MARK not in text:
        path.write_text(f"{text.rstrip()}\n\n{brief_section(agent, row)}")


def running(agent, row):
    if row is None or row["used"] < HANDOFF:
        print(f"{describe(agent, row)}: go on")
        return 0
    after = "and end" if agent in CAPPED else "then go on"
    print(f"{describe(agent, row)}: save a handoff {after}")
    return STOP


def start(agent, row, accounts, brief):
    if may_start(agent, row):
        if brief:
            add_to_brief(brief, agent, row)
        print(f"{describe(agent, row)}: start")
        return 0
    names = other_agents(agent, accounts)
    advice = f"Use {names[0]}." if names else "No other agent has room: park the task."
    print(f"{describe(agent, row)}: no new {agent} worker. {advice}")
    if row is not None and row["used"] >= HANDOFF:
        print(f"Running {agent} workers: save a handoff and end.")
    return STOP


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--brief", type=Path, help="add the stop line to this worker brief")
    mode.add_argument("--running", action="store_true", help="check during a job")
    args = parser.parse_args(argv)
    if args.agent not in WINDOWS:
        print(f"{args.agent} has no usage reader: no stop line")
        return 0
    accounts = orca_accounts()
    row = meter(args.agent, accounts)
    if args.running:
        return running(args.agent, row)
    return start(args.agent, row, accounts, args.brief)


if __name__ == "__main__":
    sys.exit(main())

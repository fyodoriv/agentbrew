"""Stop lines on weekly and monthly limits, for worker starts outside a sprint.

Codex and Kimi take no new job at 90% and end with a handoff at 95%. Claude may
use up to 100%, so it only saves a handoff at 95%. Exit 3 means: do not start
(or, with --running, save a handoff now). The Fable weekly window is not read.
"""

import argparse
import re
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
OPEN, CLOSE = "<!-- stop-line:start -->", "<!-- stop-line:end -->"
# Only the marked span is ours. Text around it, quoted headings too, is the brief's.
SECTION = re.compile(rf"(?:^\n)?^{OPEN}\n(?:(?!^{OPEN}$).)*?^{CLOSE}$\n?", re.M | re.S)
FRESH = 900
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
    fresh = len(live) == len(rows) and all(0 <= now - r["stamp"] <= FRESH for r in live)
    return max(live, key=lambda r: r["used"]) if live and fresh else None


def may_start(agent, row):
    if agent not in CAPPED:
        return True
    # A reason on a reading means paid usage, which no worker may spend.
    return row is not None and row["used"] < NO_NEW_JOBS and not row["reason"]


def describe(agent, row):
    if row is None:
        return f"{agent} meter unreadable"
    paid = f", {row['reason']}" if row["reason"] else ""
    return f"{agent} {row['window']} {row['used']:g}% used{paid}"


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


def brief_section(agent, row=None, reviewer=False):
    """The stop line a worker reads: how to check, and what a handoff is."""
    check = f"python3 -B {shlex.quote(str(Path(__file__).resolve()))} --agent {agent} --running"
    check += " --reviewer" if reviewer else ""
    after = "End your turn." if agent in CAPPED else "Then go on with the task."
    commands = ""
    if not reviewer:
        commands = Path(__file__).resolve().with_name("worker-commands.txt").read_text()
    handoff = (
        "report your findings so far and what is\n"
        "left to review. Do not edit, commit or push."
        if reviewer
        else "commit your work, push your branch, and list the\n"
        "remaining steps under `## Pending` in a draft PR, as the repo rules allow."
    )
    now = ""
    if row is not None and row["used"] >= HANDOFF:
        now = f"{describe(agent, row)}. Save a handoff now, before any long step.\n"
    wait = Path(__file__).resolve().with_name("worker-wait.txt").read_text().strip()
    return (
        f"{OPEN}\n## Stop line\n\n{now}"
        f"{commands}"
        "After each major step, and at least once an hour, run:\n"
        f"`{check}`\n"
        "Run it outside the agent sandbox: inside it, Orca cannot be reached and the\n"
        "meter can read as unreadable.\n"
        f"When it exits 3, save a handoff: {handoff} {after}\n"
        f"\n{wait}\n"
        f"{CLOSE}\n"
    )


def set_brief(path, section=""):
    """Replace any earlier stop line, which may name another agent."""
    text = SECTION.sub("", path.read_text()).rstrip()
    path.write_text(f"{text}\n\n{section}".rstrip() + "\n")


def running(agent, row, reviewer=False):
    if row is None and agent in CAPPED:
        # A broken meter must not end good work, so keep what is done safe.
        keep = "report your findings so far" if reviewer else "commit and push now"
        print(
            f"{describe(agent, row)}: run this check again outside the agent sandbox, "
            f"{keep}, then go on"
        )
        return 0
    if row is None or row["used"] < HANDOFF:
        print(f"{describe(agent, row)}: go on")
        return 0
    after = "and end" if agent in CAPPED else "then go on"
    print(f"{describe(agent, row)}: save a handoff {after}")
    return STOP


def start(agent, row, accounts, args):
    old = row is not None and time.time() - row["stamp"] > FRESH
    # A reset by hand makes an old log reading wrong. A current one still holds.
    reset = args.after_reset and (row is None or old)
    if reset or may_start(agent, row):
        if args.brief:
            shown = None if reset else row
            set_brief(args.brief, brief_section(agent, shown, args.reviewer))
        found = f"{agent} reset by hand, no current reading" if reset else describe(agent, row)
        print(f"{found}: start")
        return 0
    names = other_agents(agent, accounts)
    advice = f"Use {names[0]}." if names else "No other agent has room: park the task."
    print(f"{describe(agent, row)}: no new {agent} worker. {advice}")
    if row is None or old:
        print(f"No current reading. If you reset {agent} by hand, add --after-reset.")
    elif row["used"] >= HANDOFF:
        print(f"Running {agent} workers: save a handoff and end.")
    return STOP


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--brief", type=Path, help="set the stop line in this worker brief")
    mode.add_argument("--running", action="store_true", help="check during a job")
    parser.add_argument("--reviewer", action="store_true", help="the brief is for a reviewer")
    parser.add_argument(
        "--after-reset", action="store_true", help="you reset the limit by hand"
    )
    args = parser.parse_args(argv)
    if args.agent not in WINDOWS:
        if args.brief:
            set_brief(args.brief)
        print(f"{args.agent} has no usage reader: no stop line")
        return 0
    accounts = orca_accounts()
    row = meter(args.agent, accounts)
    if args.running:
        return running(args.agent, row, args.reviewer)
    return start(args.agent, row, accounts, args)


if __name__ == "__main__":
    sys.exit(main())

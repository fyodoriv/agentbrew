"""Record a verified publication of the private daily report.

record-report.py < report.json  writes the publication receipt.
record-report.py --friction     prints how many tool failure groups came back
                                since the last count (once a day, numbers only).
"""
import datetime
import fcntl
import json
import os
import re
import runpy
import subprocess
import sys
import tempfile
from pathlib import Path


def friction_state_path():
    return Path(os.getenv("REVAMP_FRICTION_STATE", "~/.local/state/revamp/friction-groups.json")).expanduser()


class StaleArchive(Exception):
    pass


def agentsview(*args):
    # Its output holds chat and failure text: read it here and never pass it on.
    return subprocess.run(["agentsview", *args], capture_output=True, text=True,
                          check=True, timeout=600).stdout


def repeated_failures():
    """Fingerprints (hashes) of the failure groups seen in two or more sessions."""
    agentsview("friction", "run", "--json")  # builds the digests of the complete days that have none
    # An archive that stopped syncing would read as "no new failures".
    recent = json.loads(agentsview("session", "list", "--since", "2d", "--limit", "1", "--include-one-shot",
                                   "--include-automated", "--include-children", "--json"))
    if not recent["sessions"]:
        raise StaleArchive
    found, cursor = set(), ""
    while True:
        page = json.loads(agentsview("friction", "patterns", "--json", "--kind", "error", "--limit", "1000",
                                     *(["--cursor", cursor] if cursor else [])))
        found.update(p["fingerprint"] for p in page["patterns"] or [] if p["session_count"] >= 2)
        cursor = page.get("next_cursor")
        if not cursor:
            return found


def friction():
    path = friction_state_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(path.read_text()) if path.exists() else {"date": "", "new_groups": 0, "seen": []}
        today = datetime.date.today().isoformat()
        if state["date"] != today:
            found = repeated_failures()
            state = dict(date=today, new_groups=len(found - set(state["seen"])),
                         seen=sorted(found | set(state["seen"])))
            with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
                json.dump(state, out)
            os.replace(out.name, path)
    print(f"New repeated failure groups: {state['new_groups']}")


def saved_dashboards(url):
    """The Dashboards numbers of this publication's page save, or None."""
    reader = runpy.run_path(str(Path(__file__).with_name("read-report.py")))
    rows = reader["entries"](url)
    if not rows:
        return None
    age = datetime.datetime.now(datetime.timezone.utc).timestamp() - reader["utc"](rows[-1]["saved"])
    return rows[-1].get("dashboards") if 0 <= age <= reader["MAX_GAP_S"] else None


def main():
    if sys.argv[1:] == ["--friction"]:
        try:
            friction()
        except StaleArchive:
            sys.exit("New repeated failure groups: not available (the archive holds no session of the last 2 days)")
        except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
            sys.exit("New repeated failure groups: not available (the viewer did not answer; one possible "
                     "cause is that the Friction Log is off, which `agentsview friction run` offers to turn on)")
        return
    if sys.argv[1:]:
        sys.exit("usage: record-report.py [--friction] (without it, pipe report.json)")
    try:
        url = subprocess.check_output(["bash", "-p", Path(__file__).with_name("report-url.bash")], text=True)
    except subprocess.CalledProcessError:
        sys.exit(1)
    if not re.fullmatch(r"https://claude\.ai/(code/)?artifact/[A-Za-z0-9_-]{6,}", url):
        raise ValueError("expected a private artifact link")
    report = json.load(sys.stdin)
    if not isinstance(report, dict) or not isinstance(report.get("pivots_first"), bool):
        sys.exit("expected a report with a boolean pivots_first and a prs list")
    prs = report.get("prs")
    if not isinstance(prs, list) or not all(
        isinstance(pr, dict) and isinstance(pr.get("repo"), str)
        and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", pr["repo"])
        and type(pr.get("number")) is int and pr["number"] > 0 for pr in prs
    ):
        raise ValueError("expected a list of repository and PR numbers")
    path = Path(os.getenv("REVAMP_DAILY_REPORT", "~/.local/state/revamp/daily-report.json")).expanduser()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = json.loads(path.read_text()) if path.exists() else {"url": url, "history": []}
        if previous["url"] != url:
            raise ValueError("the report URL changed")
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        history = previous["history"] + [now]
        receipt = dict(url=url, published=now, pivots_first=report["pivots_first"], prs=prs, history=history)
        dashboards = saved_dashboards(url)
        if dashboards:
            receipt["dashboards"] = dashboards
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
            json.dump(receipt, out)
        os.replace(out.name, path)


if __name__ == "__main__":
    main()

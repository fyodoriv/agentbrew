"""Record a verified publication of the private daily report."""
import datetime
import fcntl
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path


def main():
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
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
            json.dump(dict(url=url, published=now, pivots_first=report["pivots_first"], prs=prs, history=history), out)
        os.replace(out.name, path)


if __name__ == "__main__":
    main()

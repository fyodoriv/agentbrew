#!/usr/bin/env python3
"""The S20 publication reader: check the daily report receipt against the page version.

A script cannot read the private report page itself. The claude.ai artifact link
serves only a JavaScript shell; the page content loads in a signed-in browser.
So this reader checks the coordinator's publish receipt against a second record:
the save's version id and fields extracted from the reopened page text.

  read-report.py --saved [URL] VERSION
      Omit URL to use REVAMP_DAILY_REPORT_URL from the environment or settings file.
      Pipe the reopened report body into stdin before record-report.py. Appends
      {"url", "version", "saved", "pivots_first", "prs"} to the version log. A version id that is
      already in the log for this page is refused: an unchanged page is not a
      new publication.

  read-report.py URL
      Prints those fields and "published" as one JSON line when the
      receipt names URL and the newest logged version of URL was saved at most
      MAX_GAP_S seconds before the receipt's published time (never after it).
      Both published and saved name the logged page save time.
      Exits 1 with the reason on stderr otherwise.

Files: the receipt is REVAMP_DAILY_REPORT (default
~/.local/state/revamp/daily-report.json). The version log is
REVAMP_REPORT_VERSIONS (default ~/.local/state/revamp/report-versions.jsonl).
"""
import datetime
import fcntl
import json
import os
import re
import subprocess
import sys
from pathlib import Path

URL_RE = r"https://claude\.ai/(code/)?artifact/[A-Za-z0-9_-]{6,}"
VERSION_RE = r"[A-Za-z0-9_.:-]{1,128}"
# Save the page, reopen it, check it, then record: 30 minutes covers that check.
MAX_GAP_S = 1800


def receipt_path():
    return Path(os.getenv("REVAMP_DAILY_REPORT", "~/.local/state/revamp/daily-report.json")).expanduser()


def log_path():
    return Path(os.getenv("REVAMP_REPORT_VERSIONS", "~/.local/state/revamp/report-versions.jsonl")).expanduser()


def utc(text):
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def entries(url):
    path = log_path()
    if not path.exists():
        return []
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    return [row for row in rows if row.get("url") == url]


def page_fields(text):
    """Read the plain-text report body described in STORIES.md. Keep no prose."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    headings = ("Pivots", "Merged PRs", "Upkeep")
    if any(lines.count(name) != 1 for name in headings):
        raise ValueError("expected one Pivots, Merged PRs and Upkeep heading each")
    start = lines.index("Merged PRs") + 1
    end = next((i for i in range(start, len(lines)) if lines[i] in headings), len(lines))
    rows = lines[start:end]
    if not rows:
        raise ValueError("expected PR rows or None under Merged PRs")
    prs = []
    if rows != ["None"]:
        for row in rows:
            match = re.match(r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]*)(?:\s|$)", row)
            if not match:
                raise ValueError("expected owner/repo#number at the start of each merged PR row")
            prs.append(dict(repo=match[1], number=int(match[2])))
    return dict(pivots_first=lines[0] == "Pivots", prs=prs)


def saved(url, version):
    if not re.fullmatch(URL_RE, url):
        raise ValueError("expected a private artifact link")
    if not re.fullmatch(VERSION_RE, version):
        raise ValueError("expected a page version id (letters, digits, _ . : -)")
    fields = page_fields(sys.stdin.read())
    path = log_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if any(row.get("version") == version for row in entries(url)):
            raise ValueError("this page version is already logged; save the page again first")
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        with path.open("a") as out:
            out.write(json.dumps(dict(url=url, version=version, saved=now, **fields)) + "\n")


def read(url):
    receipt = json.loads(receipt_path().read_text())
    if receipt.get("url") != url:
        raise ValueError("the receipt names another page")
    rows = entries(url)
    if not rows:
        raise ValueError("no saved page version is logged for this page")
    latest = rows[-1]
    version = latest.get("version")
    if not isinstance(version, str) or not re.fullmatch(VERSION_RE, version) \
            or [row.get("version") for row in rows].count(version) != 1:
        raise ValueError("the newest logged page version is not a new, valid version id")
    gap = utc(receipt["published"]) - utc(latest["saved"])
    if not 0 <= gap <= MAX_GAP_S:
        raise ValueError("the receipt was not recorded within 30 minutes after the newest page save")
    if not isinstance(latest.get("pivots_first"), bool) or not isinstance(latest.get("prs"), list):
        raise ValueError("missing page evidence for pivots_first or prs; log a new save with the report text")
    print(json.dumps(dict(url=url, published=latest["saved"], version=version, saved=latest["saved"],
                          pivots_first=latest["pivots_first"], prs=latest["prs"])))


def main(argv):
    try:
        if len(argv) in (3, 4) and argv[1] == "--saved":
            url = argv[2] if len(argv) == 4 else subprocess.check_output(
                ["bash", "-p", Path(__file__).with_name("report-url.bash")], text=True
            )
            saved(url, argv[-1])
        elif len(argv) == 2 and not argv[1].startswith("-"):
            read(argv[1])
        else:
            print("usage: read-report.py URL | read-report.py --saved [URL] VERSION", file=sys.stderr)
            return 2
    except subprocess.CalledProcessError:
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as err:
        print(f"read-report: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

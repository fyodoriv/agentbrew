#!/usr/bin/env python3
"""The S20 publication reader: check the daily report receipt against the page version.

A script cannot read the private report page itself. The claude.ai artifact link
serves only a JavaScript shell; the page content loads in a signed-in browser.
So this reader checks the coordinator's publish receipt against a second record:
the save's version id and fields extracted from the reopened page text.

  read-report.py --dashboards
      Run it before each save. Prints the page's Dashboards block: a read time,
      then numbers, yes, no or unknown only, plus the rule and agent names of
      new secret findings. It never prints a command's own
      output, so no chat text, id or path can reach the page. First, when the
      plan's numbers were last sent over 7 days ago, it runs run.sh and
      metrics.sh to send them. When metrics.sh can-send says they cannot be
      sent, for example without telemetry consent, it runs neither: it prints
      the reason on stderr and runs only bin/owner-time snapshot.

  read-report.py --saved [URL] VERSION
      Omit URL to use REVAMP_DAILY_REPORT_URL from the environment or settings file.
      Pipe the reopened report body into stdin before record-report.py. Appends
      {"url", "version", "saved", "pivots_first", "prs", "dashboards"} to the
      version log. A version id that is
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
secret-findings-seen.json, next to the receipt, holds one digest and first-seen
time per secret finding, so the block can count the new ones. A finding holds no
time, so the run that creates the file takes its findings as old and prints
unknown.
"""
import collections
import datetime
import fcntl
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

URL_RE = r"https://claude\.ai/(code/)?artifact/[A-Za-z0-9_-]{6,}"
VERSION_RE = r"[A-Za-z0-9_.:-]{1,128}"
# Save the page, reopen it, check it, then record: 30 minutes covers that check.
MAX_GAP_S = 1800
# The Dashboards block: receipt key and page label, in page order.
DASHBOARD_ROWS = (
    ("viewers_answer", "Viewers answer"),
    ("open_gaps", "Open usage gaps"),
    ("new_secret_findings", "New secret findings"),
    ("stale_finished_chats", "Finished chats open over 24 h"),
    ("tokens_per_merged_pr", "Tokens per merged PR (7 days)"),
)
VIEWERS = {1: "yes", 0: "no"}
# A rule or agent name that can go on the page: a short slug, never free text.
NAME = r"[a-z0-9][a-z0-9_-]{0,39}"
SOURCE = f"{NAME} from {NAME} [0-9]{{1,9}}"
SOURCES = f"{SOURCE}(?:, {SOURCE})*"
# A finding is new for one day after a report first counts it (#2688).
NEW_FINDING_S = 86400
# The window of usage gap G12, which also says whether the session archive is fresh.
FINDING_DAYS = 28
TIME_FORMAT = "%Y-%m-%dT%H:%M:%SZ"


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


def quiet(command, timeout=None):
    """Run one reader. Its output can hold private text, so callers keep only numbers."""
    try:
        return subprocess.run(command, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(command, 127, "", "")


def send_overdue_numbers():
    """Send the plan's numbers when the last send is over 7 days old. Never stops the report.

    A send that consent refuses writes no last-send time, so ask first: the
    numbers would stay overdue and every report would run the suite again.
    metrics.sh also saves the owner-time rows, which macOS keeps for about 28
    days, so a refused send still saves them."""
    metrics = str(Path(__file__).with_name("metrics.sh"))
    refused = quiet(["bash", metrics, "can-send"])
    if refused.returncode:
        print(f"read-report: {refused.stdout.strip()}", file=sys.stderr)
        status = quiet([str(Path(__file__).with_name("bin") / "owner-time"), "snapshot"]).returncode
        if status:
            print(f"read-report: the owner-time rows were not all saved: exit {status}", file=sys.stderr)
        return
    if quiet(["bash", metrics, "due", "--days", "8"]).returncode != 1:
        return
    queue = ["heavy-run"] if shutil.which("heavy-run") else []
    for command in (queue + ["bash", str(Path(__file__).with_name("run.sh"))], ["bash", metrics]):
        status = quiet(command).returncode
        if status:
            print(f"read-report: the numbers were not sent: {Path(command[-1]).name} exit {status}", file=sys.stderr)
            return


def usage_gaps():
    """The open gap count and each row's value, from usage-gaps.sh (story S27)."""
    script = os.getenv("REVAMP_GAPS_SCRIPT") or str(Path(__file__).with_name("usage-gaps.sh"))
    result = quiet(["bash", script], timeout=600)
    total, values = None, {}
    if result.returncode == 0:
        for line in result.stdout.splitlines():
            cells = line.split("\t")
            match = re.fullmatch(r"open_gaps ([0-9]+)", line)
            if match:
                total = int(match[1])
            elif len(cells) > 2 and re.fullmatch(r"[0-9]+", cells[2]):
                values[cells[0]] = int(cells[2])
    return total, values


def new_secret_findings(now):
    """The findings first seen in the last day, as (count, "RULE from AGENT N, ..."), with no value.

    None when the list cannot be read in full, or when the first report has
    findings and so nothing to compare them with."""
    since = (now - datetime.timedelta(days=FINDING_DAYS)).strftime("%Y-%m-%d")
    result = quiet(["agentsview", "secrets", "list", "--json", "--limit", "500", "--date-from", since], timeout=120)
    if result.returncode != 0:
        return None
    keys = ("session_id", "rule_name", "location_kind", "message_ordinal",
            "call_index", "event_index", "match_index")
    try:
        listing = json.loads(result.stdout)
        if listing.get("next_cursor"):
            return None
        current = {hashlib.sha256(json.dumps([row.get(key) for key in keys]).encode()).hexdigest():
                   " from ".join(value if re.fullmatch(NAME, value) else "other"
                                 for value in (str(row.get("rule_name")), str(row.get("agent"))))
                   for row in listing["findings"] or []}
    except (ValueError, KeyError, TypeError, AttributeError):
        return None
    path = receipt_path().with_name("secret-findings-seen.json")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    first_report = not path.exists()
    seen = {} if first_report else json.loads(path.read_text())
    # The first report's findings are already a day old, so none of them is new.
    stamp = (now - datetime.timedelta(seconds=NEW_FINDING_S if first_report else 0)).strftime(TIME_FORMAT)
    for digest in current:
        seen.setdefault(digest, stamp)
    kept = {digest: first for digest, first in seen.items()
            if digest in current or now.timestamp() - utc(first) < FINDING_DAYS * 86400}
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        json.dump(kept, out)
    os.replace(out.name, path)
    if first_report and current:
        return None
    new = collections.Counter(source for digest, source in current.items()
                              if now.timestamp() - utc(kept[digest]) < NEW_FINDING_S)
    return sum(new.values()), ", ".join(f"{source} {count}" for source, count in sorted(new.items()))


def weekly_tokens():
    result = quiet(["node", str(Path(__file__).with_name("token-usage.mjs")), "--json"], timeout=130)
    if result.returncode:
        return None
    try:
        week = json.loads(result.stdout)[0]
        value = week["tokensPerPR"]
        if week["warnings"] == [] and type(value) in (int, float) and 0 <= value < 10**16:
            return math.ceil(value)
    except (ValueError, KeyError, IndexError, TypeError):
        return None
    return None


def dashboards():
    send_overdue_numbers()
    viewers = {0: 1, 1: 0}.get(quiet(["dotfiles-mac-dashboard", "check"], timeout=60).returncode)
    total, values = usage_gaps()
    now = datetime.datetime.now(datetime.timezone.utc)
    # G12 cannot be read from a stale archive; a count from it would read low.
    count, sources = (new_secret_findings(now) if "G12" in values else None) or (None, "")
    block = dict(
        viewers_answer=viewers,
        # usage-gaps.sh counts an unreadable row as open, so a silent source would raise the total.
        open_gaps=total if viewers == 1 and "G12" in values else None,
        new_secret_findings=count,
        stale_finished_chats=values.get("G14"),
        tokens_per_merged_pr=weekly_tokens(),
    )
    if count is None:
        print("read-report: new secret findings are unknown; check `agentsview secrets list` once", file=sys.stderr)
    print("Dashboards")
    print(f"Read {now.strftime(TIME_FORMAT)}")
    for key, label in DASHBOARD_ROWS:
        value = VIEWERS.get(block[key]) if key == "viewers_answer" else block[key]
        detail = f" ({sources})" if key == "new_secret_findings" and sources else ""
        print(f"{label}: {'unknown' if value is None else value}{detail}")


def dashboard_fields(rows):
    """Parse the Dashboards section. Any other line in it is refused."""
    shape = "expected the Dashboards block that --dashboards prints, with nothing added"
    if len(rows) != len(DASHBOARD_ROWS) + 1:
        raise ValueError(shape)
    stamp = re.fullmatch(r"Read ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z)", rows[0])
    if not stamp:
        raise ValueError(shape)
    age = datetime.datetime.now(datetime.timezone.utc).timestamp() - utc(stamp[1])
    if not -60 <= age <= 2 * MAX_GAP_S:
        raise ValueError("the Dashboards block is over an hour old; run --dashboards again")
    block = dict(read_at=stamp[1])
    for (key, label), row in zip(DASHBOARD_ROWS, rows[1:]):
        value = r"yes|no" if key == "viewers_answer" else r"[0-9]{1,9}"
        if key == "tokens_per_merged_pr":
            value = r"[0-9]{1,17}"
        detail = f"(?: \\(({SOURCES})\\))?" if key == "new_secret_findings" else "()"
        match = re.fullmatch(f"{re.escape(label)}: ({value}|unknown){detail}", row)
        if not match:
            raise ValueError(shape)
        if match[1] == "unknown":
            block[key] = None
        elif key == "viewers_answer":
            block[key] = 1 if match[1] == "yes" else 0
        else:
            block[key] = int(match[1])
        if match[2]:
            block["new_secret_sources"] = match[2]
    return block


def page_fields(text):
    """Read the plain-text report body described in STORIES.md. Keep no prose."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    headings = ("Pivots", "Merged PRs", "Dashboards", "Upkeep")
    if any(lines.count(name) != 1 for name in headings):
        raise ValueError("expected one Pivots, Merged PRs, Dashboards and Upkeep heading each")

    def section(name):
        start = lines.index(name) + 1
        end = next((i for i in range(start, len(lines)) if lines[i] in headings), len(lines))
        return lines[start:end]

    rows = section("Merged PRs")
    if not rows:
        raise ValueError("expected PR rows or None under Merged PRs")
    prs = []
    if rows != ["None"]:
        for row in rows:
            match = re.match(r"([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([1-9][0-9]*)(?:\s|$)", row)
            if not match:
                raise ValueError("expected owner/repo#number at the start of each merged PR row")
            prs.append(dict(repo=match[1], number=int(match[2])))
    return dict(pivots_first=lines[0] == "Pivots", prs=prs, dashboards=dashboard_fields(section("Dashboards")))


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
        if argv[1:] == ["--dashboards"]:
            dashboards()
        elif len(argv) in (3, 4) and argv[1] == "--saved":
            url = argv[2] if len(argv) == 4 else subprocess.check_output(
                ["bash", "-p", Path(__file__).with_name("report-url.bash")], text=True
            )
            saved(url, argv[-1])
        elif len(argv) == 2 and not argv[1].startswith("-"):
            read(argv[1])
        else:
            print("usage: read-report.py URL | --dashboards | --saved [URL] VERSION", file=sys.stderr)
            return 2
    except subprocess.CalledProcessError:
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as err:
        print(f"read-report: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

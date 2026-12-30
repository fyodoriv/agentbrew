#!/usr/bin/env python3
"""The S20 publication reader: check the daily report receipt against the page version.

A script cannot read the private report page itself. The claude.ai artifact link
serves only a JavaScript shell; the page content loads in a signed-in browser.
So this reader checks the coordinator's publish receipt against a second record:
the save's version id and fields extracted from the reopened page text.

  read-report.py --dashboards
      Run it before each save. Prints the page's Dashboards block: a read time,
      then numbers, yes, no or unknown only, plus the rule names of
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
from contextlib import closing
import datetime
import fcntl
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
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
    ("stale_finished_chats", "Resident workers done for over 24 h"),
    ("tokens_per_merged_pr", "Tokens per merged PR (7 days)"),
)
VIEWERS = {1: "yes", 0: "no"}
# AgentsView v0.52.0 internal/secrets/rules.go, definite rules and shipped
# v7 full and inline scan stamps. Review both when the scanner changes.
RULES = frozenset((
    "aws-access-key", "anthropic-key", "openai-key", "gitlab-pat", "npm-token",
    "pypi-token", "huggingface-token", "sendgrid-key", "github-pat", "slack-token",
    "stripe-secret", "google-api-key", "private-key-block",
))
SECRET_AGENTS = frozenset(("claude", "codex", "opencode", "aider", "cursor", "gemini", "pi"))
SCAN_STAMPS = (
    "bd4c273e0d48a52d630b8c3c270b5444891b447cd47d31ae979935e5c0810a93",
    "e4715ff25317b20625ffe3e81eac4181eb48ac9361eb007753966863e900bb14",
)
SOURCE = "(?:" + "|".join(map(re.escape, sorted(RULES))) + "|other) [0-9]{1,9}"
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


def quiet(command, timeout=None, env=None):
    """Run one reader. Its output can hold private text, so callers keep only numbers."""
    try:
        return subprocess.run(command, env=env, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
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


def usage_gaps(data_dir):
    """The open gap count and each row's value, from usage-gaps.sh (story S27)."""
    script = os.getenv("REVAMP_GAPS_SCRIPT") or str(Path(__file__).with_name("usage-gaps.sh"))
    # Pass the same absolute directory even to CLI versions that prefer the newer name.
    env = {**os.environ, "AGENT_VIEWER_DATA_DIR": str(data_dir), "AGENTSVIEW_DATA_DIR": str(data_dir)}
    result = quiet(["bash", script], timeout=600, env=env)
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


def viewer_dir():
    home = Path(os.getenv("REVAMP_HOME") or Path.home())
    override = os.getenv("AGENT_VIEWER_DATA_DIR") or os.getenv("AGENTSVIEW_DATA_DIR")
    return Path(override or home / ".agentsview").resolve()


def triage_path():
    return receipt_path().with_name("secret-triage.json")


def read_triage(path):
    if not path.exists():
        return {}
    marks = json.loads(path.read_text())
    if not isinstance(marks, dict) or any(
        not re.fullmatch(r"[0-9a-f]{64}", key) or value not in ("seen", "false")
        for key, value in marks.items()
    ):
        raise ValueError("invalid local review state")
    return marks


def review_key(archive, coords, stamp, revision):
    # These are finding coordinates, not a hash of a credential. Bind marks
    # to the archive, scan rules and transcript revision.
    return hashlib.sha256(json.dumps([str(archive), *coords, stamp, revision]).encode()).hexdigest()


def group_id(keys):
    return hashlib.sha256(json.dumps(sorted(keys)).encode()).hexdigest()


def redacted_pages(data_dir, since):
    env = {**os.environ, "AGENT_VIEWER_DATA_DIR": str(data_dir), "AGENTSVIEW_DATA_DIR": str(data_dir)}
    cursor = 0
    while True:
        result = subprocess.run(
            ["agentsview", "secrets", "list", "--json", "--limit", "500", "--date-from", since,
             "--cursor", str(cursor)],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, check=True, timeout=20,
        )
        page = json.loads(result.stdout)
        findings = page["findings"]
        if findings is not None and not isinstance(findings, list):
            raise ValueError("invalid finding page")
        for finding in findings or ():
            # Keep coordinates only. No masked matches, spans, paths or excerpts.
            coords = tuple(finding.get(field) for field in (
                "session_id", "rule_name", "location_kind", "message_ordinal",
                "call_index", "event_index", "match_index",
            ))
            yield coords, finding.get("rules_version")
        next_cursor = page.get("next_cursor", 0)
        if next_cursor == 0:
            return
        if type(next_cursor) is not int or next_cursor <= cursor:
            raise ValueError("invalid finding cursor")
        cursor = next_cursor


def open_secret_findings(data_dir, now, marks):
    archive = data_dir / "sessions.db"
    since = (now - datetime.timedelta(days=FINDING_DAYS)).strftime("%Y-%m-%d")
    open_findings = {}
    with closing(sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True, timeout=20)) as db:
        db.execute("BEGIN")
        fresh, volume = db.execute("""
            SELECT julianday('now') - julianday(max(started_at)) <= 1,
                   count(CASE WHEN started_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-28 days') THEN 1 END)
            FROM sessions
        """).fetchone()
        if not fresh:
            raise ValueError("stale viewer archive")
        for coords, listed_stamp in redacted_pages(data_dir, since):
            row = db.execute("""
                SELECT date(coalesce(nullif(s.started_at, ''), s.created_at)), s.agent,
                       f.rules_version, s.transcript_revision
                FROM sessions s JOIN secret_findings f ON f.session_id = s.id
                WHERE s.deleted_at IS NULL AND f.confidence = 'definite' AND f.session_id = ?
                  AND f.rule_name = ? AND f.location_kind = ? AND f.message_ordinal = ?
                  AND f.call_index IS ? AND f.event_index IS ? AND f.match_index = ?
                  AND (? IS NULL OR f.rules_version = ?)
            """, (*coords, listed_stamp, listed_stamp)).fetchone()
            if row is None:
                raise ValueError("finding changed while reading")
            day, agent, stamp, revision = row
            date = datetime.date.fromisoformat(day)
            key = review_key(archive, coords, stamp, revision)
            if marks.get(key) != "false":
                open_findings[key] = (coords[1] if coords[1] in RULES else "other",
                                      agent if agent in SECRET_AGENTS else "other", date)
    return open_findings, volume


def secret_reminder(count):
    noun = "secret" if count == 1 else "secrets"
    return (f"{count} possible {noun} in chat history. Replace the credential, then mark it as seen. "
            "Mark a confirmed false match as false. Run python3 revamp/read-report.py --secret-review for the steps.")


def secrets_command(args):
    path = triage_path()
    now = datetime.datetime.now(datetime.timezone.utc)
    try:
        if args[0] == "--secret-mark":
            action, rule, agent, day, reviewed = args[1:]
            date = datetime.date.fromisoformat(day)
            if "other" in (rule, agent):
                print("Groups labeled other cannot be marked by this command.", file=sys.stderr)
                return 1
            if (action not in ("seen", "false") or rule not in RULES or agent not in SECRET_AGENTS
                    or not re.fullmatch(r"[0-9a-f]{64}", reviewed)):
                raise ValueError("invalid review")
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with path.with_suffix(".lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                marks = read_triage(path)
                findings, _ = open_secret_findings(viewer_dir(), now, marks)
                keys = [key for key, group in findings.items() if group == (rule, agent, date)]
                if not keys or group_id(keys) != reviewed:
                    print("Finding group changed. Run --secret-review again before marking.", file=sys.stderr)
                    return 1
                marks.update(dict.fromkeys(keys, action))
                with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
                    json.dump(marks, out)
                os.replace(out.name, path)
            print(f"Marked {len(keys)} findings as {action}.")
        else:
            marks = read_triage(path)
            findings, volume = open_secret_findings(viewer_dir(), now, marks)
            if args[0] == "--secret-gap":
                print(len(findings), volume)
            else:
                print(secret_reminder(len(findings)) if findings else "0 possible secrets in chat history.")
                groups = collections.defaultdict(list)
                for key, group in findings.items():
                    groups[group].append(key)
                for (rule, agent, date), keys in sorted(groups.items()):
                    seen = sum(marks.get(key) == "seen" for key in keys)
                    print(f"{rule} from {agent}, {date}, {(now.date() - date).days} days old, {seen} of {len(keys)} seen.")
                    if "other" in (rule, agent):
                        print("Groups labeled other cannot be marked by this command.")
                    else:
                        print(f"Group ID {group_id(keys)}")
                if findings:
                    print("For a reviewed group, run python3 revamp/read-report.py "
                          "--secret-mark seen|false RULE AGENT DATE GROUP_ID. Use the ID shown in your review.")
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError, sqlite3.Error):
        print("Secret findings unavailable. Check the local viewer, then retry.", file=sys.stderr)
        return 1
    return 0


def scanned_findings(since, archive):
    """Check coverage and read only finding coordinates in one archive snapshot."""
    # Match the scanner's date fallback and exclusion of empty or deleted sessions.
    window = """
        s.deleted_at IS NULL AND s.message_count > 0
        AND date(coalesce(nullif(s.started_at, ''), s.created_at)) >= ?
    """
    with closing(sqlite3.connect(archive.as_uri() + "?mode=ro", uri=True, timeout=20)) as db:
        db.execute("BEGIN")
        complete, = db.execute(f"""
            SELECT min(coalesce(s.secrets_rules_version, '') IN (?, ?))
            FROM sessions s WHERE {window}
        """, (*SCAN_STAMPS, since)).fetchone()
        if not complete:
            return None
        current = {}
        marks = read_triage(triage_path())
        for row in db.execute(f"""
            SELECT f.session_id, f.rule_name, f.location_kind, f.message_ordinal,
                   f.call_index, f.event_index, f.match_index, f.rules_version,
                   s.secrets_rules_version, s.transcript_revision
            FROM secret_findings f JOIN sessions s ON s.id = f.session_id
            WHERE {window} AND f.confidence = 'definite'
        """, (since,)):
            if row[7] != row[8]:
                return None
            if marks.get(review_key(archive, row[:7], row[7], row[9])) == "false":
                continue
            digest = hashlib.sha256(json.dumps(row[:7]).encode()).hexdigest()
            current[digest] = row[1] if row[1] in RULES else "other"
        return current


def new_secret_findings(now, archive):
    """Return unknown without touching first-seen data when coverage is uncertain."""
    since = (now - datetime.timedelta(days=FINDING_DAYS)).strftime("%Y-%m-%d")
    path = receipt_path().with_name("secret-findings-seen.json")
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # A stable sibling lock survives replacement of the report's state file.
        with path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            current = scanned_findings(since, archive)
            if current is None:
                return None
            return update_first_seen(path, current, now)
    except (sqlite3.Error, OSError, ValueError, TypeError, AttributeError):
        return None


def update_first_seen(path, current, now):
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


PLAN_REASONS = (
    "Project counts unavailable.",
    "Project not known for more than 10% of tokens.",
    "Project counts disagree with the weekly total.",
)


def weekly_tokens():
    result = quiet(["node", str(Path(__file__).with_name("token-usage.mjs")), "--json"], timeout=130)
    if result.returncode:
        return None
    try:
        week = json.loads(result.stdout)[0]
        value = week["tokensPerPR"]
        reason = week.get("planReason")
        suffix = f" {reason}" if reason in PLAN_REASONS else ""
        if week["warnings"] == [] and type(value) in (int, float) and 0 <= value < 10**16:
            total = math.ceil(value)
            if "planTokensPerPR" not in week:
                return total
            plan, share, missing = (week.get(k) for k in ("planTokensPerPR", "otherShare", "notKnownTokens"))
            plan = math.ceil(plan) if type(plan) in (int, float) and 0 <= plan <= total else "unknown"
            share = f"{share:.1%}" if type(share) in (int, float) and 0 <= share <= 1 else "unknown"
            missing = missing if type(missing) is int and 0 <= missing < 10**17 else "unknown"
            return f"{total} (plan {plan}, other {share}, not known {missing}){suffix}"
        if suffix:
            return f"unknown{suffix}"
    except (ValueError, KeyError, IndexError, TypeError):
        return None
    return None


def dashboards():
    send_overdue_numbers()
    viewers = {0: 1, 1: 0}.get(quiet(["dotfiles-mac-dashboard", "check"], timeout=60).returncode)
    # Resolve before usage-gaps.sh changes directory so relative overrides agree.
    data_dir = viewer_dir()
    total, values = usage_gaps(data_dir)
    now = datetime.datetime.now(datetime.timezone.utc)
    # G12 cannot be read from a stale archive; a count from it would read low.
    count, sources = (new_secret_findings(now, data_dir / "sessions.db") if "G12" in values else None) or (None, "")
    block = dict(
        viewers_answer=viewers,
        # usage-gaps.sh counts an unreadable row as open, so a silent source would raise the total.
        open_gaps=total if viewers == 1 and "G12" in values else None,
        new_secret_findings=count,
        stale_finished_chats=values.get("G14"),
        tokens_per_merged_pr=weekly_tokens(),
    )
    if count is None:
        print("read-report: new secret findings are unknown; check the archive and retry --dashboards", file=sys.stderr)
    if values.get("G12", 0) > 0:
        print(secret_reminder(values["G12"]), file=sys.stderr)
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
            for reason in PLAN_REASONS:
                if row.endswith(" " + reason):
                    row = row[:-(len(reason) + 1)]
                    break
            detail = re.fullmatch(
                r"(.+?: [0-9]{1,17}) \(plan ([0-9]{1,17}|unknown), "
                r"other ([0-9]{1,2}\.[0-9]%|100\.0%|unknown), not known ([0-9]{1,17}|unknown)\)", row)
            if detail:
                row, plan, share, missing = detail.groups()
                block["plan_tokens_per_merged_pr"] = None if plan == "unknown" else int(plan)
                block["other_percent"] = None if share == "unknown" else float(share[:-1])
                block["not_known_tokens"] = None if missing == "unknown" else int(missing)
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
        if argv[1:] in (["--secret-review"], ["--secret-gap"]) or argv[1:2] == ["--secret-mark"]:
            return secrets_command(argv[1:])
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

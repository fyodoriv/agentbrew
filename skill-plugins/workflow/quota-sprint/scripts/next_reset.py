"""Read public Codex reset estimates. Only a local meter can confirm a reset."""

import argparse
import datetime as dt
import email.utils
import fcntl
import http.client
import json
import math
import os
import re
import signal
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

PACIFIC = ZoneInfo("America/Los_Angeles")
DAY = 86400
AGE = 6 * 3600
REPORT_GRACE = 3 * 3600
LIMIT = 256 * 1024
BASE = "https://codex-resets.com/api/v1/"


def path():
    return Path.home() / ".local/state/agentbrew/quota-sprint/next-reset.json"


def epoch(value):
    # Python 3.9 reads only three or six fraction digits.
    value = re.sub(r"\.(\d+)", lambda m: "." + m[1][:6].ljust(6, "0"), value)
    stamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("missing time zone")
    return int(stamp.timestamp())


def local(stamp):
    return dt.datetime.fromtimestamp(stamp).astimezone()


def pacific_day(stamp):
    return dt.datetime.fromtimestamp(stamp, PACIFIC).date()


def clean(text, limit):
    if not isinstance(text, str):
        raise TypeError("expected text")
    result = " ".join("".join(c if c.isprintable() else " " for c in text).split())
    if not result:
        raise ValueError("empty text")
    return result[:limit]


def parse(status, history, now):
    data = status["data"]
    event = data["scheduled_reset"]
    watch = data["active_watch"]
    if event is None:
        if watch is None or epoch(watch["expires_at"]) <= now:
            return {"state": "none"}
        event = watch
        result = {"state": "hint", "expires": epoch(watch["expires_at"])}
        stamp = epoch(watch["observed_at"])
    else:
        kind = event["reset_type"]
        if kind not in ("regular", "banked") or event["status"] != "scheduled":
            raise ValueError("unrecognized schedule")
        stamp = epoch(event["announced_at"])
        result = {"state": "announced", "reset_type": kind}
        if event["scheduled_for"] is not None:
            end = epoch(event["scheduled_for"])
            # The feed marks the end of a Pacific day, not a reset hour.
            day = dt.datetime.fromtimestamp(end - 1, PACIFIC).date()
            result.update(day=str(day), scheduled_for=end)
            if kind == "regular":
                recent = sorted(
                    (
                        epoch(r["announced_at"])
                        for r in history["data"]
                        if r["reset_type"] == "regular"
                    ),
                    reverse=True,
                )[:5]
                if not recent:
                    raise ValueError("missing regular history")
                clock = min(
                    dt.datetime.fromtimestamp(t, PACIFIC).time() for t in recent
                )
                ready = int(dt.datetime.combine(day, clock, PACIFIC).timestamp())
                if ready >= stamp:
                    result["ready"] = ready
    source = event["source"]
    url = clean(source["url"], 512)
    if urlsplit(url).scheme != "https" or not urlsplit(url).hostname or " " in url:
        raise ValueError("invalid source")
    return dict(
        result,
        announced_at=stamp,
        text=clean(event["text"], 400),
        author=clean(source["author"], 80),
        url=url,
    )


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def retry_after(value, now):
    if value.isdigit():
        seconds = value.lstrip("0") or "0"
        return now + (DAY if len(seconds) > 5 else min(int(seconds), DAY))
    return min(now + DAY, int(email.utils.parsedate_to_datetime(value).timestamp()))


def fetch(cache, now):
    opener = urllib.request.build_opener(NoRedirect())
    headers = {"Accept": "application/json"}
    if cache.get("etag"):
        headers["If-None-Match"] = cache["etag"]

    def get(endpoint, headers):
        request = urllib.request.Request(BASE + endpoint, headers=headers)
        request.add_header("User-Agent", "reset-check/1")
        with opener.open(request, timeout=5) as response:
            body = response.read(LIMIT + 1)
            if len(body) > LIMIT:
                raise ValueError("oversized response")
            return json.loads(body), response.headers.get("ETag")

    try:
        status, tag = get("status", headers)
        event = status["data"]["scheduled_reset"]
        history = None
        if event and event["reset_type"] == "regular" and event["scheduled_for"]:
            history, _ = get("resets", {})
        answer = parse(status, history, now)
        cache.update(answer=answer, etag=tag, checked=now)
    except urllib.error.HTTPError as error:
        if (
            error.code == 304
            and error.url == BASE + "status"
            and cache.get("etag")
            and cache.get("answer")
        ):
            cache["checked"] = now
            return
        if error.headers and error.headers.get("Retry-After"):
            cache["retry"] = retry_after(error.headers["Retry-After"], now)
        raise


def timeout(*_):
    raise TimeoutError()


def refresh(cache, now):
    cache["attempt"] = now
    cache.pop("retry", None)
    timed = threading.current_thread() is threading.main_thread()
    if timed:
        previous = signal.signal(signal.SIGALRM, timeout)
        signal.alarm(5)
    try:
        fetch(cache, now)
        cache.pop("failed", None)
        cache.pop("error", None)
        cache.pop("retry", None)
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        IndexError,
        OverflowError,
        RecursionError,
        http.client.HTTPException,
    ) as exc:
        if isinstance(exc, urllib.error.HTTPError):
            cache["error"] = f"HTTP {exc.code}"
        elif isinstance(exc, (OSError, http.client.HTTPException)):
            cache["error"] = "no network"
        else:
            cache["error"] = "wrong format"
        cache.setdefault("retry", now + 300)
    finally:
        if timed:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)


def observe(cache, rows, now):
    row = next((r for r in rows if r["window"] == "weekly"), None)
    if not row or row.get("reason") or row.get("used") is None or not row.get("reset"):
        return
    stamp = row.get("stamp")
    old = cache.get("window")
    if not stamp or not 0 <= now - stamp <= 900 or old and stamp < old["stamp"]:
        return
    if old and (row["reset"] > old["reset"] + 3600 or old["used"] - row["used"] > 5):
        # A percentage drop alone can leave the previous window end in the meter.
        start = row["reset"] - 7 * DAY
        at = start if old["stamp"] <= start < stamp else stamp
        cache.setdefault("events", []).append(
            {
                "at": at,
                "weekly": at >= old["reset"] - 300,
                "used": old["used"],
                "read_at": old["stamp"],
                "age": at - old["stamp"],
            }
        )
    cache["window"] = {k: row[k] for k in ("stamp", "reset", "used")}


def describe(cache, now):
    answer = cache.get("answer", {}).copy()
    if not answer or not 0 <= now - cache.get("checked", 0) < DAY:
        cause = "answer expired" if answer else "no cached answer"
        answer = {"state": "unknown", "error": cause}
    elif min(answer.get(k, now + 1) for k in ("expires", "scheduled_for")) <= now:
        answer = {"state": "none"}
    if cache.get("error"):
        answer["error"] = cache["error"]
    if "error" in answer:
        answer["retry"] = max(now, cache.get("retry", now))
    window = cache.get("window", {})
    if not 0 <= now - window.get("stamp", 0) <= 900:
        window = {}
    used = window.get("used")
    weekly = window.get("reset")
    answer.update(used=used, weekly=weekly, target=weekly, per_hour=None)
    if answer["state"] == "announced" and answer["reset_type"] == "regular":
        ready = answer.get("ready")
        if any(
            not e.get("weekly") and e["at"] >= answer["announced_at"]
            for e in cache.get("events", [])
        ):
            answer.update(state="none", confirmed=True)
        elif ready and now >= ready + AGE:
            answer["fallback"] = True
        elif ready and weekly:
            answer["target"] = min(ready, weekly)
    if used is not None and answer["target"] > now:
        answer["per_hour"] = round(
            max(0, 95 - used) * 3600 / (answer["target"] - now), 2
        )
    return answer


def line(answer):
    if answer["state"] != "announced":
        return ""
    if answer.get("fallback"):
        return "Codex reset unconfirmed after six hours. Use the weekly date."
    if answer["reset_type"] == "banked":
        return "Codex banked credit announced. Keep the weekly date. Never redeem it."
    if not answer.get("ready"):
        if answer.get("day"):
            return f"Codex reset announced for {answer['day']} Pacific time. Hour unknown. Keep the weekly date."
        return "Codex reset announced without a date. Keep the weekly date."
    ready = local(answer["ready"]).strftime("%Y-%m-%d %H:%M %Z")
    return f"Codex reset announced. Be ready {ready} (estimated from recent resets)."


def valid_cache(cache):
    if not isinstance(cache, dict) or not isinstance(cache.get("looks"), list):
        return False
    if any(type(t) is not int for t in cache["looks"]):
        return False
    for key in ("checked", "attempt", "retry", "finished_ns"):
        if key in cache and type(cache[key]) is not int:
            return False
    answer = cache.get("answer", {})
    if not isinstance(answer, dict) or not isinstance(cache.get("window", {}), dict):
        return False
    if answer and answer.get("state") not in ("none", "hint", "announced"):
        return False
    if answer.get("state") == "announced" and (
        answer.get("reset_type") not in ("regular", "banked")
        or type(answer.get("announced_at")) is not int
    ):
        return False
    if any(
        type(answer[k]) is not int
        for k in ("ready", "expires", "scheduled_for")
        if k in answer
    ):
        return False
    window = cache.get("window")
    if window is not None and any(
        type(window.get(k)) not in (int, float) for k in ("stamp", "reset", "used")
    ):
        return False
    events = cache.get("events", [])
    notices = cache.get("notices", {})
    return (
        isinstance(events, list)
        and all(
            isinstance(e, dict)
            and type(e.get("at")) is int
            and type(e.get("used")) in (float, int)
            for e in events
        )
        and isinstance(notices, dict)
        and all(
            k.isdigit()
            and isinstance(v, dict)
            and type(v.get("seen")) is int
            and type(v.get("ready")) is int
            for k, v in notices.items()
        )
    )


def load(file):
    try:
        cache = json.loads(file.read_text())
        if valid_cache(cache):
            if "retry" in cache:
                cache["retry"] = min(
                    cache["retry"], cache.get("attempt", int(time.time())) + DAY
                )
            return cache
    except (OSError, ValueError, RecursionError):
        pass
    return {"looks": []}


def save(file, cache):
    with tempfile.NamedTemporaryFile(dir=file.parent, mode="w", delete=False) as tmp:
        json.dump(cache, tmp)
    os.replace(tmp.name, file)


def check(rows, now, age=None, force=False, dry=False):
    file = path()
    if not dry:
        try:
            return update(file, rows, now, age, force)
        except OSError:
            pass
    cache = load(file)
    observe(cache, rows, now)
    if not dry:
        cache.update(
            error="no write access to the state folder",
            retry=max(now, cache.get("retry", 0)),
        )
    return describe(cache, now)


def update(file, rows, now, age, force):
    started = time.time_ns()
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with file.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        cache = load(file)
        observe(cache, rows, now)
        if age is not None:
            elapsed = now - cache.get("attempt", 0)
            due = (
                force
                or cache.get("error")
                or cache.get("failed")
                or elapsed >= min(age, DAY)
            )
            if (
                due
                and now >= cache.get("retry", 0)
                and started > cache.get("finished_ns", 0)
            ):
                refresh(cache, now)
                cache["finished_ns"] = time.time_ns()
                if not cache.get("error"):
                    cache["looks"].append(now)
        answer = describe(cache, now)
        announced = answer["state"] == "announced"
        if announced and answer["reset_type"] == "regular" and answer.get("day"):
            # A late announcement has no ready hour. Use the end of its day.
            ready = answer.get("ready") or answer["scheduled_for"] - 1
            notice = cache.setdefault("notices", {}).setdefault(
                str(answer["announced_at"]), {"seen": now}
            )
            notice["ready"] = ready
        cutoff = now - 30 * DAY
        cache["looks"] = [t for t in cache["looks"] if t >= cutoff]
        cache["events"] = [e for e in cache.get("events", []) if e["at"] >= cutoff]
        cache["notices"] = {
            k: v for k, v in cache.get("notices", {}).items() if v["seen"] >= cutoff
        }
        cache["line"] = line(answer)
        save(file, cache)
        return answer


def report(cache, now):
    today = local(now).date()
    first = today - dt.timedelta(days=13)
    days = sorted(
        {
            str(local(t).date())
            for t in cache["looks"]
            if first <= local(t).date() <= today
        }
    )
    print(f"Looks: {len(days)}/14 days (local time)", *days)
    notices = cache.get("notices", {}).copy()
    for event in cache.get("events", []):
        at = event["at"]
        age = (
            f"read {event['age'] / 3600:.1f} h before"
            if "age" in event
            else "reading age unknown"
        )
        if event.get("weekly"):
            if local(at).date() >= first:
                print(f"{local(at).isoformat()} weekly: {event['used']}% ({age})")
            continue
        # Try the reset day first. Only cross midnight within the grace period.
        day = pacific_day(at)
        earlier = pacific_day(at - REPORT_GRACE)
        candidates = (day,) if day == earlier else (day, earlier)
        match = next(
            (
                k
                for candidate in candidates
                for k, v in notices.items()
                if v["seen"] <= at and pacific_day(v["ready"]) == candidate
            ),
            None,
        )
        if match:
            seen = notices.pop(match)["seen"]
        if local(at).date() >= first:
            lead = (
                f"announced {(at - int(match)) / 3600:.1f}h ahead, seen {(at - seen) / 3600:.1f}h ahead"
                if match
                else "no matching announcement"
            )
            print(
                f"{local(at).isoformat()} used before reset: {event['used']}% ({age}) ({lead})"
            )
    for v in notices.values():
        if first <= local(v["ready"]).date() <= today and v["ready"] + AGE <= now:
            print(f"{local(v['ready']).isoformat()} unconfirmed announcement")


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(64, message + "\n")


def main():
    parser = Parser(allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--json", action="store_true")
    mode.add_argument(
        "--line", action="store_true", help="read only the cached announcement"
    )
    mode.add_argument("--report", action="store_true")
    parser.add_argument("--refresh", action="store_true")
    parser.add_argument("--max-age", type=float, default=6, metavar="HOURS")
    args = parser.parse_args()
    if not math.isfinite(args.max_age) or args.max_age < 0:
        parser.error("expected a nonnegative age")
    now = int(time.time())
    if args.report:
        report(load(path()), now)
        return 0
    if args.line and not args.refresh:
        answer = describe(load(path()), now)
    else:
        # hook_python runs in isolated mode. Load only the adjacent reader.
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import usage

        accounts = usage.orca_accounts()
        now = int(time.time())
        rows = usage.read("codex", accounts, now)
        answer = check(rows, now, args.max_age * 3600, args.refresh)
    if args.line:
        if line(answer):
            print(line(answer))
    elif args.json:
        if "text" in answer:
            answer["feed_data"] = {k: answer.pop(k) for k in ("text", "author", "url")}
        print(json.dumps(answer))
    else:
        print(answer["state"], line(answer))
        if answer.get("error"):
            when = local(answer["retry"]).isoformat()
            print(f"{answer['error']}. Next try on the first look at or after {when}.")
        if answer["state"] == "unknown" and not answer.get("weekly"):
            print("Use the weekly date. Account window unavailable.")
        if "text" in answer:
            print(
                f'Feed data: "{answer["text"]}" — {answer["author"]}, '
                f"{local(answer['announced_at']).isoformat()} {answer['url']}"
            )
        if answer.get("weekly"):
            print(
                f"Used {answer['used']}%. Weekly fallback {local(answer['weekly']).isoformat()}."
            )
            if answer["per_hour"] is not None:
                print(f"{answer['per_hour']} percentage points/hour to 95%.")
    return 3 if answer["state"] == "unknown" else 0


if __name__ == "__main__":
    sys.exit(main())

"""Subscription windows. Persist only allowlisted numerical telemetry."""

import calendar
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import subprocess

UTC = dt.timezone.utc
WINDOWS = {
    "codex": ("5-hour", "weekly"),
    "claude": ("5-hour", "weekly"),
    "kimi": ("5-hour", "monthly"),
}


def window(host, name, source, used=None, reset=None, stamp=None, reason=None):
    valid = (
        type(used) in (float, int)
        and math.isfinite(used)
        and 0 <= used <= 100
        and type(reset) is int
        and 0 < reset < 10**11
    )
    return dict(
        host=host,
        window=name,
        source=source,
        used=used if valid else None,
        reset=reset if valid else None,
        stamp=stamp,
        reason=reason or (None if valid else "unknown window"),
    )


def codex():
    root = Path(
        os.environ.get(
            "CODEX_SESSIONS",
            Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")) / "sessions",
        )
    )
    latest = {}
    for day in sorted(root.glob("????/??/??"), reverse=True)[:7]:
        for path in sorted(
            day.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True
        )[:32]:
            with path.open("rb") as stream:
                stream.seek(max(0, path.stat().st_size - 524288))
                for line in stream:
                    if b'"rate_limits"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                        limits = event.get("payload", {}).get(
                            "rate_limits"
                        ) or event.get("rate_limits")
                        if not isinstance(limits, dict) or limits.get(
                            "limit_id"
                        ) not in (None, "codex"):
                            continue
                        stamp = int(
                            dt.datetime.fromisoformat(
                                event["timestamp"].replace("Z", "+00:00")
                            ).timestamp()
                        )
                        if stamp <= latest.get("stamp", 0):
                            continue
                        credits = limits.get("credits") or {}
                        paid = (
                            credits.get("has_credits")
                            or credits.get("unlimited")
                            or limits.get("overage")
                        )
                        latest = {"stamp": stamp}
                        if (
                            limits.get("plan_type") == "pro"
                            and limits.get("secondary") is None
                            and (limits.get("primary") or {}).get("window_minutes")
                            == 10080
                        ):
                            latest["weekly_only"] = True
                        for key in ("primary", "secondary"):
                            data = limits.get(key) or {}
                            name = {300: "5-hour", 10080: "weekly"}.get(
                                data.get("window_minutes")
                            )
                            if name:
                                latest[name] = window(
                                    "codex",
                                    name,
                                    "Codex session",
                                    data.get("used_percent"),
                                    data.get("resets_at"),
                                    stamp,
                                    "credits or overage" if paid else None,
                                )
                    except (AttributeError, TypeError, KeyError, ValueError):
                        continue
        if latest:
            break
    return [
        latest.get(n, window("codex", n, "Codex session"))
        for n in (("weekly",) if latest.get("weekly_only") else WINDOWS["codex"])
    ]


def parse_kimi(output, now):
    records = {}
    for line in output.splitlines():
        match = re.fullmatch(
            r"(5-hour|Weekly|Monthly): .*?(\d+(?:\.\d+)?)%(?:\)| quota left); resets (.+)",
            line,
        )
        if not match:
            continue
        name, left, date = match.groups()
        try:
            current = dt.datetime.fromtimestamp(now, UTC)
            dates = []
            for year in (current.year, current.year + 1):
                try:
                    candidate = dt.datetime.strptime(
                        f"{year} {date}", "%Y %a %b %d %H:%M UTC"
                    )
                except ValueError:
                    continue
                dates.append(candidate.replace(tzinfo=UTC))
            if not dates:
                continue
            end = min(dates, key=lambda d: abs((d - current).total_seconds()))
            if (
                end.strftime("%a") != date[:3]
                or abs(end.timestamp() - now) > 32 * 86400
            ):
                continue
            records[name.lower()] = window(
                "kimi",
                name.lower(),
                "kimi-usage",
                round(100 - float(left), 3),
                int(end.timestamp()),
                now,
            )
        except ValueError:
            continue
    names = list(WINDOWS["kimi"])
    if "Weekly: no weekly limit reported for this plan" not in output:
        names.append("weekly")
    rows = [records.get(n, window("kimi", n, "kimi-usage")) for n in names]
    if re.search(r"overage|extra (billing|credits)|pay.as.you.go", output, re.I):
        for row in rows:
            row["reason"] = "extra billing reported"
    return rows


def orca_accounts():
    try:
        result = subprocess.run(
            [os.environ.get("ORCA_CLI_COMMAND") or "orca", "account", "list", "--json"],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        data = json.loads(result.stdout)
        limits = data["result"]["rateLimits"] if data.get("ok") else None
        return limits if isinstance(limits, dict) else {}
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
        return {}


def account_rows(host, account, now):
    source = "Orca account"
    paid = (
        account.get("extraUsage") is not None
        or account.get("overage")
        or account.get("extraUsageEnabled")
    )
    stamp_ms = account.get("updatedAt")
    fresh = type(stamp_ms) is int and 0 <= now - stamp_ms // 1000 <= 900
    if paid:
        reason = "extra usage reported"
    elif account.get("status") != "ok" or not fresh or account.get("error"):
        return []
    else:
        reason = None
    rows = []
    for key, name in (
        ("weekly", "weekly"),
        ("session", "5-hour"),
        ("monthly", "monthly"),
        ("fableWeekly", "Fable weekly"),
    ):
        data = account.get(key)
        if data is None and key != "weekly":
            continue
        data = data if isinstance(data, dict) else {}
        reset_ms = data.get("resetsAt")
        reset = reset_ms // 1000 if type(reset_ms) is int else None
        rows.append(
            window(
                host,
                name,
                source,
                data.get("usedPercent"),
                reset,
                stamp_ms // 1000 if type(stamp_ms) is int else None,
                reason,
            )
        )
    return rows


def read(host, accounts, now):
    source = "kimi-usage" if host == "kimi" else "Orca account"
    try:
        if host == "kimi":
            result = subprocess.run(
                ["kimi-usage"], capture_output=True, text=True, timeout=35, check=True
            )
            return parse_kimi(result.stdout, now)
        rows = account_rows(host, accounts.get(host) or {}, now)
        if rows and (
            host == "claude"
            or any(
                r["used"] is not None or r["reason"] == "extra usage reported"
                for r in rows
            )
        ):
            return rows
        if host == "codex":
            return codex()
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return [
        window(host, n, source, reason="source unavailable or stale")
        for n in WINDOWS[host]
    ]


def duration(name, reset):
    if name != "monthly":
        return {"5-hour": 18000, "weekly": 604800}[name]
    end = dt.datetime.fromtimestamp(reset, UTC)
    prev = end.replace(day=1) - dt.timedelta(days=1)
    start = prev.replace(
        day=min(end.day, calendar.monthrange(prev.year, prev.month)[1])
    )
    return (end - start).total_seconds()


if __name__ == "__main__":
    import sys

    if sys.argv[1:] == ["weekly"]:
        row = codex()[-1]
        if row["used"] is None:
            sys.exit(
                "No weekly window in recent Codex log tails. Supply RESET_EPOCH to plan."
            )
        print(row["stamp"], row["reset"], row["used"], sep="\t")

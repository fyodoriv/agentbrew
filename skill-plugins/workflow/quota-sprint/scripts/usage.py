"""Subscription windows. Persist only allowlisted numerical telemetry."""

import calendar
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import subprocess
import time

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
            dates = [
                dt.datetime.strptime(f"{year} {date}", "%Y %a %b %d %H:%M UTC").replace(
                    tzinfo=UTC
                )
                for year in (current.year, current.year + 1)
            ]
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


def claude(data, stamp):
    limits = data.get("rate_limits") or {}
    result = []
    for key, name in zip(("five_hour", "seven_day"), WINDOWS["claude"]):
        item = limits.get(key) or {}
        result.append(
            window(
                "claude",
                name,
                "Claude status line",
                item.get("used_percentage"),
                item.get("resets_at"),
                stamp,
                "extra billing"
                if (
                    "spend_limit" in limits
                    or limits.get("overage")
                    or data.get("extra_usage")
                )
                else None,
            )
        )
    return result


def read(host, state, now):
    try:
        if host == "codex":
            return codex()
        if host == "kimi":
            result = subprocess.run(
                ["kimi-usage"], capture_output=True, text=True, timeout=35, check=True
            )
            return parse_kimi(result.stdout, now)
        return json.loads((state / "claude-windows.json").read_text())
    except (OSError, ValueError, subprocess.SubprocessError):
        return [
            window(
                host,
                n,
                {
                    "claude": "Claude status line",
                    "kimi": "kimi-usage",
                    "codex": "Codex session",
                }[host],
                reason="source unavailable",
            )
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
    elif sys.argv[1:] == ["capture-claude"]:
        import tempfile

        state = Path(
            os.environ.get(
                "SPRINT_DIR", Path.home() / ".local/state/agentbrew/quota-sprint"
            )
        )
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", dir=state, delete=False) as f:
            json.dump(claude(json.load(sys.stdin), int(time.time())), f)
        os.replace(f.name, state / "claude-windows.json")

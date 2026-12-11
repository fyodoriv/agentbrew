#!/usr/bin/env bash
set -euo pipefail
# Read recent log tails. Emit only the timestamp, reset epoch and weekly usage.
python3 -I - "${CODEX_SESSIONS:-${CODEX_HOME:-$HOME/.codex}/sessions}" <<'PY'
import datetime
import json
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
latest = None
for day in sorted(root.glob("????/??/??"), reverse=True)[:7]:
    paths = sorted(day.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in paths[:32]:
        with path.open("rb") as stream:
            stream.seek(max(0, path.stat().st_size - 524288))
            for line in stream:
                if b'"rate_limits"' not in line:
                    continue
                try:
                    event = json.loads(line)
                    limits = event.get("payload", {}).get("rate_limits") or event["rate_limits"]
                    for key in ("primary", "secondary"):
                        window = limits.get(key) or {}
                        if window.get("window_minutes") == 7 * 24 * 60:
                            stamp = datetime.datetime.fromisoformat(event["timestamp"].replace("Z", "+00:00"))
                            record = (int(stamp.timestamp()), int(window["resets_at"]), float(window["used_percent"]))
                            if 0 <= record[2] <= 100 and (latest is None or record > latest):
                                latest = record
                except (ValueError, KeyError, TypeError, UnicodeError):
                    continue
    if latest:
        break
if latest is None:
    sys.exit("No weekly window in recent Codex log tails. Supply RESET_EPOCH to plan.")
print(*latest, sep="\t")
PY

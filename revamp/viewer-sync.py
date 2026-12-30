"""Print daily AgentsView diagnostics without copying log text."""

from collections import defaultdict
import os
from pathlib import Path
import re
import sys


REASONS = {
    "subagent title changed": "title",
    "cost record": "cost",
    "late hook record": "hook",
    "session identity changed": "identity",
    "new PR link": "pr",
}
COLUMNS = (*REASONS.values(), "other", "max_seconds", "waits_gt5",
           "failed_syncs", "failed_calls", "exit69")
STAMP = re.compile(r"^([0-9]{4}/[0-9]{2}/[0-9]{2}) \d\d:\d\d:\d\d(?:\.\d+)? (.*)")
UNITS = {"h": 3600, "m": 60, "s": 1, "ms": .001, "µs": .000001, "ns": .000000001}


def seconds(value):
    return sum(float(n) * UNITS[unit] for n, unit in
               re.findall(r"(\d+(?:\.\d+)?)(ms|µs|ns|h|m|s)", value))


def count(row, message):
    if message.startswith("full parse "):
        reason = message.rpartition(": ")[2]
        row[REASONS.get(reason, "other")] += 1
    elif message.startswith("sync operation: "):
        fields = dict(part.split("=", 1) for part in message.split() if "=" in part)
        # Heartbeats repeat the accumulated wait for the same operation.
        if fields.get("state") != "finished":
            return
        elapsed = seconds(fields.get("elapsed", ""))
        row["max_seconds"] = max(row["max_seconds"], elapsed)
        row["waits_gt5"] += seconds(fields.get("lock_wait", "")) > 5
        row["failed_syncs"] += fields.get("error") == "true"
    elif message.startswith(("file sync: ", "sync: changed paths: ")):
        elapsed = seconds(message.split()[-1])
        row["max_seconds"] = max(row["max_seconds"], elapsed)
    elif message.startswith("db: ") and "(lock wait " in message:
        row["waits_gt5"] += seconds(message.rpartition("(lock wait ")[2]) > 5
    else:
        status = re.search(r"\bexit(?: status| code|_code)?[ =:]+([1-9]\d*)\b", message)
        if status or "cannot reach server" in message:
            row["failed_calls"] += 1
            if status and status[1] == "69":
                row["exit69"] += 1


def main(folder):
    days = defaultdict(lambda: defaultdict(int))
    for path in (folder / "debug.log.1", folder / "debug.log"):
        if not path.exists():
            continue
        with path.open(encoding="utf-8", errors="replace") as lines:
            for line in lines:
                match = STAMP.match(line)
                if match:
                    count(days[match[1].replace("/", "-")], match[2])
    if not days:
        sys.exit("No dated viewer records")
    print("day", *COLUMNS, sep="\t")
    for day, row in sorted(days.items()):
        print(day, *(f"{row[key]:.12g}" for key in COLUMNS), sep="\t")


if __name__ == "__main__":
    try:
        main(Path(sys.argv[1] if len(sys.argv) > 1 else
                  os.environ.get("AGENTSVIEW_DATA_DIR") or Path.home() / ".agentsview"))
    except OSError:
        sys.exit("Cannot read viewer logs")

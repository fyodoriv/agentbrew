#!/bin/bash
# One simulated hour of watching five quiet pull requests stays under the
# GitHub call budget of issue 909. The clock and `gh` are fake, so every
# call that leaves the watcher counts.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
python3 - "$here" <<'PY'
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
from unittest.mock import patch

watch = runpy.run_path(str(Path(sys.argv[1]) / "ci-watch-targets.py"))["watch"]
targets = [f"owner/repo#{n}" for n in range(1, 6)]
clock = [0.0]
calls = []
answer = json.dumps({"data": {f"r{i}": {"pullRequest": {
    "number": i + 1, "state": "OPEN", "headRefOid": "a" * 40, "body": "",
    "commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": "PENDING"}}}]},
}} for i in range(5)}}).encode()

def gh(argv, **_options):
    calls.append(argv)
    return subprocess.CompletedProcess(argv, 0, answer, b"")

def sleep(seconds):
    clock[0] += seconds

with patch.dict(os.environ, {"ALWAYS_ON_DIR": ""}), patch("time.sleep", sleep), \
        patch("time.monotonic", lambda: clock[0]), patch("subprocess.run", gh):
    # The shortest interval a caller can ask for gets the same quiet back-off.
    for interval in (1, 20):
        clock[0], calls[:] = 0.0, []
        assert watch(interval, 3600, targets) == 124
        assert 0 < len(calls) < 120, (interval, len(calls))
        for argv in calls:
            assert argv[:3] == ["gh", "api", "graphql"], argv
            assert argv[-1].count("repository(") == 5, argv[-1]
print("PASS five targets stay under 120 GitHub calls an hour")
PY

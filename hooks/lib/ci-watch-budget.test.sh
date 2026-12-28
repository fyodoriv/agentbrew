#!/bin/bash
# One simulated hour of watching five quiet pull requests stays under the
# GitHub call budget of issue 909. The clock and the reads are fake.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
python3 - "$here" <<'PY'
import os
from pathlib import Path
import runpy
import sys
from unittest.mock import patch

watch = runpy.run_path(str(Path(sys.argv[1]) / "ci-watch-targets.py"))["watch"]
targets = [f"owner/repo#{n}" for n in range(1, 6)]
clock = [0.0]
reads = []

def read(names, _timeout):
    reads.append(list(names))
    return {name: "OPEN" for name in names}, {}

def sleep(seconds):
    clock[0] += seconds

with patch.dict(os.environ, {"ALWAYS_ON_DIR": ""}), patch("time.sleep", sleep), \
        patch("time.monotonic", lambda: clock[0]), patch.dict(watch.__globals__, {"read": read}):
    # The shortest interval a caller can ask for gets the same quiet back-off.
    for interval in (1, 20):
        clock[0], reads[:] = 0.0, []
        assert watch(interval, 3600, targets) == 124
        assert 0 < len(reads) < 120, (interval, len(reads))
        assert all(names == targets for names in reads), reads[0]
print("PASS five targets stay under 120 reads an hour")
PY

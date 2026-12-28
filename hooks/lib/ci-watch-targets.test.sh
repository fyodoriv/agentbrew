#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
python3 - "$here" <<'PY'
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile

lib = Path(sys.argv[1])
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    gh = root / "gh"
    gh.write_text("""#!/usr/bin/env python3
import json
from pathlib import Path
import sys
log = Path(__file__).with_name("calls")
n = len(log.read_text().splitlines()) if log.exists() else 0
assert sys.argv[1:3] == ["api", "graphql"]
query = next(x for x in sys.argv if x.startswith("query="))
with log.open("a") as f:
    print(" ".join(query.split()), file=f)
if n in (0, 3):
    sys.exit("gh usage")
if n == 4:
    print('{"data": {"r0": null}}')
    sys.exit()
def pr(number, state, checks):
    return {"pullRequest": {"number": number, "state": state, "headRefOid": "a"*40,
        "body": "Replaced by #124" if state == "CLOSED" else "",
        "commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": checks}}}]}}}
print(json.dumps({"data": {
    "r0": pr(123, "CLOSED", "SUCCESS") if n == 1 else pr(124, "OPEN", "PENDING"),
    "r1": pr(9, "OPEN", "FAILURE" if n == 6 else "PENDING")}}))
""")
    gh.chmod(0o700)
    env = dict(os.environ, ALWAYS_ON_DIR=tmp, ALWAYS_ON_PROJECTS="sample",
               CLAUDE_SESSION_ID="sample", HOOK_REPORT_ONLY_FILE="/dev/null",
               PATH=tmp + os.pathsep + os.environ["PATH"])
    for name in ("BASH_ENV", "ENV", "ALWAYS_ON_STOP_GUARD"):
        env.pop(name, None)
    (root / "sample.project").write_text("sample")
    (root / "sample.watch").write_text(f"pid={os.getpid()}")

    def stop(targets, code):
        event = dict(session_id="sample", hook_event_name="Stop", stop_hook_active=False,
                     last_assistant_message="Watching: " + targets)
        result = subprocess.run(["bash", lib.parent / "checks/always-on-watch-stop.sh"],
                                env=env, input=json.dumps(event), text=True, capture_output=True, timeout=5)
        assert result.returncode == code, (targets, result.returncode, result.stderr)

    # A zsh scalar stays one argument. Also exercise that argv on hosts without zsh.
    command = ["bash", str(lib / "ci-watch-fail-fast.sh"), "--interval", "1",
               "--timeout", "20", "owner/repo 123", "other/project#9"]
    if shutil.which("zsh"):
        command = ["zsh", "-fc", 'pair="owner/repo 123"; exec "$@" $pair other/project#9',
                   "watch", *command[:-2]]
    with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as proc:
        try:
            assert select.select([proc.stdout], [], [], 10)[0]
            baseline = proc.stdout.readline()
            assert proc.poll() is None and "Baseline" in baseline, (proc.poll(), baseline)
            targets = "owner/repo#124, other/project#9"
            assert all(t in baseline for t in targets.split(", ")), baseline
            stop(targets, 0)
            stop(targets + ", earlier/notes#7", 2)
            out, errors = proc.communicate(timeout=16)
            assert proc.returncode == 1 and "other/project#9" in out and "FAILURE" in out, out
            assert errors.splitlines() == [
                "PR read failed. Retrying in 1s.",
                "PR read failed. Retrying in 1s.",
                "PR read failed. Retrying in 2s.",
            ], errors
            stop(targets, 2)
        finally:
            if proc.poll() is None:
                proc.kill()
    calls = (root / "calls").read_text().splitlines()
    assert len(calls) == 7, calls
    for i, query in enumerate(calls):
        assert query.count("repository(") == 2 and ("123" if i < 2 else "124") in query, query
print("PASS batch, replacement, retry, red check and session coverage")
PY

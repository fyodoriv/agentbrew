#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
python3 - "$here" <<'PY'
import json
import os
from pathlib import Path
import runpy
import select
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch

lib = Path(sys.argv[1])
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    fake = root / "fixture"
    (fake / "bin").mkdir(parents=True)
    gh = fake / "bin/gh"
    gh.write_text("""#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys
if os.environ.get("GH_PROBLEM"):
    sys.exit(os.environ["GH_PROBLEM"])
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
    # Model the endpoint wrapper even on hosts without dotfiles.
    endpoint = root / "dotfiles"
    (endpoint / "bin").mkdir(parents=True)
    (endpoint / "lib").mkdir()
    (endpoint / "lib/dotfiles-endpoint-paths.sh").write_text(
        'dotfiles_prepend_endpoint_tool_paths() { export PATH="$1:$PATH"; }\n')
    wrapper = endpoint / "bin/gh"
    wrapper.write_text('#!/bin/sh\ntouch "$HOME/wrapper-called"\nexit 3\n')
    wrapper.chmod(0o700)
    env = dict(os.environ, HOME=tmp, DOTFILES_DIR=str(endpoint), ALWAYS_ON_DIR=tmp, ALWAYS_ON_PROJECTS="sample",
               CLAUDE_CODE_SESSION_ID="sample", HOOK_REPORT_ONLY_FILE="/dev/null",
               PATH=os.pathsep.join((str(gh.parent), str(wrapper.parent), os.environ["PATH"])))
    # Pin both lookup paths before the watcher sources stdin-json.sh.
    env["DOTFILES_DIR"] = str(fake)
    for name in ("BASH_ENV", "ENV", "ALWAYS_ON_STOP_GUARD", "CLAUDE_SESSION_ID"):
        env.pop(name, None)
    (root / "sample.project").write_text("sample")
    transcript = root / "input.jsonl"

    def stop(targets, code, request=None):
        event = dict(session_id="sample", hook_event_name="Stop", stop_hook_active=False,
                     last_assistant_message="Watching: " + targets)
        if request:
            transcript.write_text(json.dumps({"type": "user", "message": {"content": request}}))
            event["transcript_path"] = str(transcript)
        result = subprocess.run(["bash", lib.parent / "checks/always-on-watch-stop.sh"],
                                env=env, input=json.dumps(event), text=True, capture_output=True, timeout=5)
        assert result.returncode == code, (targets, result.returncode, result.stderr)

    url = "https://github.com/owner/repo/pull/124"
    stop("the CI run", 0)
    stop(url, 2, "Keep watching.")
    stop(url, 0, "Stop watching.")
    for suffix, value in (("watch", f"pid={os.getpid()}"), ("wrapup", "done")):
        stamp = root / ("sample." + suffix)
        stamp.write_text(value)
        stop("earlier/notes#7", 0, "Keep watching.")
        stamp.unlink()

    watcher = lib / "ci-watch-fail-fast.sh"
    for message, reason in (("API rate limit exceeded", "rate limit"),
                            ("Could not resolve to a Repository", "repository"),
                            ("gh: Could not resolve to a PullRequest with the number of 123.", "missing"),
                            ("tls: failed to verify certificate", "TLS")):
        result = subprocess.run(["bash", watcher, "owner/repo#123"], env=dict(env, GH_PROBLEM=message),
                                text=True, capture_output=True, timeout=5)
        assert result.returncode == 3 and reason in result.stderr, result

    watch = runpy.run_path(str(lib / "ci-watch-targets.py"))["watch"]
    same = ({"owner/repo#123": "OPEN"}, {})
    changed = ({"owner/repo#123": "MERGED"}, {})
    with patch.dict(os.environ, {"ALWAYS_ON_DIR": ""}), patch("time.sleep") as sleep, \
            patch.dict(watch.__globals__, {"read": lambda *_: next(reads)}):
        reads = iter([same, same, same, same, changed])
        assert watch(20, 600, ["owner/repo#123"]) == 0
        assert [call[0][0] for call in sleep.call_args_list] == [20, 40, 80, 120]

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
            stop(targets, 0, "Keep watching.")
            stop(url, 0, "Keep watching.")
            stop(targets + ", https://github.com/earlier/notes/pull/7", 2)
            with patch.dict(os.environ, env, clear=True):
                try:
                    watch.__globals__["receipt"](["earlier/notes#7"])
                except ValueError as error:
                    assert "already" in str(error)
                else:
                    raise AssertionError("replaced an active receipt")
            stop(targets, 0, "Keep watching.")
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
    calls = (gh.parent / "calls").read_text().splitlines()
    assert not (root / "wrapper-called").exists()
    assert len(calls) == 7, calls
    for i, query in enumerate(calls):
        assert query.count("repository(") == 2 and ("123" if i < 2 else "124") in query, query
print("PASS batch, replacement, retry, red check and session coverage")
PY

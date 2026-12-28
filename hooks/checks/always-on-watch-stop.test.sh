#!/bin/bash
set -euo pipefail
# A report-only week for the hook would turn each expected block into exit 0.
export HOOK_REPORT_ONLY_FILE=/dev/null
here="${BASH_SOURCE[0]%/*}"
python3 - "$here/always-on-watch-stop.sh" <<'PY'
import json
import os
import re
from pathlib import Path
import runpy
import stat
import statistics
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch

hook = Path(sys.argv[1]).resolve()
marker = "SYNTHETIC_PRIVATE_WATCH_INPUT"
failure = "[hook always-on-watch-stop] This watcher session has no live watch. Verify the watch before ending this turn."
cases = [
    ("C01", 2, {}),
    ("C02", 0, {"watch": f"pid={os.getpid()}"}),
    ("C03", 2, {"watch": "pid=2147483647"}),
    ("C04", 0, {"watch": f"cron={marker}"}),
    ("C05", 2, {"watch": f"cron={marker}", "stamp_age": 120}),
    ("C06", 2, {"watch": f"cron={marker}", "stamp_age": -120}),
    ("C07", 0, {"wrapup": True}),
    ("C08", 0, {"request": "Please wrap up this turn."}),
    ("C09", 0, {"request": "Please stop this session now. Give me a summary."}),
    ("C10", 0, {"reentry": True}),
    ("C11", 0, {"disabled": True}),
    ("C12", 0, {"project": marker}),
    ("C13", 0, {"transcript_missing": True}),
    ("C14", 0, {"session": "../outside"}),
    ("C15", 0, {"symlink": True}),
    ("C16", 2, {"tool_imitation": True}),
    ("C17", 0, {"not_enrolled": True}),
    ("C18", 0, {"reentry_missing": True}),
    ("C19", 0, {"mixed_user_row": True}),
    ("C20", 0, {"request": ""}),
    ("C21", 2, {"request": "Do not wrap up. Continue watching."}),
    ("C22", 0, {"partial_row": True}),
    ("C25", 0, {"nonobject_row": True}),
    ("C26", 0, {"malformed_text": True}),
    ("C27", 2, {"config": True}),
    ("C28", 2, {"config": True, "folder": "example-project"}),
    ("C29", 0, {"config": True, "folder": "other"}),
    ("C30", 0, {"config": True, "watch": "cron=test", "stamp_age": 1800}),
    ("C31", 2, {"config": True, "watch": "cron=test", "stamp_age": 2160}),
    ("C32", 0, {"config": True, "override": True}),
    ("C33", 0, {"config": True, "unsafe": True}),
    ("C34", 2, {"config": True, "folder": "other", "detector": True}),
    ("C35", 0, {"config": True, "project": "other", "detector": True}),
    ("C36", 0, {"config": True, "folder": "example-project", "bad_detector": True}),
    ("C37", 2, {"config": True, "watch": "cron=test", "stamp_age": 120, "age": "60"}),
    ("C38", 0, {"config": True, "watch": "cron=test", "stamp_age": 120, "age": 60, "env_age": "300"}),
    ("C39", 0, {"config": True, "folder": "example-project", "env_enrollment": True, "age_only": True}),
    ("C40", 0, {"config": True, "folder": "example-project", "env_enrollment": True}),
    ("C41", 2, {"config": True, "folder": "other", "override": True}),
]


def snapshot(directory):
    result = {}
    for path in directory.iterdir():
        mode = path.lstat()
        value = os.readlink(path) if stat.S_ISLNK(mode.st_mode) else path.read_bytes()
        result[path.name] = (mode.st_mode, mode.st_mtime_ns, value)
    return result


def run_case(root, name, expected, options):
    case = root / name
    case.mkdir(mode=0o700)
    stamps = case / "stamps"
    stamps.mkdir(mode=0o700)
    (stamps / "session.project").write_text(options.get("project", "example-project"))
    if options.get("wrapup"):
        (stamps / "session.wrapup").write_text(marker)
    watch = stamps / "session.watch"
    if "watch" in options:
        watch.write_text(options["watch"])
        when = time.time() - options.get("stamp_age", 0)
        os.utime(watch, (when, when))
    if options.get("symlink"):
        watch.symlink_to(stamps / "session.project")

    transcript = case / "transcript.jsonl"
    if not options.get("transcript_missing"):
        message = options.get("request", f"Continue the watch. {marker}")
        rows = [{"type": "user", "message": {"content": message}}]
        if options.get("tool_imitation"):
            rows.append({"type": "user", "message": {"content": [{"type": "tool_result", "content": "wrap up"}]}})
        if options.get("mixed_user_row"):
            rows.append({"type": "user", "message": {"content": [
                {"type": "text", "text": "Stop now."},
                {"type": "tool_result", "content": "Continue"},
            ]}})
        if options.get("nonobject_row"):
            rows.append([])
        if options.get("malformed_text"):
            rows.append({"type": "user", "message": {"content": [
                {"type": "text", "text": "Keep watching."},
                {"type": "text", "text": 1},
            ]}})
        content = "\n".join(json.dumps(row) for row in rows) + "\n"
        transcript.write_text(content + ('{"type"' if options.get("partial_row") else ""))

    event = {"hook_event_name": "Stop", "session_id": options.get("session", "session"), "transcript_path": str(transcript)}
    if not options.get("reentry_missing"):
        event["stop_hook_active"] = options.get("reentry", False)
    environment = {
        "PATH": os.environ["PATH"],
        "HOME": str(case),
        "XDG_CACHE_HOME": str(case / "cache"),
        "HOOK_PYTHON": sys.executable,
        "ALWAYS_ON_CRON_MAX_AGE": "60",
    }
    if options.get("config"):
        del environment["ALWAYS_ON_CRON_MAX_AGE"]
        config = case / ".config/agentbrew/always-on-watch.json"
        config.parent.mkdir(parents=True)
        settings = {"ALWAYS_ON_DIR": str(stamps), "ALWAYS_ON_PROJECTS": "example-project"}
        if options.get("env_enrollment"):
            environment.update(settings)
        if options.get("age_only"):
            settings = {"ALWAYS_ON_CRON_MAX_AGE": 2100}
        if "folder" in options:
            (stamps / "session.project").unlink()
            folder = case / options["folder"]
            folder.mkdir()
            event["cwd"] = str(folder)
        if options.get("detector"):
            settings["ALWAYS_ON_PROJECT_COMMAND"] = [sys.executable, "-I", "-c",
                "import sys; assert sys.argv[1].endswith('/other'); print('example-project')"]
        if options.get("bad_detector"):
            settings["ALWAYS_ON_PROJECT_COMMAND"] = ["/bin/false"]
        if "age" in options:
            settings["ALWAYS_ON_CRON_MAX_AGE"] = options["age"]
        if "env_age" in options:
            environment["ALWAYS_ON_CRON_MAX_AGE"] = options["env_age"]
        config.write_text(json.dumps(settings))
        config.chmod(0o666 if options.get("unsafe") else 0o600)
        if options.get("override"):
            environment["ALWAYS_ON_PROJECTS"] = "other"
    elif not options.get("not_enrolled"):
        environment.update(ALWAYS_ON_DIR=str(stamps), ALWAYS_ON_PROJECTS="example-project, second-example")
    if options.get("disabled"):
        environment["ALWAYS_ON_STOP_GUARD"] = "off"

    before = snapshot(stamps)
    if name == "C17" and os.environ.get("WATCH_BASE_HOOK"):
        samples = {os.environ["WATCH_BASE_HOOK"]: [], str(hook): []}
        for i in range(101):
            for script in list(samples)[::1 if i % 2 else -1]:
                start = time.perf_counter_ns()
                result = subprocess.run(["bash", script], input=json.dumps(event), env=environment,
                                        capture_output=True, text=True, timeout=10, check=True)
                samples[script].append(time.perf_counter_ns() - start)
                assert not result.stdout and not result.stderr
        base, head = (statistics.median(values) / 1e6 for values in samples.values())
        print(f"C17 median ms: base={base:.3f} head={head:.3f} delta={100*(head/base-1):+.1f}%")
        stub = case / "python3"
        stub.write_text('#!/bin/bash\necho started >> "$HOME/starts"\nexit 1\n')
        stub.chmod(0o700)
        probe = dict(environment, PATH=f"{case}:{environment['PATH']}", HOOK_PYTHON="python3")
        counts = []
        for label, script in zip(("base", "head"), samples):
            trace = case / label
            subprocess.run(["strace", "-ff", "-qq", "-o", str(trace), "-e", "trace=%process,%file",
                            "bash", script], input=json.dumps(event), env=probe, text=True,
                           capture_output=True, timeout=10, check=True)
            lines = [line for part in case.glob(f"{label}.*") for line in part.read_text().splitlines()]
            starts = sum(bool(re.search(r"\b(clone3?|v?fork)\(.* = [1-9]\d*$", line)) for line in lines)
            reads = sum("openat(" in line and "O_RDONLY" in line and "O_DIRECTORY" not in line
                        and " = -1" not in line for line in lines)
            config = [line for line in lines if "always-on-watch.json" in line]
            assert not (case / "starts").exists() and not any("openat(" in line for line in config)
            print(f"C17 {label}: children={starts} read opens={reads} python=0 config probes={len(config)}")
            counts.append((starts, reads))
        assert counts[0] == counts[1], "C17 added a child process or file read"
    completed = subprocess.run(["bash", str(hook)], input=json.dumps(event), env=environment,
                               capture_output=True, text=True, timeout=10)
    assert completed.returncode == expected, f"{name} returned exit {completed.returncode}, expected {expected}"
    assert completed.stdout == "", f"{name} returned unexpected stdout"
    assert completed.stderr.strip() == (failure if expected == 2 else ""), f"{name} returned unexpected stderr"
    assert marker not in completed.stdout + completed.stderr, f"{name} exposed input"
    assert snapshot(stamps) == before, f"{name} changed the stamps"


def run_concurrent_controls(root):
    module = runpy.run_path(str(hook.parent.parent / "lib" / "always-on-watch-stop.py"))
    decide = module["should_remind"]
    read_request = module["latest_user_request"]
    directory = root / "changes"
    directory.mkdir(mode=0o700)
    (directory / "session.project").write_text("example-project")
    transcript = directory / "transcript.jsonl"
    transcript.write_text(json.dumps({"type": "user", "message": {"content": "Keep watching."}}) + "\n")
    wrapup = directory / "session.wrapup"

    def publish_owner_stop(path):
        request = read_request(path)
        temporary = directory / "new-wrapup"
        temporary.write_text(marker)
        os.replace(temporary, wrapup)
        return request

    before = snapshot(directory)
    settings = {"ALWAYS_ON_DIR": str(directory), "ALWAYS_ON_PROJECTS": "example-project", "ALWAYS_ON_CRON_MAX_AGE": "60"}
    event = {"hook_event_name": "Stop", "session_id": "session", "transcript_path": str(transcript), "stop_hook_active": False}
    with patch.dict(os.environ, settings), patch.dict(decide.__globals__, {"latest_user_request": publish_owner_stop}):
        assert decide(event) is False, "C23 blocked after the injected owner stop"
    assert wrapup.read_text() == marker, "C23 did not publish the owner stop"
    assert {name: value for name, value in snapshot(directory).items() if name != wrapup.name} == before, "C23 changed another stamp"

    watch = directory / "session.watch"
    watch.write_text("cron=first")
    stream, info = module["trusted_file"](str(watch))
    with stream:
        replacement = directory / "new-watch"
        replacement.write_text("cron=second")
        os.replace(replacement, watch)
        stream.read()
        try:
            module["verify_current_file"](stream, info, str(watch))
        except OSError:
            pass
        else:
            raise AssertionError("C24 accepted a replaced watch as current")


with tempfile.TemporaryDirectory(prefix="always-on-watch-stop-") as temporary:
    root = Path(temporary)
    for name, expected, options in cases:
        run_case(root, name, expected, options)
    run_concurrent_controls(root)

blocks = sum(expected == 2 for _, expected, _ in cases)
print(f"{len(cases) + 2} cases passed: {blocks} reminders, {len(cases) + 2 - blocks} allowed or safely refused, 0 input disclosures")
PY

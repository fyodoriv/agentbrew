"""Compare the git status fixture on the same Linux runner, without timing probes."""

import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def measure(root, label, script, fixture="git status"):
    hook = root / label / "checks/no-cross-workspace-publish.sh"
    hook.parent.mkdir(parents=True)
    (hook.parent.parent / "lib").symlink_to(Path("hooks/lib").resolve())
    hook.write_bytes(script)
    event = json.dumps(dict(hook_event_name="PreToolUse", tool_name="Bash", session_id="sample",
                            cwd=str(root), tool_input={"command": fixture})).encode()
    env = dict(os.environ, HOME=str(root), HOOK_DECISIONS_LOG=str(root / "log"))
    command = ["bash", str(hook)]

    def call(argv, environment):
        subprocess.run(argv, input=event, env=environment, check=True)

    call(command, env)
    times = []
    for _ in range(20):
        start = time.perf_counter_ns()
        call(command, env)
        times.append((time.perf_counter_ns() - start) / 1e6)

    # Count actual children including subshells, and paths read, without stubs.
    trace = root / "trace"
    call(["strace", "-f", "-qq", "-y", "-e", "trace=process,read", "-o", str(trace), *command], env)
    lines = trace.read_text().splitlines()
    children = {line.split()[0] for line in lines if line.strip()} - {lines[0].split()[0]}
    files = {match[1] for line in lines if (match := re.search(r"read\(\d+<(/[^>]+)>", line))}
    # Check the external tools separately. Each stub delegates to its real tool.
    calls = root / "calls"
    calls.write_text("")
    stubs = root / "bin"
    call(command, dict(env, PATH=f"{stubs}:{env['PATH']}", DOTFILES_JQ=str(stubs / "jq")))
    tools = calls.read_text().splitlines()
    print(f"{label}: median={statistics.median(times):.3f} ms n=20 children={len(children)} "
          f"file paths read={len(files)} PATH calls={len(tools)} {tools}")
    return len(children), len(files), len(tools)


with tempfile.TemporaryDirectory() as scratch:
    root = Path(scratch)
    subprocess.run(["git", "init", "-q", "-b", "main", scratch], check=True)
    subprocess.run(["git", "-C", scratch, "remote", "add", "origin", "https://github.com/me/app.git"], check=True)
    (root / "bin").mkdir()
    for name in ("jq", "dirname", "git", "perl", "date", "python3", "awk", "tr", "grep"):
        stub = root / "bin" / name
        stub.write_text(f'#!/bin/sh\necho {name} >> "{root}/calls"\nexec "{shutil.which(name)}" "$@"\n')
        stub.chmod(0o700)
    path = "hooks/checks/no-cross-workspace-publish.sh"
    before = measure(root, "base", subprocess.check_output(["git", "show", f"{sys.argv[1]}:{path}"]))
    after = measure(root, "head", Path(path).read_bytes())
    if any(new > old for old, new in zip(before, after)):
        sys.exit("Default publish check added processes, reads or tool calls")
    policy = root / "publish.conf"
    policy.write_text("issueOnly=locked\naskFirst=team/app\n")
    managed = Path(path).read_bytes().replace(b"/etc/agentbrew/publish.conf", bytes(policy))
    measure(root, "managed-status", managed)
    measure(root, "managed-pr-read", managed, "gh pr view -R locked/app")

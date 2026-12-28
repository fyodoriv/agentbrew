"""Fetch origin branches with a separate deadline for each checkout."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import os
import signal
import subprocess
import sys
import tempfile
import time


FETCH = [
    "fetch", "--quiet", "--prune", "--no-tags", "--no-prune-tags",
    "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=",
    "origin", "+refs/heads/*:refs/remotes/origin/*",
]


def execute(repo, args, deadline, env):
    # A surviving descendant cannot hold a pipe open after Git exits.
    with tempfile.TemporaryFile() as output, subprocess.Popen(
        ["git", "-C", repo, *args], env=env, start_new_session=True,
        stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL,
    ) as child:
        try:
            code = child.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            # Keep the group leader unreaped until even TERM-resistant children die.
            try:
                os.killpg(child.pid, signal.SIGTERM)
                time.sleep(0.2)
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
        output.seek(0)
        return code, output.read()


def run_git(repo, args, timeout):
    deadline = time.monotonic() + timeout
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_ASKPASS="false",
               SSH_ASKPASS="false", GCM_INTERACTIVE="never")
    try:
        ssh = env.get("GIT_SSH_COMMAND")
        if not ssh:
            code, command = execute(repo, ["config", "--get", "core.sshCommand"], deadline, env)
            ssh = os.fsdecode(command).rstrip("\n") if code == 0 else ""
        env["GIT_SSH_COMMAND"] = (ssh or "ssh") + " -o BatchMode=yes"
        code, output = execute(repo, args, deadline, env)
        if code == 0 and args[0] == "ls-remote":
            sys.stdout.buffer.write(output)
        return "ok" if code == 0 else "fail"
    except subprocess.TimeoutExpired:
        return "timeout"
    except OSError:
        return "fail"


def positive(value):
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return number


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("--timeout", type=positive, default=60)
    parser.add_argument("--jobs", type=positive, default=8)
    parser.add_argument("repos", nargs="+")
    args = parser.parse_args()
    if any(not path or "\n" in path for path in args.repos):
        parser.error("expected nonempty single-line paths")

    failed = False
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        results = pool.map(lambda repo: run_git(repo, FETCH, args.timeout), args.repos)
        for repo, status in zip(args.repos, results):
            print(status, repo, flush=True)
            failed |= status != "ok"
    return int(failed)


if __name__ == "__main__":
    # Internal fallback for wrap-up when the checkout lacks origin/HEAD.
    if len(sys.argv) == 3 and sys.argv[1] == "--remote-head":
        status = run_git(sys.argv[2], ["ls-remote", "--symref", "origin", "HEAD"], 60)
        sys.exit(status != "ok")
    sys.exit(main())

"""Fetch origin branches with a separate deadline for each checkout."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import os
import signal
import subprocess
import sys


FETCH = [
    "fetch", "--quiet", "--prune", "--no-tags", "--no-prune-tags",
    "--no-write-fetch-head", "--no-recurse-submodules", "--refmap=",
    "origin", "+refs/heads/*:refs/remotes/origin/*",
]


def run_git(repo, args, timeout, output=subprocess.DEVNULL):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_ASKPASS="false",
               SSH_ASKPASS="false", GCM_INTERACTIVE="never",
               GIT_SSH_COMMAND="ssh -o BatchMode=yes")
    try:
        with subprocess.Popen(
            ["git", "-C", repo, *args], env=env, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL,
        ) as child:
            try:
                child.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                # Git may be waiting on SSH or a credential helper.
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                return "timeout"
            return "ok" if child.returncode == 0 else "fail"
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
        status = run_git(sys.argv[2], ["ls-remote", "--symref", "origin", "HEAD"], 60, None)
        sys.exit(status != "ok")
    sys.exit(main())

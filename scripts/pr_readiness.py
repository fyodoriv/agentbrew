"""Wait for GitHub checks on a current PR head before running merge preflight."""

import argparse
import json
import re
import subprocess
import sys
import time


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError("PR readiness deadline expired")
    return seconds


def wait(gh, deadline):
    fields = "--json", "mergeStateStatus,headRefOid"
    while True:
        remaining(deadline)
        before = gh("view", *fields)
        checks = gh("checks", "--json", "name,bucket")
        if not isinstance(checks, list):
            raise ValueError("invalid checks response")
        for check in checks:
            if check["bucket"] in ("fail", "cancel"):
                raise ValueError(f'{check["name"]} ({check["bucket"]})')

        if before["mergeStateStatus"] == "BEHIND":
            gh("update-branch")
        elif before["mergeStateStatus"] == "CLEAN" and checks:
            if all(check["bucket"] in ("pass", "skipping") for check in checks):
                if gh("view", *fields) == before:
                    head = before["headRefOid"]
                    if not re.fullmatch("[0-9a-f]{40}", head):
                        raise ValueError("invalid head SHA")
                    remaining(deadline)
                    return head
        time.sleep(min(10, remaining(deadline)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("number", type=int)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--timeout", type=int, default=1800, metavar="SECONDS")
    args = parser.parse_args()
    deadline = time.monotonic() + args.timeout

    def gh(command, *fields):
        result = subprocess.run(
            ["gh", "pr", command, str(args.number), "--repo", args.repo, *fields],
            capture_output=True, text=True, timeout=remaining(deadline),
        )
        if (command == "checks" and result.returncode == 1
                and result.stderr.startswith("no checks reported")):
            return []
        if result.returncode and not (
            command == "checks" and result.returncode == 8
        ):
            raise ValueError(result.stderr.strip() or f"gh pr {command} failed")
        if command != "update-branch":
            data = json.loads(result.stdout)
            if result.returncode == 8 and not any(c["bucket"] == "pending" for c in data):
                raise ValueError("pending exit status without a pending check")
            return data

    try:
        head = wait(gh, deadline)
    except (ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired) as error:
        print(error, file=sys.stderr)
        print("FAIL")
        return 1
    print(f"READY {head}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

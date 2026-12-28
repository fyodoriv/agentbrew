"""Watch a set of pull requests until the first complete changed read."""

import fcntl
import json
import os
import re
import stat
import subprocess
import sys
import time


REPO = r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+"
NUMBER = r"[1-9][0-9]{0,8}"
REPLACEMENT = re.compile(
    rf"\b(?:replaced|superseded) by:?\s+(?:PR\s+)?"
    rf"(?:https://github\.com/({REPO})/pull/|({REPO})?#)({NUMBER})\b",
    re.I,
)
FIELDS = """
fragment Snapshot on PullRequest {
  number state headRefOid body
  comments(last: 10) { nodes { body } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}
"""


def target(value):
    match = re.fullmatch(rf"({REPO})(?:#| +)({NUMBER})", value)
    if not match:
        raise ValueError("expected owner/repo#number")
    return "#".join(match.groups())


def replacement(pr, repo):
    comments = pr.get("comments", {}).get("nodes", [])
    for item in [*reversed(comments), pr]:
        match = REPLACEMENT.search(item["body"])
        if match:
            return f"{match[1] or match[2] or repo}#{match[3]}"
    return None


def check_error(message):
    # Do not echo GitHub output. It can contain private PR text.
    text = message.lower()
    if re.search(r"rate[ _-]?limit|http 429", text):
        raise RuntimeError("GitHub rate limit reached. Resume after the limit resets.")
    if re.search(r"could not resolve to a (?:repository|pullrequest)|not_found|http 404", text):
        raise RuntimeError("GitHub repository or PR missing or inaccessible.")
    if re.search(r"tls:|x509:|certificate verify failed", text):
        raise RuntimeError("TLS verification failed while contacting GitHub.")


def read(targets, timeout):
    parts = []
    for index, name in enumerate(targets):
        repo, number = name.split("#")
        owner, project = repo.split("/")
        parts.append(
            f'r{index}: repository(owner:"{owner}",name:"{project}")'
            f'{{pullRequest(number:{number}){{...Snapshot}}}}'
        )
    query = "query={" + " ".join(parts) + "}" + FIELDS
    result = subprocess.run(
        ["gh", "api", "graphql", "-f", query], stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, timeout=timeout,
    )
    if result.returncode:
        check_error(result.stderr.decode(errors="replace"))
        result.check_returncode()
    payload = json.loads(result.stdout)
    if payload.get("errors"):
        check_error(json.dumps(payload["errors"]))
        raise ValueError("partial GraphQL result")
    snapshot = {}
    redirects = {}
    for index, name in enumerate(targets):
        pr = payload["data"][f"r{index}"]["pullRequest"]
        repo, number = name.split("#")
        state, head = pr["state"], pr["headRefOid"]
        if pr["number"] != int(number) or state not in ("OPEN", "CLOSED", "MERGED"):
            raise ValueError("invalid PR")
        if not re.fullmatch("[0-9a-f]{40}", head):
            raise ValueError("invalid head")
        rollup = pr["commits"]["nodes"][0]["commit"]["statusCheckRollup"]
        checks = "NONE" if rollup is None else rollup["state"]
        if checks not in ("NONE", "EXPECTED", "PENDING", "SUCCESS", "FAILURE", "ERROR"):
            raise ValueError("invalid checks")
        snapshot[name] = f"{state} {head} {checks}"
        if state == "CLOSED":
            successor = replacement(pr, repo)
            if successor:
                redirects[name] = successor
    return snapshot, redirects


def receipt(targets):
    directory = os.environ.get("ALWAYS_ON_DIR")
    session = os.environ.get("CLAUDE_CODE_SESSION_ID") or os.environ.get("CLAUDE_SESSION_ID")
    if not directory or not session:
        return None
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", session):
        raise ValueError("invalid session ID")
    info = os.stat(directory, follow_symlinks=False)
    if not os.path.isabs(directory) or not stat.S_ISDIR(info.st_mode):
        raise ValueError("invalid watch directory")
    if info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise ValueError("untrusted watch directory")
    # The lock lasts exactly as long as this process, including abrupt exits.
    path = os.path.join(directory, session + ".pr-watch")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    stream = os.fdopen(fd, "wb")
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        stream.close()
        raise ValueError("untrusted watch receipt")
    try:
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        stream.close()
        raise ValueError("session already watching PRs. Include all targets in one call.") from None
    stream.truncate(0)
    stream.write((" ".join(targets) + "\n").encode())
    stream.flush()
    return stream


def describe(snapshot):
    return ", ".join(f"{name} {state}" for name, state in snapshot.items())


def watch(interval, timeout, names):
    targets = list(dict.fromkeys(map(target, names)))
    deadline = time.monotonic() + timeout
    pause = max(1, interval)
    quiet = pause
    failures = 0
    baseline = None
    seen = set()
    lease = None
    try:
        while time.monotonic() < deadline:
            try:
                current, redirects = read(targets, min(60, deadline - time.monotonic()))
            except (subprocess.SubprocessError, KeyError, ValueError, TypeError, IndexError, AttributeError):
                delay = min(pause * 2**failures, max(interval, 120))
                failures = min(failures + 1, 7)
                print(f"PR read failed. Retrying in {delay}s.", file=sys.stderr)
            else:
                failures = 0
                if baseline is None:
                    if redirects:
                        key = tuple(targets)
                        if key in seen or len(seen) >= 10:
                            raise ValueError("cyclic or excessive PR replacements")
                        seen.add(key)
                        targets = list(dict.fromkeys(redirects.get(t, t) for t in targets))
                        continue
                    baseline = current
                    lease = receipt(targets)
                    print("Baseline: " + describe(current), flush=True)
                elif current != baseline:
                    changed = {t: current[t] for t in targets if current[t] != baseline[t]}
                    print("Changed: " + describe(changed), flush=True)
                    return 1 if any(s.endswith((" FAILURE", " ERROR")) for s in changed.values()) else 0
                delay = quiet
                quiet = min(quiet * 2, max(interval, 120))
            time.sleep(max(0, min(delay, deadline - time.monotonic())))
        return 124
    finally:
        if lease:
            lease.close()


if __name__ == "__main__":
    try:
        sys.exit(watch(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]))
    except (ValueError, OSError, RuntimeError) as error:
        print(f"ci-watch-fail-fast: {error}", file=sys.stderr)
        sys.exit(3)

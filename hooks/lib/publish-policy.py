"""Check one command already split by no-cross-workspace-publish.sh."""

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit


def repository(value, host="github.com"):
    """Return a host-qualified name for a slug, Git URL or scp remote."""
    if not value:
        return ""
    value = value.lower().rstrip("/")
    if "://" in value:
        url = urlsplit(value)
        host, value = url.hostname, unquote(url.path).strip("/")
    elif ":" in value:
        host, value = value.split(":", 1)
        host = host.split("@")[-1]
    elif value.count("/") == 2:
        host, value = value.split("/", 1)
    if value.endswith(".git"):
        value = value[:-4]
    if not host or not re.fullmatch(r"[\w.-]+/[\w.-]+", value):
        return ""
    return host.lower() + "/" + value


def api(words, host, selected):
    method = endpoint = ""
    body = False
    args = iter(words)
    for word in args:
        flag, sep, value = word.partition("=")
        if flag in ("--method", "-X"):
            method = value if sep else next(args)
        elif word.startswith("-X"):
            method = word[2:]
        elif flag == "--hostname":
            host = value if sep else next(args)
        elif flag in ("--input", "--field", "--raw-field", "-f", "-F"):
            body = True
            if not sep:
                next(args)
        elif word.startswith(("-f", "-F")):
            body = True
        elif flag in ("--header", "-H", "--jq", "-q", "--template", "-t", "--cache", "--preview", "-p"):
            if not sep:
                next(args)
        elif not word.startswith("-") and not endpoint:
            endpoint = word
    method = method.upper() or ("POST" if body else "GET")
    if method in ("GET", "HEAD", "OPTIONS"):
        return None
    path = unquote(urlsplit(endpoint).path).strip("/")
    if selected:
        _, owner, name = selected.split("/")
        path = path.replace("{owner}", owner).replace("{repo}", name)
    match = re.fullmatch(r"(?:api/v3/)?repos/([^/]+/[^/]+)(/.*)?", path)
    if not match:
        return "API write", "", False
    issue = method == "POST" and re.fullmatch(r"/issues(?:/\d+/comments)?", match[2] or "")
    return "API write", repository(match[1], host), bool(issue)


def github(origin, target, host, family, action, *args):
    host = host or "github.com"
    selected = repository(target, host) if target else origin
    if family == "api":
        return api([action, *args], host, selected)
    if family not in ("pr", "issue", "release", "repo") or not action:
        return None
    if action in ("view", "list", "checks", "status", "diff", "download", "verify", "clone", "checkout"):
        return None
    if family == "repo" and args and not args[0].startswith("-"):
        selected = repository(args[0], host)
    if family in ("pr", "issue") and args and args[0].startswith("https://"):
        url = urlsplit(args[0])
        selected = repository("/".join(url.path.strip("/").split("/")[:2]), url.hostname)
    return f"gh {family} {action}", selected, family == "issue" and action in ("create", "comment")


def check(file, session, tool, remote, *args):
    settings = {"issueOnly": set(), "askFirst": set(), "approve": set()}
    for line in Path(file).read_text().splitlines():
        if line and not line.startswith("#"):
            key, value = line.split("=", 1)
            settings[key].update(item.strip() for item in value.split(",") if item.strip())
    locked = {entry.lower() for entry in settings["issueOnly"]}
    ask = {repository(entry) for entry in settings["askFirst"]}
    if "" in ask or any(not re.fullmatch(r"[\w.-]+", name) for name in locked):
        raise ValueError("Invalid publish setting")
    if not locked and not ask:
        return
    origin = repository(remote)
    write = github(origin, *args) if tool == "gh" else ("git " + args[0], origin, False)
    if not write:
        return
    action, target, issue = write
    if not target and tool == "gh":
        return "This write is blocked because the repository is unclear, so specify the target repository."
    repos = sorted({origin, target} - {""})
    if not issue:
        for repo in repos:
            host, owner, _ = repo.split("/")
            if host in locked or owner in locked:
                return f"Blocked {action} for {repo} because this machine allows only issues there, so file or comment on an issue instead."
    for repo in repos:
        if repo not in ask:
            continue
        if not re.fullmatch(r"[A-Za-z0-9_.-]+", session):
            return "This write needs approval but the session ID is missing, so start a session with an ID."
        if not any(entry.startswith(session + ":") and repository(entry.split(":", 1)[1]) == repo
                   for entry in settings["approve"]):
            return f"Blocked {action} for {repo} because it needs your approval, so add approve={session}:{repo} to the machine settings if you agree."


if __name__ == "__main__":
    reason = check(*sys.argv[1:])
    if reason:
        print(reason)

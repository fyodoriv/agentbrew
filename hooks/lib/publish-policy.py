"""Check one command already split by no-cross-workspace-publish.sh."""

import os
import re
import subprocess
import sys
from functools import lru_cache
from pathlib import Path
from urllib.parse import unquote, urlsplit


def command_words():
    """Keep each nested command and the enclosing command's full argument list."""
    import runpy

    lexer = runpy.run_path(str(Path(__file__).with_name("detached-start.py")))["Lexer"]()
    lexer.parse(sys.stdin.read())
    for command in lexer.commands:
        words = [word.text.replace("\n", "\t") for word in command.words]
        if any("\x1f" in word or "\0" in word for word in words):
            raise ValueError("Unsupported control character")
        if words:
            print("\x1f".join(words) + "\x1f")


def default_host():
    """Follow go-gh auth.DefaultHost after GH_HOST. Read only host keys."""
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    hosts = Path(os.environ.get("GH_CONFIG_DIR") or config / "gh") / "hosts.yml"
    try:
        with hosts.open() as stream:
            names = {match[1] for line in stream
                     if (match := re.match(r"""^["']?([\w.-]+)["']?:(?:\s|$)""", line))}
    except FileNotFoundError:
        names = set()
    return names.pop() if len(names) == 1 else "github.com"


@lru_cache(maxsize=None)
def ssh_host(host):
    """Use OpenSSH's effective hostname without opening a connection."""
    if not re.fullmatch(r"[\w.-]+", host):
        raise ValueError("Invalid SSH host")
    config = subprocess.run(["ssh", "-G", "--", host], stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, timeout=1, check=True)
    for line in config.stdout.splitlines():
        key, _, value = line.partition(" ")
        if key == "hostname" and value:
            return value.lower().rstrip(".")
    raise ValueError("Missing SSH hostname")


def repository(value, host="github.com", *, remote=False):
    """Return a host-qualified name for a slug, Git URL or scp remote."""
    if not value:
        return ""
    value = value.lower().rstrip("/")
    ssh = False
    if "://" in value:
        url = urlsplit(value)
        host, value = url.hostname, unquote(url.path).strip("/")
        ssh = url.scheme in ("ssh", "git+ssh", "ssh+git")
    elif ":" in value:
        host, value = value.split(":", 1)
        host = host.split("@")[-1]
        ssh = True
    elif not remote and value.count("/") >= 2:
        host, value = value.split("/", 1)
    if ssh:
        host = ssh_host(host)
    if value.endswith(".git"):
        value = value[:-4]
    if not host or not re.fullmatch(r"(?:[\w.-]+/)+[\w.-]+", value):
        return ""
    return host.lower().rstrip(".") + "/" + value


def graphql_read(document):
    # Ignore strings and comments when checking for additional operations.
    tokens = re.sub(r'"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n]*', " ", document)
    return bool(re.match(r"\s*(?:query\b|fragment\b|\{)", tokens)
                and not re.search(r"\b(?:mutation|subscription)\b", tokens))


def api(words, host, selected):
    method = endpoint = ""
    query = ""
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
        elif flag in ("--input", "--field", "--raw-field", "-f", "-F") or word.startswith(("-f", "-F")):
            body = True
            if word.startswith(("-f", "-F")) and len(word) > 2:
                value = word[2:].lstrip("=")
            elif not sep:
                value = next(args)
            if flag != "--input" and value.startswith("query="):
                query = value[6:]
        elif flag in ("--header", "-H", "--jq", "-q", "--template", "-t", "--cache", "--preview", "-p"):
            if not sep:
                next(args)
        elif not word.startswith("-") and not endpoint:
            endpoint = word
    method = method.upper() or ("POST" if body else "GET")
    if method in ("GET", "HEAD", "OPTIONS"):
        return None
    path = unquote(urlsplit(endpoint).path).strip("/")
    account_path = re.sub(r"^api/v3/", "", path)
    if (re.fullmatch(r"notifications(?:/threads/\d+(?:/subscription)?)?", account_path)
            or re.fullmatch(r"gists(?:/[0-9a-fA-F]+(?:/star|/forks|/comments(?:/\d+)?)?)?", account_path)):
        return None
    if re.fullmatch(r"user(?:/(?:emails|keys|gpg_keys|ssh_signing_keys|following|blocks)(?:/[^/]+)?)?", account_path):
        # These resources belong to the authenticated account.
        return None
    if path in ("graphql", "api/graphql"):
        if graphql_read(query):
            return None
        if selected:
            selected = host.lower() + "/" + selected.split("/", 1)[1]
        return "GraphQL write", [selected], False
    if selected:
        owner, name = selected.split("/")[-2:]
        path = path.replace("{owner}", owner).replace("{repo}", name)
    match = re.fullmatch(r"(?:api/v3/)?repos/([^/]+/[^/]+)(/.*)?", path)
    if not match:
        return "API write", [], False
    issue = method == "POST" and re.fullmatch(r"/issues(?:/\d+/comments)?", match[2] or "")
    return "API write", [repository(match[1], host)], bool(issue)


def positional_targets(family, action, args, host):
    """Read operands using the value flags for this command."""
    values = {"-R", "--repo", "--body", "--body-file", "-b", "-F", "--attach"}
    if family == "repo":
        values.update((
            "-d", "--description", "-h", "--homepage", "--default-branch", "--visibility",
            "--add-topic", "--remove-topic", "--fork-name", "--remote-name", "--org",
            "-s", "--source", "--branch", "--squash-merge-commit-message",
        ))
        if action == "create":
            values.update(("-p", "--template", "-l", "--license", "-g", "--gitignore", "-t", "--team"))
    elif action == "merge":
        values.update(("-t", "--subject", "-A", "--author-email", "--match-head-commit"))
    elif action in ("close", "reopen"):
        values.update(("-c", "--comment", "-r", "--reason", "--duplicate-of"))
    elif action == "edit":
        values.update((
            "-B", "--base", "-m", "--milestone", "-t", "--title", "--add-assignee",
            "--remove-assignee", "--add-label", "--remove-label", "--add-project",
            "--remove-project", "--add-reviewer", "--remove-reviewer", "--type",
        ))
    elif action == "create":
        # PR and issue creation select the repository with flags.
        return
    elif action == "lock":
        values.update(("-r", "--reason"))
    words = iter(args)
    options = True
    for word in words:
        if options and word == "--":
            options = False
            continue
        if options and word in values:
            next(words, None)
            continue
        if options and word.startswith("-"):
            continue
        if family == "repo":
            yield repository(word, host)
            return
        if word.startswith(("https://", "http://")):
            url = urlsplit(word)
            path = re.split(r"/(?:pull|issues)/\d+", url.path, maxsplit=1)[0]
            yield repository(f"{url.scheme}://{url.netloc}{path}")
        elif family == "issue" and action == "transfer":
            yield repository(word, host)


def github(origin, target, host, family, action, *args):
    if family not in ("pr", "issue", "release", "repo", "api") or not action:
        return None
    if family != "api" and action in ("view", "list", "ls", "checks", "status", "diff", "download",
                                      "verify", "verify-asset", "clone", "checkout"):
        return None
    if family == "repo" and action == "deploy-key":
        words = iter(args)
        for word in words:
            if word in ("-R", "--repo"):
                next(words, None)
            elif not word.startswith("-"):
                if word in ("list", "ls"):
                    return None
                break
    # Only an implicit checkout target inherits the remote's host.
    selected = origin
    if host and origin:
        selected = host.lower() + "/" + origin.split("/", 1)[1]
    host = host or default_host()
    if target:
        selected = repository(target, host)
    if family == "api":
        return api([action, *args], selected.split("/")[0] if selected else host, selected)
    targets = []
    if family in ("repo", "pr", "issue"):
        targets = list(filter(None, positional_targets(family, action, args, host)))
    if family == "repo" and action == "create" and not targets:
        return "gh repo create", [], False
    return f"gh {family} {action}", targets or [selected], family == "issue" and action in ("create", "comment")


def check(file, session, tool, *args):
    settings = {"issueOnly": set(), "askFirst": set(), "approve": set()}
    for line in Path(file).read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            key, value = line.split("=", 1)
            settings[key].update(item.strip() for item in value.split(",") if item.strip())
    locked = {entry.lower() for entry in settings["issueOnly"]}
    ask = {repository(entry) for entry in settings["askFirst"]}
    if "" in ask or any(not re.fullmatch(r"[\w.-]+", name) for name in locked):
        raise ValueError("Invalid publish setting")
    if not locked and not ask:
        return
    remotes = list(dict.fromkeys(filter(None, sys.stdin.read().splitlines())))
    checkout = [repository(url, remote=True) for url in remotes]
    origin = next(filter(None, checkout), "")
    write = github(origin, *args) if tool == "gh" else ("git " + args[0], [origin], False)
    if not write:
        return
    action, targets, issue = write
    if action == "gh repo create" and not targets:
        return "Repository creation needs an explicit owner for the machine policy, so use gh repo create owner/name."
    if not targets:
        return "This API write has no recognized repository, so ask the administrator to review the operation."
    if not all(targets) and tool == "gh":
        return "This write is blocked because the repository is unclear, so specify the target repository."
    repos = sorted(set(checkout + targets) - {""})
    if not issue:
        for repo in repos:
            if locked.intersection(repo.split("/")[:-1]):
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
    if sys.argv[1:] == ["--words"]:
        command_words()
        sys.exit(0)
    reason = check(*sys.argv[1:])
    if reason:
        print(reason)

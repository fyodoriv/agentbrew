"""Inspect literal Git arguments without executing the submitted command."""

import os
import re
import shlex
import sys


# Skip quoted and escaped text before looking for command boundaries.
SHELL = re.compile(
    r"""'[^']*'|"(?:\\.|[^"\\])*"|\\.|(?P<end>(?:^|(?<=[\s;&|()]))\#[^\n]*|[;&|()\n])""",
    re.DOTALL,
)
GIT_VALUES = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"}
ADD_VALUES = {"--pathspec-from-file", "--chmod"}
COMMIT_VALUES = {
    "--message", "--file", "--reuse-message", "--reedit-message", "--author",
    "--date", "--template", "--fixup", "--squash", "--trailer", "--cleanup",
    "--pathspec-from-file",
}


def inspect_command(words, cwd, screenshots):
    args = iter(words)
    for word in args:
        if re.match(r"[a-zA-Z_][a-zA-Z_0-9]*=", word):
            continue
        if os.path.basename(word) in {"env", "command", "sudo", "exec", "time", "!", "if", "then", "do"}:
            continue
        if os.path.basename(word) != "git":
            return False
        break
    else:
        return False

    for action in args:
        if action in GIT_VALUES:
            value = next(args, "")
            if action == "-C":
                cwd = os.path.join(cwd, value)
        elif action.startswith("-C"):
            cwd = os.path.join(cwd, action[2:])
        elif not action.startswith("-"):
            break
    else:
        return False
    if action not in ("add", "commit"):
        return False

    if screenshots:
        return action == "add" and blocked_image(cwd, args)

    adding = action == "add"
    values = ADD_VALUES if adding else COMMIT_VALUES
    options = True
    for word in args:
        if not options or not word.startswith("-"):
            if adding and word in (".", "./", ":/"):
                return True
        elif word == "--":
            options = False
        elif word.startswith("--"):
            if word == "--all" or (adding and word == "--update"):
                return True
            if word in values:
                next(args, None)
        else:
            for i, flag in enumerate(word[1:], 2):
                if flag in ("Au" if adding else "a"):
                    return True
                # The rest of -mdata is a message. -S and -u take optional
                # attached values, so they never consume the following word.
                if not adding and flag in "mFcCtSu":
                    if i == len(word) and flag not in "Su":
                        next(args, None)
                    break
    return False


IMAGE = re.compile(r"\.(png|jpe?g|gif|webp|bmp)$", re.I)
EXEMPT = ("__storyshots__/", "fixtures/", "snapshots/", "__screenshots__/", "favicon")


def screenshot(path):
    return IMAGE.search(path) and not any(part in path for part in EXEMPT)


def candidates(cwd, paths, update, force):
    import subprocess

    # Never replay shell text, Git configuration or arbitrary add options.
    cmd = ["git", "-c", "core.fsmonitor=false", "ls-files", "-zt", "--full-name",
           "--modified", "--deleted"]
    if not update:
        cmd.append("--others")
        if not force:
            cmd.append("--exclude-standard")
    try:
        data = subprocess.check_output(cmd + ["--", *paths], cwd=cwd,
                                       stderr=subprocess.DEVNULL, timeout=2)
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return None
    # Git lists a deletion as both removed and modified.
    records = os.fsdecode(data).split("\0")
    removed = {line[2:] for line in records if line.startswith("R ")}
    return (line[2:] for line in records if line[2:] not in removed)


def blocked_image(cwd, args):
    paths = []
    flags = set()
    options = True
    for word in args:
        if word in ("<", ">", ">>", "<<"):
            next(args, None)
        elif options and word == "--":
            options = False
        elif options and word.startswith("--"):
            flags.add(word)
            if word in ADD_VALUES:
                next(args, None)
        elif options and word.startswith("-"):
            flags.update(word[1:])
        else:
            paths.append(word)

    for path in paths:
        if screenshot(path):
            return path
    update = bool(flags & {"u", "--update"})
    if not paths:
        if not update and not flags & {"A", "--all"}:
            return None
        paths = [":/"]
    elif not any(p in (".", "./") or os.path.isdir(os.path.join(cwd, p)) or p.startswith(":")
                 or re.search(r"[*?\[]", p) for p in paths):
        return None

    files = candidates(cwd, paths, update, bool(flags & {"f", "--force"}))
    if files is None:
        return "Unable to inspect Git paths. Stage files by name."
    return next((path for path in files if screenshot(path)), None)


def blocked(source, cwd, screenshots):
    start = 0
    for match in SHELL.finditer(source + "\n"):
        if match["end"] is None:
            continue
        segment = source[start:match.start()].replace("\\\n", "")
        start = match.end()
        if "git" not in segment:
            continue
        lexer = shlex.shlex(segment, posix=True, punctuation_chars="<>")
        lexer.whitespace_split = True
        lexer.commenters = ""
        try:
            result = inspect_command(lexer, cwd, screenshots)
            if result:
                return result
        except ValueError:
            # Skip incomplete quotes without dropping subsequent commands.
            continue
    return False


if __name__ == "__main__":
    screenshots = sys.argv[1:2] == ["--screenshots"]
    cwd = sys.argv[2] if screenshots else ""
    result = blocked(sys.stdin.read(), cwd or os.getcwd(), screenshots)
    if screenshots:
        print(result or "")
    else:
        print("block" if result else "allow")

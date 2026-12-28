"""Inspect literal Git arguments without executing the submitted command."""

import os
import re
import shlex
import sys


# Skip quoted and escaped text before looking for command boundaries.
SHELL = re.compile(
    r"""'[^']*'|"(?:\\.|[^"\\])*"|\\."""
    r"""|(?<!<)<<(?P<tabs>-?)[ \t]*(?P<delimiter>'[^']*'|"(?:\\.|[^"\\])*"|\\?[\w.-]+)(?=$|[\s;&|()<>])"""
    r"""|(?P<end>(?:^|(?<=[\s;&|()]))\#[^\n]*|[;&|()\n])""",
    re.DOTALL,
)
GIT_VALUES = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"}
ADD_VALUES = {"--pathspec-from-file", "--chmod"}
COMMIT_VALUES = {
    "--message", "--file", "--reuse-message", "--reedit-message", "--author",
    "--date", "--template", "--fixup", "--squash", "--trailer", "--cleanup",
    "--pathspec-from-file",
}


# A commit message or PR body built from a quoted heredoc is text, not commands.
MESSAGE_HEREDOC = re.compile(
    r"""((?:-[a-zA-Z]*m|--message|--body)(?:[ \t]+|=))"\$\(cat <<[ \t]*(['"])(\w[\w.-]*)\2\n"""
    r"""(?:(?!\3\n).*\n)*?\3\n[ \t]*\)\""""
)
PIPE_TO_SHELL = re.compile(r"\|&?\s*(?:\S*/)?(?:env\s+)?(?:ba|z|da|k)?sh\b")


def takes_data(words):
    """True when a command only stores its heredoc: cat, or a commit message."""
    while words and re.match(r"[a-zA-Z_][a-zA-Z_0-9]*=", words[0]):
        words = words[1:]
    if words[:1] == ["cat"]:
        return True
    reads_message = re.search(r" (?:-F ?|--file[= ])-(?: |$)", " ".join(words))
    return words[:1] == ["git"] and "commit" in words and reads_message is not None


def data_end(source, pos, pending):
    """Position after the bodies when each one is inert text, else None."""
    for tabs, delimiter, expands, data in pending:
        end = body_end(tabs, delimiter).search(source, pos)
        if not data or not end or (expands and re.search(r"\$\(|`", source[pos:end.start()])):
            return None
        pos = end.end()
    return pos


def body_end(tabs, delimiter):
    prefix = r"^\t*" if tabs else "^"
    return re.compile(prefix + re.escape(delimiter) + "\n", re.M)


def overrides_hooks(config):
    return config.partition("=")[0].strip().lower() == "core.hookspath"


def inspect_command(words, cwd, mode):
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

    hooks_override = False
    for action in args:
        if action in GIT_VALUES:
            value = next(args, "")
            if action == "-C":
                cwd = os.path.join(cwd, value)
            elif action in ("-c", "--config-env"):
                hooks_override |= overrides_hooks(value)
        elif action.startswith("-c"):
            hooks_override |= overrides_hooks(action[2:])
        elif action.startswith("--config-env="):
            hooks_override |= overrides_hooks(action.partition("=")[2])
        elif action.startswith("-C"):
            cwd = os.path.join(cwd, action[2:])
        elif not action.startswith("-"):
            break
    else:
        return False
    if mode == "--force-push":
        return action == "push" and blocked_push(cwd, args)
    if mode == "--commit-messages":
        return "\n".join(commit_messages(args)) if action == "commit" else False
    if action not in ("add", "commit"):
        return False

    if mode == "--screenshots":
        return action == "add" and blocked_image(cwd, args)

    adding = action == "add"
    if mode == "--no-verify":
        if adding:
            return False
        if hooks_override:
            return True
        long_flags = {"--no-verify"}
        short_flags = "n"
    else:
        long_flags = {"--all", "--update"} if adding else {"--all"}
        short_flags = "Au" if adding else "a"
    values = ADD_VALUES if adding else COMMIT_VALUES
    options = True
    # Staging-all flags on git add are fine when every pathspec names a
    # narrower target (#1941). Any whole-tree or magic pathspec still blocks.
    broad = False
    paths = []
    for word in args:
        if not options or not word.startswith("-"):
            if adding and word in (".", "./", ":/"):
                return True
            paths.append(word)
        elif word == "--":
            options = False
        elif word.startswith("--"):
            if word in long_flags:
                if not adding:
                    return True
                broad = True
            if adding and word.partition("=")[0] == "--pathspec-from-file":
                paths.append(":")  # The file may list the whole tree.
            if word in values:
                next(args, None)
        else:
            for i, flag in enumerate(word[1:], 2):
                if flag in short_flags:
                    if not adding:
                        return True
                    broad = True
                # The rest of -mdata is a message. -S and -u take optional
                # attached values, so they never consume the following word.
                if not adding and flag in "mFcCtSu":
                    if i == len(word) and flag not in "Su":
                        next(args, None)
                    break
    return broad and not (paths and all(limits_paths(path) for path in paths))


def limits_paths(path):
    """True when a git add pathspec names less than the whole work tree."""
    # Magic pathspecs such as ":!x" or ":(top)" can still match everything.
    # The hook expands no variables, "~" or substitutions, and an absolute
    # path may be the work tree itself, so none of these name a narrower target.
    if path.startswith((":", "~", "/")) or "$" in path or "`" in path:
        return False
    path = os.path.normpath(path)
    return bool(re.search(r"[^*?./\[\]]", path))


def commit_messages(args):
    for word in args:
        if word == "--":
            break
        if word in ("<", ">", ">>", "<<", "<<<"):
            next(args, None)
        elif word.startswith("--"):
            flag, equals, value = word.partition("=")
            if flag in COMMIT_VALUES:
                value = value if equals else next(args, "")
                if flag == "--message":
                    yield value
        elif word.startswith("-"):
            for i, flag in enumerate(word[1:], 2):
                if flag in "Su":
                    break
                if flag in "mFcCt":
                    value = word[i:] or next(args, "")
                    if flag == "m":
                        yield value
                    break


def blocked_push(cwd, args):
    import subprocess

    # Pass literal push arguments to the same guard used by guard-run.
    # Never run the submitted command or replay its Git configuration.
    guard = os.path.join(os.path.dirname(__file__), "git")
    cmd = ["/bin/bash", "-p", guard, "--agentbrew-check-only", "git", "-C", cwd, "push"]
    words = []
    for word in args:
        if word in ("<", ">", ">>", "<<", "<<<"):
            next(args, None)
        else:
            words.append(word)
    try:
        return subprocess.run(cmd + words, stderr=subprocess.DEVNULL, timeout=2).returncode != 0
    except (OSError, subprocess.TimeoutExpired):
        return True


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
        if word in ("<", ">", ">>", "<<", "<<<"):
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


def segments(source, skip_heredocs, skip_data=False):
    pending = []
    start = pos = 0
    # A pipe or a group on the line may hand a heredoc to another program.
    shared = False
    piped = skip_data and PIPE_TO_SHELL.search(source) is not None
    while True:
        match = SHELL.search(source, pos)
        if not match:
            return
        pos = match.end()
        if (skip_heredocs or skip_data) and match["delimiter"] is not None:
            delimiter = shlex.split(match["delimiter"])[0]
            data = takes_data(source[start:match.start()].split())
            pending.append((match["tabs"], delimiter, delimiter == match["delimiter"], data))
        if match["end"] is None:
            continue
        yield source[start:match.start()].replace("\\\n", "")
        # Bodies start after the entire command line, in redirection order.
        # Resume scanning past each delimiter so quotes in data cannot
        # consume a later command. Leave unmatched markers alone.
        shared |= match["end"] in ("|", "(", ")")
        if match["end"] == "\n" and skip_data:
            if pending and not shared and not piped:
                after = data_end(source, pos, pending)
                pos = pos if after is None else after
            pending.clear()
            shared = False
        elif match["end"] == "\n" and pending:
            for tabs, delimiter, expands, _ in pending:
                end = body_end(tabs, delimiter).search(source, pos)
                if not end:
                    break
                # An unquoted delimiter still permits command substitution.
                if expands:
                    substitutions = r"(?<!\\)(?:\$\(([^()]*)\)|`([^`]*)`)"
                    for sub in re.finditer(substitutions, source[pos:end.start()]):
                        yield from segments(sub[sub.lastindex] + "\n", False)
                pos = end.end()
            pending.clear()
        start = pos


def inspect_shell(source, cwd, mode):
    skip_all = mode in ("--screenshots", "--force-push", "--commit-messages")
    if not skip_all:
        source = MESSAGE_HEREDOC.sub(r'\1"message"', source)
    for segment in segments(source + "\n", skip_all, not skip_all):
        if "git" not in segment:
            continue
        lexer = shlex.shlex(segment, posix=True, punctuation_chars="<>")
        lexer.whitespace_split = True
        lexer.commenters = ""
        try:
            result = inspect_command(lexer, cwd, mode)
            if result:
                yield result
        except ValueError:
            # Skip incomplete quotes without dropping subsequent commands.
            continue


def scratch_add(source, cwd, scratchpad):
    """Grant only a single literal add in an independent temporary checkout."""
    import subprocess

    if any(key in os.environ for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR")):
        return False
    if not re.fullmatch(r"""[\w./ '"@:+-]+""", source.strip()):
        return False
    try:
        args = shlex.split(source)
        if not args or args.pop(0) != "git":
            return False
        while len(args) >= 2 and args[0] == "-C":
            cwd = os.path.join(cwd, args[1])
            args = args[2:]
        if not os.path.isabs(cwd) or args not in (["add", "-A"], ["add", "--all"], ["add", "."], ["add", "./"]):
            return False

        def git(*args):
            return subprocess.check_output(["git", *args], cwd=cwd, stderr=subprocess.DEVNULL,
                                           timeout=2, text=True).rstrip("\n")

        top, actual = git("rev-parse", "--show-toplevel", "--absolute-git-dir").splitlines()
        root = os.path.realpath(top)
        roots = (os.environ.get("TMPDIR") or "/tmp", scratchpad)
        if not any(os.path.isabs(base) and root.startswith(os.path.realpath(base) + os.sep)
                   for base in roots):
            return False
        git_dir = os.path.join(root, ".git")
        return git_dir == os.path.realpath(actual) and os.path.isdir(git_dir) and not git("remote")
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "--broad-staging"
    cwd = sys.argv[2] if mode in ("--screenshots", "--force-push") else ""
    source = sys.stdin.read()
    scratch = None
    if mode == "--hook-input":
        # One process reads the whole hook event, so the hook starts fewer.
        import json

        event = json.loads(source, strict=False)
        mode = "--broad-staging"
        source = event["tool_input"]["command"]
        scratch = (event.get("cwd") or "", event.get("scratchpad_dir") or "")
    results = inspect_shell(source, cwd or os.getcwd(), mode)
    if mode == "--commit-messages":
        print("\n".join(results))
        sys.exit(0)
    result = next(results, False)
    if result and scratch:
        result = not scratch_add(source, *scratch)
    if mode == "--screenshots":
        print(result or "")
    else:
        print("block" if result else "allow")

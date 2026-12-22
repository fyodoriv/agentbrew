"""Classify literal commands without evaluating shell input."""

import os
import re
import shlex
import stat
import subprocess
import sys
from pathlib import Path


GIT_OPTIONS_WITH_VALUE = ("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env")
GIT_LONG_OPTIONS = ("--git-dir=", "--work-tree=", "--namespace=", "--config-env=")
GIT_SWITCHES = ("--no-pager", "--paginate", "-p", "--no-replace-objects")
GH_MERGE_LONG_OPTIONS_WITH_VALUE = (
    "--author-email", "--body", "--body-file", "--match-head-commit", "--repo", "--subject",
)
GH_MERGE_SHORT_OPTIONS_WITH_VALUE = "AbFRt"
TRUE_BOOL_VALUES = ("1", "t", "T", "true", "True", "TRUE")
TEMP_ARGUMENT = re.compile(r"rm[ \t]+(?:-[A-Za-z-]+[ \t]+)+\$TMPDIR/[A-Za-z0-9._/-]+[ \t]*")


# Consume quoted and escaped text before shell operators.
SHELL = re.compile(
    r"""'[^']*'|"(?:\\.|[^"\\])*"|\\."""
    r"""|(?<!<)<<(?P<tabs>-?)[ \t]*(?P<delimiter>'[^']*'|"(?:\\.|[^"\\])*"|\\?[\w.-]+)(?=$|[\s;&|()<>])"""
    r"""|(?P<redirect>&>>?|[<>]&|>\||[<>])"""
    r"""|(?P<end>(?:^|(?<=[\s;&|()<>]))#[^\n]*|[;&|()\n])""",
    re.DOTALL,
)
WRAPPER_VALUES = {
    "command": set(),
    "exec": {"-a"},
    "env": {"-u", "--unset", "-C", "--chdir", "-P"},
    "sudo": {"-u", "--user", "-g", "--group", "-C", "-D", "--chdir", "-h", "-p", "-r", "-t"},
}


def simple_commands(source):
    pending = []
    start = pos = 0
    has_redirection = False
    while True:
        match = SHELL.search(source, pos)
        if not match:
            yield source[start:], has_redirection
            return
        pos = match.end()
        if match["delimiter"] is not None:
            pending.append((match["tabs"], shlex.split(match["delimiter"])[0]))
            has_redirection = True
        elif match["redirect"] is not None:
            has_redirection = True
        elif match["end"] is not None:
            yield source[start:match.start()], has_redirection
            has_redirection = False
            # Here-document bodies are data, starting after the whole line.
            if match["end"] == "\n":
                for tabs, delimiter in pending:
                    prefix = r"^\t*" if tabs else "^"
                    end = re.compile(prefix + re.escape(delimiter) + r"(?:\n|$)", re.M).search(source, pos)
                    if not end:
                        return
                    pos = end.end()
                pending.clear()
            start = pos


def executable_name(words):
    word = next(words, "")
    while word:
        if re.match(r"[a-zA-Z_][a-zA-Z_0-9]*=", word):
            word = next(words, "")
            continue
        name = os.path.basename(word)
        if name not in WRAPPER_VALUES:
            return name
        word = next(words, "")
        while word.startswith("-"):
            option = word
            word = next(words, "")
            if option == "--":
                break
            if name == "command" and ("v" in option or "V" in option):
                return ""  # Look up a name without running it.
            if option in WRAPPER_VALUES[name]:
                word = next(words, "")
    return ""


def discards_stash(words):
    for word in words:
        if word in GIT_OPTIONS_WITH_VALUE:
            next(words, None)
        elif word not in GIT_SWITCHES and not word.startswith(GIT_LONG_OPTIONS):
            return word == "stash" and next(words, "") in ("drop", "clear")
    return False


def gh_command_word(words):
    for word in words:
        if word in ("-R", "--repo"):
            next(words, None)
        elif not word.startswith(("-R", "--repo=")):
            return word
    return ""


def gh_option_states(words):
    admin = False
    help_requested = False
    for word in words:
        if word == "--":
            break
        if word in GH_MERGE_LONG_OPTIONS_WITH_VALUE:
            next(words, None)
        elif word.startswith("--"):
            flag, separator, value = word.partition("=")
            enabled = not separator or value in TRUE_BOOL_VALUES
            if flag == "--admin":
                admin = enabled
            elif flag == "--help":
                help_requested = enabled
        elif word.startswith("-"):
            shorthands, separator, value = word[1:].partition("=")
            for index, shorthand in enumerate(shorthands, start=1):
                last = index == len(shorthands)
                if shorthand in GH_MERGE_SHORT_OPTIONS_WITH_VALUE:
                    if last and not separator:
                        next(words, None)
                    break
                if shorthand == "h":
                    help_requested = not last or not separator or value in TRUE_BOOL_VALUES
    return admin, help_requested


def owned_directory(path):
    try:
        info = path.lstat()
        return stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o022
    except (AttributeError, OSError):
        return False


def temporary_roots():
    roots = {}
    for name in ("/tmp", "/var/tmp"):
        path = Path(name)
        physical = path.resolve()
        if physical in (path, Path(f"/private{name}")) and physical.is_dir():
            roots[path] = roots[physical] = physical
    if sys.platform == "darwin":
        try:
            path = Path(subprocess.check_output(
                ["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"], timeout=2, text=True, stderr=subprocess.DEVNULL,
            ).rstrip("\n"))
            physical = path.resolve()
            if path.is_absolute() and owned_directory(physical):
                roots[path] = roots[physical] = physical
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError):
            pass
    return roots


def verified_path(value, roots):
    if not value.startswith("/") or any(character in value for character in "$`*?[]{}~\\"):
        return None
    if any(not character.isprintable() for character in value) or any(
        component in ("", ".", "..") for component in value[1:].rstrip("/").split("/")
    ):
        return None
    requested = Path(value)
    for alias, physical in roots.items():
        if requested != alias and alias not in requested.parents:
            continue
        target = physical / requested.relative_to(alias)
        current = physical
        for component in requested.relative_to(alias).parts:
            current /= component
            try:
                info = current.lstat()
                if stat.S_ISLNK(info.st_mode) or current.is_mount():
                    return None
            except FileNotFoundError:
                break
            except OSError:
                return None
        return target
    return None


def recursive_force_outside_scratch(command_line, words, has_redirection):
    recursive = force = False
    options = True
    targets = []
    for word in words:
        if options and word == "--":
            options = False
        elif options and (word in ("--recursive", "--force") or re.fullmatch(r"-[A-Za-z]+", word)):
            recursive |= word == "--recursive" or (not word.startswith("--") and bool(set(word) & {"r", "R"}))
            force |= word == "--force" or (not word.startswith("--") and "f" in word)
            if not word.startswith("--") and not re.fullmatch(r"-[fRrdiIvWxP]+", word):
                targets.append(word)
        else:
            targets.append(word)
    if not (recursive and force):
        return False
    if has_redirection or not targets:
        return True

    roots = temporary_roots()
    configured = os.environ.get("TMPDIR", "")
    configured_path = verified_path(configured, roots)
    if configured_path not in roots.values() and (configured_path is None or not owned_directory(configured_path)):
        configured_path = None
    scratch = Path.home().resolve() / "apps" / "agent-scratch"
    if scratch.resolve() == scratch and owned_directory(scratch):
        roots[scratch] = scratch

    if len(targets) == 1 and TEMP_ARGUMENT.fullmatch(command_line):
        if configured_path is None or not re.fullmatch(r"/[A-Za-z0-9._/-]+", configured):
            return True
        suffix = targets[0][len("$TMPDIR/"):]
        targets = [f"{configured.rstrip('/')}/{suffix}"]
    protected_roots = {None, configured_path, *roots.values()}
    return any(verified_path(target, roots) in protected_roots for target in targets)


def classify(source, npm_only=False):
    for segment, has_redirection in simple_commands(source):
        command_line = segment.lstrip().replace("\\\n", "")
        if command_line:
            decision = classify_command(command_line, has_redirection, npm_only)
            if decision != "allow":
                return decision
    return "allow"


def classify_command(command_line, has_redirection, npm_only):
    words = shlex.shlex(command_line, posix=True, punctuation_chars="<>")
    words.whitespace_split = True
    words.commenters = ""
    executable = executable_name(words)

    if executable == "npm" and next(words, "") == "publish":
        return "npm-publish"
    if npm_only:
        return "allow"
    if executable == "git" and discards_stash(words):
        return "stash"
    if executable == "rm" and recursive_force_outside_scratch(command_line, words, has_redirection):
        return "recursive-delete"
    if executable == "gh" and not has_redirection:
        command = (gh_command_word(words), gh_command_word(words))
        if command in (("repo", "delete"), ("pr", "merge")):
            admin, help_requested = gh_option_states(words)
            if not help_requested:
                if command == ("repo", "delete"):
                    return "repo-delete"
                if admin:
                    return "admin-merge"
    return "allow"


if __name__ == "__main__":
    try:
        print(classify(sys.stdin.read(), npm_only=sys.argv[1:] == ["npm"]))
    except (OSError, RuntimeError, ValueError):
        sys.exit(2)

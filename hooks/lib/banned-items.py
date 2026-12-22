"""Check one tool payload. Only the rule ID and remedy leave this process."""

import json
import os
from pathlib import Path
import re
import runpy
import shlex
import sys


LIB = Path(__file__).parent
INSTALL_VALUE_FLAGS = {
    "--git", "--ref", "--from", "--command", "-c", "--args", "-a",
    "--env", "-e", "--url", "-u", "--headers", "-H", "--name", "-n",
}
HTTP_DATA_FLAGS = {
    "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--data-ascii",
    "-H", "--header", "-F", "--form", "--form-string", "--json", "--post-data",
    "--referer", "-e", "--user-agent", "-A", "-o", "--output", "--output-document", "-O",
}
ISSUE_VALUE_FLAGS = {
    "--label", "-l", "--title", "-t", "--body", "-b", "--body-file", "-F",
    "--assignee", "-a", "--project", "-p", "--milestone", "-m", "--template", "-T",
}


def load_rules():
    for line in (LIB / "banned-items.tsv").read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        rule_id, mode, scope, pattern, remedy = line.split("\t")
        yield rule_id, mode, re.compile(scope), re.compile(pattern), remedy


def options(args, value_flags):
    """Read named options, excluding values that are themselves option-shaped."""
    args = iter(args)
    for arg in args:
        if arg == "--":
            break
        flag, equals, value = arg.partition("=")
        if flag in value_flags:
            yield flag, value if equals else next(args, "")


def command_matches(mode, pattern, args):
    if mode == "argument":
        return any(pattern.fullmatch(arg) for arg in args)
    if mode == "endpoint":
        args = iter(args)
        for arg in args:
            if arg in HTTP_DATA_FLAGS:
                next(args, None)
            elif pattern.fullmatch(arg):
                return True
        return False
    if mode == "requires":
        flags = args[:args.index("--")] if "--" in args else args
        if flags in (["--version"], ["--product-version"], ["--help"]):
            return False
        switches = {flag.split("=", 1)[0]: flag for flag in flags}
        return any(switches.get(required.split("=", 1)[0]) != required for required in pattern.pattern.split())
    if mode == "git-ref":
        parsed = dict(options(args, INSTALL_VALUE_FLAGS))
        ref = parsed.get(pattern.pattern, "")
        return bool(parsed.get("--git")) and (not ref.strip() or ref.startswith("-"))
    if mode == "applescript":
        source = "\n".join(value for _, value in options(args, {"-e"}))
        # A notification or string literal can mention the same verbs.
        source = re.sub(r'"(?:\\.|[^"\\])*"', '""', source)
        return any(pattern.search(line.split("--", 1)[0]) for line in source.splitlines())
    if mode == "issue":
        for flag, value in options(args, ISSUE_VALUE_FLAGS):
            if flag in {"--label", "-l"} and any(pattern.fullmatch(label.strip()) for label in value.split(",")):
                return True
            prefix, colon, _ = value.partition(":")
            if flag in {"--title", "-t"} and colon and pattern.fullmatch(prefix.strip()):
                return True
    return False


def check_commands(source, rules):
    shell = runpy.run_path(str(LIB / "destructive-command.py"))
    return scan(source, rules, shell, 0)


def scan(source, rules, shell, depth):
    for command, _ in shell["simple_commands"](source):
        lexer = shlex.shlex(command.replace("\\\n", ""), posix=True, punctuation_chars="<>")
        lexer.whitespace_split = True
        try:
            name = shell["executable_name"](lexer)
            args = []
            for word in lexer:
                if word in {"<", ">", ">>", "<<", "<<<"}:
                    break
                args.append(word)
        except ValueError:
            continue
        if not name:
            continue
        if name == "gh":
            words = iter(args)
            name = f"gh {shell['gh_command_word'](words)}"
            args = list(words)
        if depth < 4 and name in {"sh", "bash", "zsh", "dash", "ksh"}:
            for index, flag in enumerate(args):
                if not flag.startswith("-") or flag == "--":
                    break
                if re.fullmatch(r"-[a-zA-Z]*c[a-zA-Z]*", flag) and index + 1 < len(args):
                    finding = scan(args[index + 1], rules, shell, depth + 1)
                    if finding:
                        return finding
                    break
        for rule_id, mode, scope, pattern, remedy in rules:
            if mode == "config":
                continue
            for length in range(min(3, len(args)) + 1):
                command_scope = " ".join([name, *args[:length]])
                if scope.fullmatch(command_scope) and command_matches(mode, pattern, args[length:]):
                    return rule_id, remedy
    return None


def check_config(path, new, old, rules):
    if set(path.split("/")) & {"test", "tests", "fixtures", "__fixtures__"}:
        return None
    for rule_id, mode, scope, pattern, remedy in rules:
        if mode == "config" and scope.search(path) and len(pattern.findall(new)) > len(pattern.findall(old)):
            return rule_id, remedy
    return None


def main():
    try:
        payload = json.load(sys.stdin)
    except json.JSONDecodeError:
        return
    if not isinstance(payload, dict) or not isinstance(payload.get("tool_input"), dict):
        return
    tool = payload["tool_input"]
    name = payload.get("tool_name")
    rules = list(load_rules())
    finding = None
    if name == "Bash" and isinstance(tool.get("command"), str):
        finding = check_commands(tool["command"], rules)
    elif name in ("Write", "Edit"):
        path = tool.get("file_path")
        new = tool.get("content" if name == "Write" else "new_string")
        old = tool.get("old_string", "")
        if all(isinstance(value, str) for value in (path, new, old)):
            finding = check_config(path, new, old, rules)
    if finding:
        rule_id, remedy = finding
        print(f"[{rule_id}] {remedy}")


if __name__ == "__main__":
    main()

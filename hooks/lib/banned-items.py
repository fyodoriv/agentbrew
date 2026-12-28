"""Check one tool payload. Only the rule ID and remedy leave this process."""

import csv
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
    "--repo", "-R", "--recover", "--type", "--parent", "--blocked-by", "--blocking", "--attach",
}
TASK_FIELDS = ("Hypothesis", "Measurement", "Success", "Pivot", "Anchor")


def load_rules():
    for line in (LIB / "banned-items.tsv").read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        rule_id, mode, scope, pattern, remedy = line.split("\t")
        yield rule_id, mode, re.compile(scope), re.compile(pattern), remedy


def options(args, value_flags, attached_shorthand=False):
    """Read named options, excluding values that are themselves option-shaped."""
    args = iter(args)
    for arg in args:
        if arg == "--":
            break
        flag, equals, value = arg.partition("=")
        if flag in value_flags:
            yield flag, value if equals else next(args, "")
        elif attached_shorthand and flag[:2] in value_flags and len(flag) > 2:
            yield flag[:2], arg[2:]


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
    for name, args in shell_commands(source, shell):
        for rule_id, mode, scope, pattern, remedy in rules:
            if mode == "config":
                continue
            for length in range(min(3, len(args)) + 1):
                command_scope = " ".join([name, *args[:length]])
                if scope.fullmatch(command_scope) and command_matches(mode, pattern, args[length:]):
                    return rule_id, remedy
    return None


def task_word(match):
    # NUL cannot occur in a shell argument. Keep literal dollars distinct until path resolution.
    word = match.group()
    if word.startswith("'"):
        return word.replace("$", "\0")
    if word.startswith('"'):
        return re.sub(r"\\.", lambda m: "\0" if m.group() == r"\$" else m.group(), word)
    return "\0" if word == r"\$" else word


def shell_commands(source, shell, depth=0, *, task_paths=False):
    for command, _ in shell["simple_commands"](source):
        if task_paths and "$" in command:
            command = shell["SHELL"].sub(task_word, command)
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
                    nested = args[index + 1].replace("\0", "$") if task_paths else args[index + 1]
                    yield from shell_commands(nested, shell, depth + 1, task_paths=task_paths)
                    break
        yield name, args


def task_body_file(value, cwd):
    if not value or value == "-" or any(char in value for char in "$`*?[]"):
        return None
    path = Path(value.replace("\0", "$"))
    if not path.is_absolute():
        if cwd is None:
            return None
        path = cwd / path
    try:
        if path.is_file():
            with path.open(encoding="utf-8") as stream:
                return stream.read(262_144)
    except (OSError, ValueError):
        pass
    return None


def literal_variables(value, source):
    """Fill in $NAME from a literal assignment in the same command. Run nothing.

    Only one earlier assignment that stands alone counts. Any other name stays as it is.
    """
    def filled(match):
        name = match.group(1) or match.group(2)
        assigned = list(re.finditer(
            rf"(?:^|[;\n])[ \t]*(?:export[ \t]+)?{name}=(\"[^\"$`\\]*\"|'[^']*'|[^\s;&|$`\"'()<>\\]*)(?=[ \t]*(?:$|[;\n]|&&))",
            source,
        ))
        use = re.search(rf"\$\{{?{name}(?!\w)", source)
        if len(assigned) != 1 or len(re.findall(rf"(?<![\w$]){name}=", source)) != 1 or not use or assigned[0].end() > use.start():
            return match.group(0)
        word = assigned[0].group(1)
        return word[1:-1] if word[:1] in {'"', "'"} else word

    return re.sub(r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))", filled, value)


def has_task_field(body, field):
    inline = rf"^[ \t>*-]*\*{{0,2}}{field}\*{{0,2}}[ \t]*:[ \t]*\*{{0,2}}[ \t]*[^ \t\r\n*_]"
    next_field = rf"[ \t>*-]*\*{{0,2}}(?:{'|'.join(TASK_FIELDS)})\*{{0,2}}[ \t]*:"
    heading = (
        rf"^#{{1,6}}[ \t]*{field}[ \t]*\r?\n(?:[ \t]*\r?\n)*"
        rf"(?!{next_field})[ \t]*[^#\s*_]"
    )
    return re.search(inline, body, re.M) or re.search(heading, body, re.M)


def missing_task_issue_fields(source, cwd):
    shell = runpy.run_path(str(LIB / "destructive-command.py"))
    if "\0" in source:
        return list(TASK_FIELDS)
    for name, args in shell_commands(source, shell, task_paths=True):
        if name == "cd":
            cwd = None
        if name != "gh issue":
            continue
        words = iter(args)
        if shell["gh_command_word"](words) not in {"create", "new"}:
            continue
        body = ""
        body_file = None
        labels = set()
        for flag, value in options(words, ISSUE_VALUE_FLAGS, attached_shorthand=True):
            if flag in {"-l", "--label"}:
                labels.update(label.strip().lower() for label in next(csv.reader([value])))
            elif flag in {"-b", "--body"}:
                body = value.replace("\0", "$")
            elif flag in {"-F", "--body-file"}:
                body_file = value
        if "tasks.md" not in labels:
            continue
        if body_file:
            body = task_body_file(literal_variables(body_file, source), cwd)
        # A heredoc can supply the body only when the command runs. Inspect
        # the submitted text without executing any shell expansion.
        if body is None:
            body = source
        missing = [field for field in TASK_FIELDS if not has_task_field(body, field)]
        if missing and not body_file and any(char in body for char in "$`"):
            missing = [field for field in TASK_FIELDS if not has_task_field(source, field)]
        if missing:
            return missing
    return []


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

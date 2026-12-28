"""Say whether a shell command leaves a process with no watch.

Reads the command on stdin and prints one word: "none" (no detached start),
"watched", "detached", "misplaced" (a watch cannot see the child), or
"unsure" (text that may run holds a start). It never
runs anything. Code is what the shell runs: top level, substitutions, the
string of `bash -c` and `eval`, a heredoc fed to a shell. Every other quoted
string and heredoc body is text. Input it cannot read raises, and the hook
blocks on any failure.
"""

import fnmatch
import os
import re
import sys

SUSPECT = re.compile(r"(?<![&<>|])&(?![&>])|\b(?:nohup|setsid|disown|coproc)\b")
STARTERS = {"nohup", "setsid", "disown", "coproc"}
SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"}
KEYWORDS = {"if", "then", "else", "elif", "fi", "while", "until", "do", "done", "!", "{", "}", "esac"}
# Wrappers run the words that follow them. The value names options that take a word.
WRAPPERS = {
    "env": "uCS", "sudo": "ugCphrtU", "doas": "uC", "exec": "a", "command": "", "builtin": "",
    "time": "of", "nice": "n", "timeout": "ks", "gtimeout": "ks", "xargs": "IEnPLsda", "stdbuf": "ioe",
    "caffeinate": "tw", "heavy-run": "", "chronic": "", "noglob": "", "nocorrect": "",
}
# Long wrapper options whose value is the next word.
LONG_VALUES = {"--user", "--group", "--chdir", "--prompt", "--host", "--role", "--type", "--unset"}
STDIN_RUNNERS = {"at", "batch", "parallel", "tmux", "screen", "crontab"}
# `-c` here is an editor command, not shell text.
EDITORS = {"vim", "nvim", "vi", "ex"}
EDITOR_SPAWNS = re.compile(r":!|system\s*\(|job_?start|jobstart|:term|termopen")
# These run argument text, or their stdin, in ways this file does not parse.
RUNNERS = {
    "tmux", "screen", "parallel", "watch", "find", "docker", "podman", "kubectl", "at", "batch",
    "script", "expect", "flock", "crontab",
}
INTERPRETERS = re.compile(r"(?:python[\d.]*|node|perl|ruby|php|lua|deno|bun|Rscript)\Z")
APPLE_SPAWNS = re.compile(r"do (?:shell )?script|run script")
# The whole word is a variable or a substitution, so its value is unknown.
DYNAMIC = re.compile(r"(?:\$\{[^}]*\}|\$\w+|\$\(.*\)|`.*`|\$[@*#?!$-]|\{\})+\Z", re.DOTALL)
SHELL_FILE = re.compile(r"(?:\A[^.]*|\.(?:sh|bash|zsh|ksh|command))\Z")
# A sed `e` command, and the substitute command whose flags may hold `e`.
SED_SUBSTITUTE = re.compile(r"(?<![a-zA-Z])s([^\w\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1([a-zA-Z0-9]*)", re.DOTALL)
SED_EXECUTE = re.compile(
    r"(?m)(?:^|[;{}])\s*(?:(?:\d+|\$|/(?:\\.|[^/])*/)(?:,(?:\d+|\$|/(?:\\.|[^/])*/))?\s*!?\s*)?e(?:\s|;|$)"
)
SPAWNS = re.compile(r"system|popen|subprocess|exec|spawn|child_process|fork|\bos\b|shell|`|%x|\$\(|__")
# Their arguments are never run. A look-alike outside the system folders is not trusted.
DATA = {
    "echo", "printf", "cat", "ls", "cd", "pwd", "tee", "mkdir", "touch", "cp", "mv", "rm", "ln",
    "head", "tail", "wc", "cut", "tr", "diff", "test", "[", "[[", "true", "false", "basename",
    "dirname", "date", "sleep", "kill", "wait", "pgrep", "curl", "grep", "rg", "sort", "uniq",
    "jq", "less", "stat", "which", "read", "local", "export", "declare", "set", "return", "exit",
}
SYSTEM_DIRS = ("/bin/", "/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/")
SAFE_GIT = {
    "commit", "add", "status", "log", "show", "diff", "push", "fetch", "pull", "switch", "checkout",
    "branch", "grep", "tag", "notes", "rev-parse", "rev-list", "ls-files", "merge-base", "blame",
    "for-each-ref", "worktree", "merge", "restore", "init", "remote", "stash", "mv", "rm",
}
# `git config` keys whose value git never runs, and the options that may precede them.
TEXT_KEYS = {"user.name", "user.email"}
CONFIG_FLAGS = {"--global", "--local", "--worktree", "--add", "--replace-all"}
# A URL with no space or shell syntax. Git downloads it and never runs it.
PLAIN_URL = re.compile(r"https?://[^\s;|`$()<>'\"\\]*")
SAFE_GH = {"pr", "issue", "run", "repo", "api", "release", "search", "label", "workflow"}
PROGRAM_VARS = re.compile(
    r"(?:.*_(?:COMMAND|CMD|EDITOR|PAGER|ASKPASS|SHELL|RSH)|EDITOR|VISUAL|PAGER|SHELL|BROWSER|LESSOPEN|BASH_ENV|ENV)\Z"
)


class Word:
    def __init__(self):
        self.text = ""  # quotes and escapes removed, expansions kept as typed
        self.quoted = False
        self.expands = False


class Command:
    def __init__(self, shell, piped):
        self.words, self.redirects, self.docs = [], [], []
        self.shell, self.piped = shell, piped


class Lexer:
    def __init__(self):
        self.commands = []
        self.shells = self.depth = 0
        self.order = []  # ("detach" | "watch" | "pwatch", shell) in source order
        self.values = {}  # bare assignments of a literal value
        self.assigned = []  # every bare assigned value

    def parse(self, source):
        self.shells += 1
        self.depth += 1
        if self.depth > 20 or self.shells > 400:
            raise ValueError("nesting")
        Scan(self, source, self.shells).list(None)
        self.depth -= 1


class Scan:
    def __init__(self, lexer, source, shell):
        self.lexer, self.s, self.i, self.shell = lexer, source, 0, shell

    def at(self, token):
        return self.s.startswith(token, self.i)

    def take(self, token):
        if not self.at(token):
            return False
        self.i += len(token)
        return True

    def list(self, closer, fed=False):
        """Read commands up to `closer`. `fed` means their stdin comes from the caller."""
        outer = self.shell
        if closer:
            self.lexer.shells += 1
            self.shell = self.lexer.shells
        command = Command(self.shell, fed)
        heredocs, cases, parens = [], 0, []

        def case_step():
            head = next((w.text for w in command.words if w.text not in KEYWORDS - {"esac"}), "")
            return (head == "case") - (head == "esac")

        def finish(piped=False):
            nonlocal command, cases, fed
            fed = fed or piped
            if command.words or command.redirects or command.docs:
                cases += case_step()
                self.lexer.commands.append(command)
                classify(self.lexer, command)
            command = Command(self.shell, fed)

        while self.i < len(self.s):
            c = self.s[self.i]
            if c in " \t\r" or self.take("\\\n"):
                self.i += c in " \t\r"
            elif c == "#":
                end = self.s.find("\n", self.i)
                self.i = len(self.s) if end < 0 else end
            elif c == "\n":
                self.i += 1
                for doc in heredocs:
                    self.heredoc(doc)
                heredocs = []
                finish()
            elif self.take("&&") or self.take("||") or self.take(";;&") or self.take(";;") or self.take(";&"):
                finish()
            elif self.at("&>"):
                self.redirect(command, heredocs)
            elif self.take("|&"):
                finish(True)
            elif self.take("&"):
                finish()
                self.lexer.order.append(("detach", self.shell))
            elif self.take("|"):
                finish(True)
            elif self.take(";"):
                finish()
            elif self.at("<(") or self.at(">("):
                fed = c == ">"
                self.i += 2
                self.list(")", fed)
                word = Word()
                word.text, word.expands = "<()", True
                command.words.append(word)
            elif c in "<>" and not (command.words and command.words[0].text == "let"):
                self.redirect(command, heredocs)
            elif c == "(":
                if self.arithmetic():
                    continue
                self.i += 1
                finish()
                parens.append((self.shell, cases))
                self.lexer.shells += 1
                self.shell = command.shell = self.lexer.shells
            elif c == ")":
                self.i += 1
                if parens and cases + case_step() <= parens[-1][1]:
                    finish()
                    self.shell = command.shell = parens.pop()[0]
                    continue
                elif parens:
                    finish()
                    continue
                elif closer == ")" and cases + case_step() <= 0:
                    if heredocs:
                        raise ValueError("heredoc without a body")
                    finish()
                    self.shell = outer
                    return
                finish()
            elif c in "<>":
                self.i += 1
            else:
                word = self.word()
                if word.text.isdigit() and self.i < len(self.s) and self.s[self.i] in "<>":
                    continue
                if word.text == "[[" and not word.quoted and all(w.text in KEYWORDS for w in command.words):
                    self.condition()
                command.words.append(word)
        if closer or heredocs:
            raise ValueError("unclosed")
        finish()

    def condition(self):
        while not self.take("]]"):
            if self.i >= len(self.s):
                raise ValueError("unclosed [[")
            if self.s[self.i] in " \t\n()&|<>!=;":
                self.i += 1
            else:
                self.word()

    def arithmetic(self):
        """Read `((expr))` as bash does: the second `(` must close right before the first."""
        if not self.at("(("):
            return False
        depth, j = 0, self.i + 1
        while j < len(self.s):
            depth += {"(": 1, ")": -1}.get(self.s[j], 0)
            if not depth:
                break
            j += 1
        if depth or self.s[j + 1 : j + 2] != ")":
            return False
        self.substitutions(self.s[self.i + 2 : j])
        self.i = j + 2
        return True

    def substitutions(self, text):
        """Parse the code in text that the shell only expands."""
        inner = Scan(self.lexer, text, self.shell)
        while inner.i < len(text):
            if text[inner.i] == "\\":
                inner.i += 2
            elif text[inner.i] == "`" or inner.at("$("):
                inner.expansion(Word())
            else:
                inner.i += 1

    def redirect(self, command, heredocs):
        if self.take("<<<"):
            self.skip_blanks()
            command.docs.append(("string", self.word().text))
            return
        if self.take("<<"):
            strip = self.take("-")
            self.skip_blanks()
            delimiter = self.word()
            if not delimiter.text:
                raise ValueError("heredoc")
            doc = {"end": delimiter.text, "quoted": delimiter.quoted, "strip": strip, "command": command}
            heredocs.append(doc)
            return
        for operator in ("&>>", "&>", ">>", ">|", ">&", "<&", "<>", ">", "<"):
            if self.take(operator):
                break
        self.skip_blanks()
        if self.at("<(") or self.at(">("):
            fed = self.at(">(")
            self.i += 2
            self.list(")", fed)
            word = Word()
            word.text, word.expands = "<()", True
        else:
            word = self.word()
        command.redirects.append((operator, word))

    def skip_blanks(self):
        while self.i < len(self.s) and self.s[self.i] in " \t":
            self.i += 1

    def heredoc(self, doc):
        lines = []
        while True:
            if self.i >= len(self.s):
                raise ValueError("unclosed heredoc")
            end = self.s.find("\n", self.i)
            end = len(self.s) if end < 0 else end
            line = self.s[self.i : end]
            self.i = end + 1
            if (line.lstrip("\t") if doc["strip"] else line) == doc["end"]:
                break
            lines.append(line)
        body = "\n".join(lines) + "\n"
        command = doc["command"]
        command.docs.append(("heredoc", body))
        if not doc["quoted"]:
            self.substitutions(body)
        heredoc_target(self.lexer, command, body)

    def word(self):
        word = Word()
        while self.i < len(self.s):
            c = self.s[self.i]
            if c in " \t\r\n;&|<>)":
                break
            if c == "(":
                if not word.text.endswith(("=", "@", "?", "*", "+", "!")):
                    break
                self.group(word)
            elif c == "\\":
                if self.s[self.i + 1 : self.i + 2] != "\n":
                    word.text += self.s[self.i + 1 : self.i + 2]
                    word.quoted = True
                self.i += 2
            elif c == "'":
                end = self.s.find("'", self.i + 1)
                if end < 0:
                    raise ValueError("unclosed quote")
                inner = self.s[self.i + 1 : end]
                # "don't; nohup x & echo can't": likely two apostrophes, not one string.
                before, after = self.s[max(self.i - 1, 0) : self.i], inner[:1]
                closes_mid_word = self.s[end + 1 : end + 2].isalpha()
                if before.isalpha() and after.isalpha() and closes_mid_word and re.search(r"[;\n]", inner) and SUSPECT.search(inner):
                    raise ValueError("apostrophes")
                word.text += inner
                word.quoted = True
                self.i = end + 1
            elif self.take("$'"):
                self.ansi(word)
            elif c == '"' or self.at('$"'):
                self.i += 1 if c == '"' else 2
                self.double(word)
            elif c in "$`":
                self.expansion(word)
            else:
                word.text += c
                self.i += 1
        return word

    def group(self, word):
        """An array value or an extended glob: words up to the matching paren."""
        start = self.i
        self.i += 1
        while not self.take(")"):
            if self.i >= len(self.s):
                raise ValueError("unclosed (")
            if self.s[self.i] in " \t\n|;<>&":
                self.i += 1
            elif self.s[self.i] == "#":
                end = self.s.find("\n", self.i)
                self.i = len(self.s) if end < 0 else end
            elif self.s[self.i] == "(":
                self.group(Word())
            else:
                self.word()
        word.text += self.s[start : self.i]

    def ansi(self, word):
        out = ""
        while self.i < len(self.s) and self.s[self.i] != "'":
            step = 2 if self.s[self.i] == "\\" else 1
            out += self.s[self.i : self.i + step]
            self.i += step
        if not self.take("'"):
            raise ValueError("unclosed quote")
        word.text += out.encode("latin-1", "backslashreplace").decode("unicode_escape")
        word.quoted = True

    def double(self, word):
        word.quoted = True
        while self.i < len(self.s):
            c = self.s[self.i]
            if c == '"':
                self.i += 1
                return
            if c == "\\":
                following = self.s[self.i + 1 : self.i + 2]
                word.text += following if following in '$`"\\' else "" if following == "\n" else c + following
                self.i += 2
            elif c in "$`":
                self.expansion(word, quoted=True)
            else:
                word.text += c
                self.i += 1
        raise ValueError("unclosed quote")

    def expansion(self, word, quoted=False):
        start = self.i
        if self.take("`"):
            code = ""
            while self.i < len(self.s) and self.s[self.i] != "`":
                if self.s[self.i] == "\\" and self.s[self.i + 1 : self.i + 2] in ('`', "\\", "$"):
                    self.i += 1
                code += self.s[self.i]
                self.i += 1
            if not self.take("`"):
                raise ValueError("unclosed backtick")
            self.lexer.parse(code)
        elif self.take("$("):
            self.i -= 1
            if not self.arithmetic():
                self.i += 1
                self.list(")")
        elif self.take("${"):
            inner = Word()
            while not self.take("}"):
                if self.i >= len(self.s):
                    raise ValueError("unclosed ${")
                c = self.s[self.i]
                if c == "\\":
                    self.i += 2
                elif c == "'" and not quoted:
                    self.i = self.s.index("'", self.i + 1) + 1
                elif c == '"':
                    self.i += 1
                    self.double(inner)
                elif c in "$`":
                    self.expansion(inner, quoted)
                else:
                    self.i += 1
        else:
            self.i += 1
            if not re.match(r"[\w@*#?!$-]", self.s[self.i : self.i + 1]):
                word.text += "$"
                return
            self.i += 1
            while self.i < len(self.s) and self.s[start + 1].isidentifier() and re.match(r"\w", self.s[self.i]):
                self.i += 1
        word.text += self.s[start : self.i]
        word.expands = True


def base(text):
    return text.rsplit("/", 1)[-1]


def takes_word(flag, values):
    """True when the next word is this option's value: `-u bob`, `-iu bob`, `--user bob`."""
    if flag.startswith("--"):
        return bool(values) and flag in LONG_VALUES
    for at, letter in enumerate(flag[1:], 1):
        if letter in values:
            return at == len(flag) - 1
    return False


def program(command):
    """The words from the program that runs, past assignments and wrappers."""
    words, i, assigned = command.words, 0, []
    while i < len(words):
        text = words[i].text
        if re.match(r"[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=", text):
            assigned.append(text)
        elif text == "function":
            i += 1
        elif base(text) == "env" and (split := flag_value(words[i:], r"-S\Z|--split-string\Z")):
            runner = Word()
            runner.text = "eval"
            return [runner, split], assigned
        elif text in KEYWORDS:
            pass
        elif base(text) in WRAPPERS:
            name = base(text)
            values = WRAPPERS[name]
            j = i + 1
            while j < len(words) and words[j].text.startswith("-") and words[j].text != "--":
                flag = words[j].text
                if name == "command" and flag in ("-v", "-V"):
                    return [], assigned
                j += 2 if takes_word(flag, values) else 1
            j += j < len(words) and words[j].text == "--"
            if name in ("timeout", "gtimeout"):
                j += 1
            if j >= len(words):
                break
            i = j
            continue
        else:
            break
        i += 1
    return words[i:], assigned


def classify(lexer, command):
    words, assigned = program(command)
    if words and (name := re.fullmatch(r"\$\{?(\w+)\}?(/.*)?", words[0].text)) and name[1] in lexer.values:
        head = Word()
        head.text = lexer.values[name[1]] + (name[2] or "")
        words = [head, *words[1:]]
    command.program, command.assigned = words, assigned
    if not words:
        if command.words and command.words[0].text in ("}", "done", "fi", "esac"):
            command.program = command.words[:1]
        for value in assigned:
            key, text = value.split("=", 1)
            lexer.assigned.append(text)
            if re.fullmatch(r"[\w./~+-]+", text):
                lexer.values[key] = text
            else:
                lexer.values.pop(key, None)
        return
    name = base(words[0].text)
    if name in STARTERS:
        lexer.order.append(("detach", command.shell))
    elif name == "wait":
        lexer.order.append(("watch", command.shell))
    elif name == "pgrep" or (name == "kill" and len(words) > 1 and words[1].text == "-0"):
        lexer.order.append(("pwatch", command.shell))
    for code in runs(command):
        lexer.parse(code)
    for kind, text in command.docs:
        if kind == "string" and reads_stdin_as_shell(command):
            lexer.parse(text)


def shell_at(words):
    """Index of the first word that names a shell or ssh, when the program may run it."""
    if not words or base(words[0].text) in DATA | EDITORS | {"git", "gh"} or INTERPRETERS.match(base(words[0].text)):
        return None
    for index, word in enumerate(words):
        if base(word.text) in SHELLS | {"ssh"} or word.text in ("$SHELL", "${SHELL}"):
            return index
    return None


def opens_shell(words):
    """`su`, or `sudo -s` / `-i` with no command: a shell that reads its input."""
    head = base(words[0].text)
    if head == "su":
        return command_string(words) is None and not any(w.text in ("--version", "--help") for w in words)
    if head not in ("sudo", "doas"):
        return False
    for word in words[1:]:
        if word.text in ("--shell", "--login"):
            return True
        if re.match(r"-[A-Za-z]", word.text):
            for letter in word.text[1:]:
                if letter in WRAPPERS[head]:
                    break
                if letter in "si":
                    return True
    return False


def remote_words(words):
    """What `ssh` runs on the other side, split as the remote shell splits it."""
    rest = [w.text for w in words]
    while rest and rest[0].startswith("-"):
        if len(rest.pop(0)) == 2 and rest and re.match(r"[^-]*[=/]|\d+$", rest[0]):
            rest.pop(0)
    remote = Command(0, False)
    for text in " ".join(rest[1:]).split():
        word = Word()
        word.text = text
        remote.words.append(word)
    return program(remote)[0]


def syntax_check(words):
    """`bash -n` reads the code and runs none of it."""
    at = shell_at(words)
    if at is None:
        return False
    for word in words[at + 1 :]:
        if not word.text.startswith("-"):
            return False
        if re.fullmatch(r"-[a-zA-Z]*n[a-zA-Z]*", word.text):
            return True
    return False


def command_string(words):
    """The code after a shell's -c: the first word after it that is no option."""
    for index, word in enumerate(words):
        if re.match(r"-[A-Za-z]*c\Z|--command\Z", word.text):
            rest = words[index + 1 :]
            while rest and rest[0].text.startswith(("-", "+")):
                flag = rest.pop(0).text
                if flag == "--":
                    break
                if flag in ("-o", "+o", "-O", "+O") and rest:
                    rest.pop(0)
            return rest[0] if rest else None
    return None


def flag_value(words, pattern):
    for index, word in enumerate(words[:-1]):
        if re.match(pattern, word.text):
            return words[index + 1]
    return None


def runs(command):
    """The strings this command hands to a shell, as far as they are visible."""
    words = command.program
    name = base(words[0].text)
    out = []
    if name == "eval":
        out.append(" ".join(w.text for w in words[1:]))
    elif name in ("trap", "alias"):
        out += [w.text.split("=", 1)[-1] if name == "alias" else w.text for w in words[1:]]
    elif name == "ssh":
        rest = [w for w in words[1:]]
        while rest and rest[0].text.startswith("-"):
            flag = rest.pop(0).text
            if len(flag) == 2 and flag[1] in "bcDEeFIiJLlmOopQRSWw" and rest:
                rest.pop(0)
        out.append(" ".join(w.text for w in rest[1:]))
    elif name not in DATA | EDITORS | {"git", "gh"} and not INTERPRETERS.match(name) and not syntax_check(words):
        at = shell_at(words)
        value = command_string(words[at or 0 :])
        if at is None and value is not None:
            before = words[: words.index(value)]
            if any(INTERPRETERS.match(base(w.text)) for w in before) and name not in RUNNERS:
                value = None
        elif at is None:
            value = flag_value(words, r"--eval\Z|--exec\Z")
        if value is not None:
            out.append(value.text)
    return out


def tainted(word, anywhere):
    """A dynamic word can carry a start: a variable from anywhere, a substitution from its own text."""
    if not DYNAMIC.match(word.text):
        return False
    if word.text.startswith(("$(", "`")) and not re.search(r"\$[\w{@*]", word.text):
        return bool(SUSPECT.search(word.text))
    return anywhere


def opaque(command, texts, scripts_hold):
    """True when the command runs code this file cannot read and a start may be in it."""
    words = command.program
    if not words or syntax_check(words):
        return False
    head = base(words[0].text)
    anywhere = any(SUSPECT.search(t) for t in texts)
    if opens_shell(words):
        fed = command.piped or any(op.startswith("<") for op, _ in command.redirects)
        return anywhere and fed and not command.docs
    if command.piped and anywhere and head in STDIN_RUNNERS:
        return True
    if DYNAMIC.match(words[0].text):
        own = [w.text for w in words[1:]] + [body for _, body in command.docs]
        starters = any(re.search(r"\b(?:nohup|setsid|disown)\b", a) for a in command.values)
        reads_stdin = len(words) == 1 or words[1].text.startswith("-")
        return starters or any(SUSPECT.search(t) for t in own) or command.piped and reads_stdin and anywhere
    if head in ("source", "."):
        path = words[1].text if len(words) > 1 else ""
        return anywhere and (not path or bool(DYNAMIC.match(path)) or path.startswith(("/dev/", "<(")))
    if head in ("eval", "ssh"):
        if any(w.expands and tainted(w, anywhere) for w in words[1:]):
            return True
        # `ssh host` with no command runs its stdin.
        return head == "ssh" and anywhere and reads_stdin_as_shell(command) and not command.docs
    at = shell_at(words)
    if at is None:
        return False
    code = command_string(words[at:])
    if code is not None:
        return (code.expands or code.text == "{}") and tainted(code, anywhere)
    anywhere = scripts_hold
    scripts = [w for w in words[at + 1 :] if not w.text.startswith(("-", "+")) and w.text not in ("pipefail", "errexit")]
    if scripts and "-s" not in [w.text for w in words[at + 1 :]]:
        path = scripts[0].text
        return anywhere and (path.startswith(("/dev/", "<(")) or bool(DYNAMIC.match(path)))
    if any(w.text in ("--version", "--help") for w in words[at + 1 :]):
        return False
    fed = command.piped or any(op.startswith("<") for op, _ in command.redirects)
    return anywhere and not command.docs and (at == 0 or fed)


def reads_stdin_as_shell(command):
    words = command.program
    if words and opens_shell(words):
        return True
    at = shell_at(words) if words else None
    if at is None:
        return False
    if base(words[at].text) == "ssh":
        remote = remote_words(words[at + 1 :])
        return not remote or opens_shell(remote) or shell_at(remote) is not None
    if command_string(words[at:]) is not None:
        return False
    rest = [w.text for w in words[at + 1 :]]
    return "-s" in rest or not [t for t in rest if not t.startswith(("-", "+")) and t != "pipefail"]


def heredoc_target(lexer, command, body):
    """Code in a heredoc: fed to a shell, or an interpreter whose use is unclear."""
    words = getattr(command, "program", None)
    if words is None:
        words = program(command)[0]
        command.program = words
    if not words:
        return
    if reads_stdin_as_shell(command):
        lexer.parse(body)
        return
    name = base(words[0].text)
    if INTERPRETERS.match(name):
        for word in words[1:]:
            if word.text == "-":
                break
            if not word.text.startswith("-") or word.text in ("-c", "-e", "-m"):
                command.unclear = bool(SUSPECT.search(body))
                break
    elif name == "osascript":
        command.unclear = bool(APPLE_SPAWNS.search(body) and SUSPECT.search(body))
    elif name in RUNNERS and SUSPECT.search(body):
        command.unclear = True


def git_text_only(words, texts):
    i = 1
    while i < len(words):
        text = texts[i]
        if text in ("-C", "--git-dir", "--work-tree", "--namespace"):
            i += 2
        elif text == "-c" and i + 1 < len(words):
            if SUSPECT.search(texts[i + 1]) or texts[i + 1].lower().startswith("alias."):
                return False
            i += 2
        elif text.startswith(("-c", "--config-env")):
            return False
        elif text.startswith("-"):
            i += 1
        else:
            break
    if i >= len(words):
        return False
    if texts[i] == "config":
        rest = [t for t in texts[i + 1 :] if t not in CONFIG_FLAGS]
        return len(rest) == 2 and rest[0].lower() in TEXT_KEYS
    if texts[i] == "clone":
        # An option can hand git a program, so only a URL may hold the hit.
        rest = texts[i + 1 :]
        if any(re.match(r"-[A-Za-z]*u|--u", t) for t in rest):
            return False
        return all(PLAIN_URL.fullmatch(t) for t in rest if SUSPECT.search(t))
    if texts[i] not in SAFE_GIT:
        return False
    for word in words[i + 1 :]:
        if word.text == "--":
            return texts[i] not in ("fetch", "pull", "push")
        flag = word.text.split("=", 1)[0]
        if texts[i] == "grep" and (flag.startswith("--open") or flag.startswith("-O")):
            return False
        if flag.startswith("--") and len(flag) > 3:
            if any(full.startswith(flag[2:]) for full in ("upload-pack", "receive-pack", "exec")):
                return False
        elif texts[i] == "pull" and re.match(r"-[A-Za-z]*x", flag) and not word.quoted:
            return False
    return True


def sed_executes(args):
    scripts, expression = [], False
    for index, arg in enumerate(args):
        if arg in ("-e", "--expression") and index + 1 < len(args):
            scripts.append(args[index + 1])
            expression = True
        elif arg.startswith("--expression="):
            scripts.append(arg.split("=", 1)[1])
            expression = True
    if not expression:
        scripts = [a for a in args if not a.startswith("-")][:1]
    script = "\n".join(scripts)
    if any("e" in match[2] for match in SED_SUBSTITUTE.finditer(script)):
        return True
    return bool(SED_EXECUTE.search(SED_SUBSTITUTE.sub("s///", script)))


def may_run_text(command):
    """True when a quoted argument or assignment holds a start this program could run."""
    words = getattr(command, "program", [])
    for value in command.assigned:
        key, text = value.split("=", 1)
        if words and SUSPECT.search(text):
            if PROGRAM_VARS.match(key) or re.search(r"&\s*(?:;|$)|\b(?:nohup|setsid|disown)\b\s", text):
                return True
    if not words:
        return False
    texts = [w.text for w in words]
    hits = [w for w in words[1:] if SUSPECT.search(w.text)]
    head, name = words[0].text, base(words[0].text)
    if not hits:
        return False
    if "/" in head and name in DATA | {"git", "gh"} and not head.startswith(SYSTEM_DIRS):
        return True
    if name == "git":
        return not git_text_only(words, texts)
    if name == "gh":
        sub = texts[1] if len(texts) > 1 else ""
        # A repository selector can precede the action. Only skip it for
        # PR creation, since repo clone can forward arguments to Git.
        if sub in ("--repo", "-R") and texts[3:5] == ["pr", "create"]:
            return False
        if sub.startswith("--repo=") and texts[2:4] == ["pr", "create"]:
            return False
        return sub not in SAFE_GH or (sub == "repo" and "--" in texts)
    if name == "sed":
        return sed_executes(texts[1:])
    if name in ("awk", "gawk", "mawk"):
        program_text = " ".join(texts[1:])
        return bool(re.search(r"system\s*\(|print[^;}\n]*\|(?!\|)|(?<!\|)\|\s*getline|\|&", program_text))
    if name == "rg":
        return any(t.startswith("--pre") for t in texts)
    if name in EDITORS:
        return bool(EDITOR_SPAWNS.search("\n".join(texts[1:])))
    if name == "osascript":
        script = "\n".join(texts[1:])
        return bool(APPLE_SPAWNS.search(script))
    if name == "find":
        ran = [base(texts[i + 1]) for i, t in enumerate(texts[:-1]) if t in ("-exec", "-execdir", "-ok", "-okdir")]
        return any(program_name not in DATA for program_name in ran)
    if name not in RUNNERS | DATA:
        name = next((base(t) for t in texts if INTERPRETERS.match(base(t))), name)
    if INTERPRETERS.match(name):
        code = flag_value(words, r"-[A-Za-z]*[ce]\Z|--eval\Z|--print\Z")
        return code is not None and bool(SUSPECT.search(code.text) and SPAWNS.search(code.text))
    if name in DATA or name in ("eval", "trap", "alias", "ssh"):
        return False
    if name in RUNNERS:
        return True
    # A shell's -c string is parsed as code, so only its other words remain.
    return False


def written_files(command):
    """(name, body) of each file this command writes. A body of None cannot be read."""
    words = getattr(command, "program", [])
    name = base(words[0].text) if words else ""
    body = "".join(body for kind, body in command.docs if kind == "heredoc") or None
    files = [w.text for op, w in command.redirects if ">" in op and not w.text.isdigit()]
    if name == "tee":
        files += [w.text for w in words[1:] if not w.text.startswith("-")]
    elif name == "dd":
        files += [w.text[3:] for w in words[1:] if w.text.startswith("of=")]
    elif name in ("echo", "printf"):
        body = " ".join(w.text for w in words[1:]).replace("\\n", "\n")
    elif name not in ("cat", "") and words[0].text not in KEYWORDS:
        return []
    if body is not None and not SUSPECT.search(body):
        return []
    return [(base(f), body) for f in files if f and not f.startswith("/dev/")]


def script_of(command):
    """The file a shell or `source` runs, "" for stdin, None for no shell."""
    words = command.program
    if syntax_check(words):
        return None
    if base(words[0].text) in ("source", "."):
        return words[1].text if len(words) > 1 else ""
    at = shell_at(words)
    if at is None or base(words[at].text) == "ssh":
        return None
    if command_string(words[at:]) is not None:
        return None
    rest = [w.text for w in words[at + 1 :]]
    scripts = [t for t in rest if not t.startswith(("-", "+")) and t not in ("pipefail", "errexit")]
    if scripts and "-s" not in rest:
        return scripts[0]
    return next((w.text for op, w in command.redirects if op == "<"), "")


def may_be_chosen(lexer, name, script, piped):
    """Can a shell we cannot follow (`bash "$F"`, a glob, a pipe) pick this file?"""
    if SHELL_FILE.search(name) or any(name in value for value in lexer.assigned):
        return True
    # `*.md`, `$(ls *.md)`, `$(echo body.md)`
    if any(fnmatch.fnmatch(name, base(part)) for part in re.findall(r"[^\s()\"'`|;]+", script)):
        return True
    for command in lexer.commands:
        words = getattr(command, "program", [])
        if not words:
            continue
        head = base(words[0].text)
        if head == "for" or piped and head == "cat":
            if any(fnmatch.fnmatch(name, base(w.text)) for w in words[1:]):
                return True
    return False


def files_run(lexer, written):
    """Bodies of the written files that a step of the same call may run as shell."""
    files = [name for name, _ in written]
    ran, moved = set(), False
    for command in lexer.commands:
        words = getattr(command, "program", [])
        if not words:
            continue
        head = words[0].text
        name = base(head)
        mentioned = [w.text for w in words[1:]] + [w.text for op, w in command.redirects if "<" in op]
        named = {f for f in files if any(base(text) == f for text in mentioned)}
        script = script_of(command)
        if name in files and ("/" in head or head in files):
            ran.add(name)
        if script is not None:
            if base(script) in files:
                ran.add(base(script))
            elif (script and (DYNAMIC.match(script) or "*" in script)) or (not script and command.piped):
                ran.update(f for f in files if may_be_chosen(lexer, f, script, not script))
        at = shell_at(words)
        code = [w.text for w in words[1:]] if name == "eval" else []
        if at is not None and (value := command_string(words[at:])):
            code.append(value.text)
        ran.update(f for f in files for text in code if f in text)
        if name in ("eval", "xargs") or name in RUNNERS:
            ran.update(named)
        elif named and name in ("cp", "mv", "ln", "install", "rsync"):
            moved = True
        elif named and name not in DATA | {"git", "gh", "chmod"} and not INTERPRETERS.match(name):
            ran.update(f for f in named if SHELL_FILE.search(f))
    if moved and any(shell_at(getattr(c, "program", [])) is not None for c in lexer.commands):
        ran.update(files)
    return [body for name, body in written if name in ran]


def judge(source):
    lexer = Lexer()
    lexer.parse(source)
    written = [f for c in lexer.commands for f in written_files(c)]
    unread = False
    ran = files_run(lexer, written) if written else []
    for body in ran:
        if body is None:
            unread = True
        else:
            lexer.parse(body)
    seen = None
    for kind, shell in lexer.order:
        if kind == "detach":
            seen = seen or shell
        elif seen and (kind == "pwatch" or shell == seen):
            return "watched"
    if seen:
        # A check before the start or a wait in another shell cannot cover it.
        return "misplaced" if any(kind != "detach" for kind, _ in lexer.order) else "detached"
    texts = [w.text for c in lexer.commands for w in c.words] + [body for c in lexer.commands for _, body in c.docs]
    if unread and any(SUSPECT.search(t) for t in texts):
        return "unsure"
    notes = {body for name, body in written if not SHELL_FILE.search(name) and body not in ran}
    held = [w.text for c in lexer.commands for w in c.words]
    held += [body for c in lexer.commands for _, body in c.docs if body not in notes]
    scripts_hold = any(SUSPECT.search(t) for t in held)
    for command in lexer.commands:
        if getattr(command, "unclear", False) or may_run_text(command):
            return "unsure"
        command.values = lexer.assigned
        if getattr(command, "program", None) and opaque(command, texts, scripts_hold):
            return "unsure"
    return "none"


if __name__ == "__main__":
    print(judge(sys.stdin.buffer.read().decode("utf-8", "surrogateescape")))

"""Read a literal draft from one supported posting command without running it."""

import json
import os
import re
import shlex
import sys
from pathlib import Path


# Quotes and escapes are opaque to separators and output redirects.
# Keep literal arguments intact and reject syntax that could supply a draft.
QUOTED = r"""(?:'[^']*'|"(?:[^"\\$\x60]|\\[^$\x60\n])*")"""
WORD_ATOM = rf"""(?:{QUOTED}|\\[^\n]|[^ \t\r\n;|&<>()'"\\$\x60#{{}}*?\[])"""
ASSIGNMENTS = re.compile(rf"^(?:[ \t\r]*[A-Za-z_][A-Za-z0-9_]*={WORD_ATOM}*[ \t\r]+)+")
OUTPUT_OPERATOR = r"(?:(?:(?<![^ \t\r\n;|&])[0-9]+)?(?:>>|>\||>)|&>>?)"
OUTPUT_REDIRECT = rf"{OUTPUT_OPERATOR}[ \t]*(?:&(?:[0-9]+|-)|{WORD_ATOM}+)(?=[ \t\r\n;|&<>]|$)"
SHELL_TOKEN = re.compile(
    rf"(?P<quote>{QUOTED})|(?P<escape>\\[\s\S])|(?P<output>{OUTPUT_REDIRECT})"
    r"|(?P<separator>&&|\|\||[;\n|])"
    r"""|(?P<unclear>["'$\x60#&<>(){}*?\[~])"""
)
CONTROL_WORDS = {
    "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done",
    "case", "esac", "select", "function", "!",
}


def command_words(command):
    # Remove assignments while their names and equals signs are still unquoted.
    return shlex.split(ASSIGNMENTS.sub("", command, count=1))


def split_commands(command):
    commands = []
    start = 0
    pieces = []
    needs_command = False
    for token in SHELL_TOKEN.finditer(command):
        kind = token.lastgroup
        if kind == "unclear":
            raise ValueError("unsupported shell syntax")
        if kind in ("separator", "output") or token[0] == "\\\n":
            pieces.append(command[start:token.start()])
            start = token.end()
            if kind == "output":
                pieces.append(" ")
            if kind == "separator":
                words = command_words("".join(pieces))
                if words:
                    commands.append(words)
                    needs_command = token[0] in ("&&", "||", "|")
                elif token[0] != "\n":
                    raise ValueError("unexpected command separator")
                pieces.clear()
    words = command_words("".join(pieces) + command[start:])
    if words:
        commands.append(words)
    elif needs_command:
        raise ValueError("missing command after separator")
    return commands


def skip_repo_option(words):
    if not words:
        return words
    if words[0] in ("-R", "--repo"):
        return words[2:]
    if words[0].startswith(("-R", "--repo=")):
        return words[1:]
    return words


def post_arguments(words):
    if len(words) < 2:
        return None
    if words[0] not in ("chat", "slack"):
        return github_arguments(words)
    if words[1:3] == ["draft", "save"]:
        return words[0], words[3:]
    if words[1] == "draft" and len(words) > 2 and not words[2].startswith("-"):
        return None
    if words[1] in ("send", "post", "reply", "draft", "save-draft"):
        return words[0], words[2:]
    return None


def github_arguments(words):
    if words[0] != "gh":
        return None
    words = skip_repo_option(words[1:])
    if not words or words[0] not in ("pr", "issue"):
        return None
    actions = ("comment", "review") if words[0] == "pr" else ("comment",)
    words = skip_repo_option(words[1:])
    if words and words[0] in actions:
        return "gh", words[1:]
    return None


def draft_argument(kind, args):
    flags = {"-m", "--message", "--text"} if kind != "gh" else {"-b", "--body", "-F", "--body-file"}
    drafts = []
    words = iter(args)
    for word in words:
        if word == "--":
            break
        key, equals, value = word.partition("=")
        if key in flags:
            drafts.append((key, value if equals else next(words, "")))
        elif kind == "gh" and word.startswith(("-b", "-F")):
            drafts.append((word[:2], word[2:]))
    return drafts[0] if len(drafts) == 1 else ("", "")


def read_draft(command, cwd):
    commands = split_commands(command)
    if any(words[0] in CONTROL_WORDS for words in commands):
        return ""
    posts = [post for words in commands if (post := post_arguments(words)) is not None]
    if len(posts) != 1:
        return ""
    flag, draft = draft_argument(*posts[0])
    if draft and posts[0][0] != "gh":
        check_chat(draft, posts[0][0])
    if flag in ("-F", "--body-file"):
        if not draft or draft == "-":
            return ""
        path = Path(draft)
        if not path.is_absolute():
            directory = Path(cwd)
            if len(commands) != 1 or not directory.is_absolute():
                return ""
            path = directory / path
        if not path.is_file():
            return ""
        with path.open(encoding="utf-8", errors="replace") as body:
            return body.read(32768)
    return draft[:32768]



def glossary():
    terms = {}
    familiar = set()
    paths = [Path(__file__).with_name("draft-glossary.json")]
    if os.getenv("AGENTBREW_DRAFT_GLOSSARY"):
        paths.append(Path(os.environ["AGENTBREW_DRAFT_GLOSSARY"]).expanduser())
    for path in paths:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError
        for term, replacement in data.items():
            if replacement is None and term.isupper():
                familiar.add(term)
                continue
            if not term.strip() or not isinstance(replacement, str) or not replacement.strip():
                raise ValueError
            terms[term.lower()] = replacement
    return terms, familiar


def plain_language(sentence, terms, explained):
    if len(sentence.split()) > 25:
        return "Split this sentence into sentences of at most 25 words."
    prose = re.sub(r"https?://\S+|<[^>]+>|[@#][\w-]+|\x60[^\x60]+\x60", " ", sentence)
    for term, replacement in terms.items():
        if re.search(r"(?<!\w)" + re.escape(term) + r"(?!\w)", prose, re.I):
            return f"Replace '{term}' with '{replacement}'."
    for match in re.finditer(r"(?<![\w-])[A-Z]{3,}(?![\w-])", prose):
        term = match[0]
        if term in explained:
            continue
        before, after = prose[:match.start()], prose[match.end():]
        if (re.search(r"\b[A-Za-z]+\s+[A-Za-z]+\s+\($", before) and after.startswith(")")
                or re.match(r"\s+\([a-zA-Z][^()]* [^()]+\)", after)):
            explained.add(term)
        else:
            return f"Spell out {term} on first use."


PROMISE = re.compile(
    r"\b(?:i|we)(?:['’]ll|\s+will)\s+(?!(?:not|never)\b)[a-z]+", re.I
)
PROMISE_CLAUSE = re.compile(PROMISE.pattern + r"[^,;]*?(?=[,;]|\b(?:and|but)\b|$)", re.I)
# In a promise sentence, a trigger clause about the future is not a claim.
PAST = re.compile(
    r"\b(?:was|were|done|completed|finished|ended|passed|failed|succeeded|shipped|deployed|merged|fixed|resolved)\b", re.I
)
TRIGGER_CLAUSE = re.compile(r"\b(?:when|once|after|if)\b[^,;]*?(?=[,;]|\b(?:and|but)\b|$)", re.I)
MONTH = r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
DAY = r"\d{1,2}(?:st|nd|rd|th)?"
TIMING = re.compile(
    r"\b(?:"
    r"(?:when|once|after|before|if|as soon as)\s+\w+"
    r"|today|tomorrow|tonight|now|immediately|noon|midnight"
    r"|(?:mon|tues|wednes|thurs|fri|satur|sun)day|mon|tues?|wed|thur?s?|fri|sat|sun"
    r"|(?:this|next)\s+(?:morning|afternoon|evening|week|month)"
    r"|(?:by|at)\s+(?:the\s+)?end of (?:the )?(?:day|week|month)"
    r"|(?:in|within)\s+(?:\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
    r"\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?)"
    r"|(?:at|by) \d{1,2}|\d{1,2}:\d{2}|\d{1,2}\s*[ap]m"
    r"|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?"
    rf"|{DAY} {MONTH}|{MONTH} {DAY}"
    r")\b", re.I
)


def promise_timing(sentence):
    prose = re.sub(r"https?://\S+", "", sentence)
    if PROMISE.search(prose) and not TIMING.search(prose):
        return "Say when you will act. Add a time, date or trigger to this promise."


STATUS = re.compile(
    r"\b(?:status|update|done|complete[ds]?|finished|ended|passed|failed|green|red|"
    r"ready|succeeded|shipped|deployed|merged|fixed|resolved|running|in progress)\b", re.I
)


def running(check):
    if "pid" in check:
        pid = check["pid"]
        if type(pid) is not int or pid <= 0 or "file" in check:
            raise ValueError
        try:
            os.kill(pid, 0)  # Check existence without sending a signal.
        except PermissionError:
            return True
        except ProcessLookupError:
            return False
        return True
    path = Path(check["file"])
    if not path.is_absolute() or not path.is_file() or path.stat().st_size > 65536:
        raise ValueError
    state = json.loads(path.read_text(encoding="utf-8"))["status"]
    if state in ("queued", "pending", "requested", "waiting", "in_progress", "running", "open"):
        return True
    if state in ("completed", "success", "failed", "cancelled", "closed", "done"):
        return False
    raise ValueError


def claimed(sentence):
    if not PROMISE.search(sentence):
        return sentence
    rest = PROMISE_CLAUSE.sub(" ", sentence)
    return TRIGGER_CLAUSE.sub(lambda m: m[0] if PAST.search(m[0]) else " ", rest)


def status_hold(sentences):
    if not os.getenv("AGENTBREW_DRAFT_CHECKS"):
        return
    # Match both the topic and the status outside promises in the same sentence.
    statements = (claimed(s) for s in sentences if not s.endswith("?"))
    reports = [s for s in statements if STATUS.search(s)]
    if not reports:
        return
    checks = json.loads(os.environ["AGENTBREW_DRAFT_CHECKS"])
    if not isinstance(checks, list):
        raise ValueError
    for check in checks:
        topic = check["topic"]
        if not isinstance(topic, str) or not topic.strip():
            raise ValueError
        pattern = re.compile(r"(?<!\w)" + re.escape(topic) + r"(?!\w)", re.I)
        if any(pattern.search(s) for s in reports) and running(check):
            return f"Wait for {topic} to finish. Check the result and rewrite the status."


def mention_hold(tool, prose):
    raw = os.getenv("AGENTBREW_DRAFT_MENTIONS")
    if not raw:
        return
    config = json.loads(raw).get(tool)
    if not config or not config.get("format"):
        return
    template = config["format"]
    if not isinstance(template, str) or "{id}" not in template:
        raise ValueError
    recipients = config["notify"]
    if any(not name.strip() or not user_id.strip() for name, user_id in recipients.items()):
        raise ValueError

    # Match names in prose only. Keep the original tags for the ID check.
    plain = re.sub(
        r"(?m)^[ \t]*>.*|\x60[^\x60\n]*\x60|<[^>\n]+>|https?://\S+"
        r"|\b[\w.+-]+@[\w.-]+|@[\w.-]+/\S+|/[^\s/]+(?:/\S*)?",
        " ", prose,
    )
    for name, user_id in recipients.items():
        if not re.search(r"(?<!\w)" + re.escape(name) + r"(?!\w)", plain, re.I):
            continue
        tag = template.replace("{id}", user_id)
        if tag in prose:
            continue
        if template == "<@{id}>" and re.search(r"<@" + re.escape(user_id) + r"\|[^>\n]+>", prose):
            continue
        return f"Use a real mention for {name}."


def check_chat(text, tool):
    # Return advice on stdout. Reserve exit 2 for an actual hold.
    prose = re.sub(r"(?ms)^ *(`{3,}|~{3,})[^\n]*\n.*?^ *\1 *$", "", text)
    mention_advice = None
    try:
        missing = mention_hold(tool, prose)
    except (ValueError, KeyError, AttributeError):
        mention_advice = "chat:Fix AGENTBREW_DRAFT_MENTIONS for this chat tool."
    else:
        if missing:
            print(missing)
            sys.exit(2)
    sentences = re.split(r"(?<=[.!?])\s+|\n+", prose.strip())
    try:
        hold = status_hold(sentences)
    except (OSError, ValueError, KeyError, TypeError, OverflowError):
        print("chat:Refresh the local status record or fix AGENTBREW_DRAFT_CHECKS before reporting.")
        sys.exit(0)
    if hold:
        print(hold)
        sys.exit(2)
    if mention_advice:
        print(mention_advice)
        sys.exit(0)
    for sentence in sentences:
        reason = promise_timing(sentence)
        if reason:
            print("chat:" + reason, sentence)
            sys.exit(0)
    try:
        terms, explained = glossary()
    except (OSError, ValueError, RuntimeError):
        print("chat:Fix the draft glossary. Use a readable JSON object of terms and replacements.")
        sys.exit(0)
    for sentence in sentences:
        reason = plain_language(sentence, terms, explained)
        if reason:
            print("chat:" + reason)
            sys.exit(0)
    print("chat:")
    sys.exit(0)


if __name__ == "__main__":
    if sys.argv[1] == "--chat":
        check_chat(sys.stdin.read(), sys.argv[2])
    try:
        draft = read_draft(sys.stdin.read(), sys.argv[1])
        if draft:
            sys.stdout.write("github:" + draft)
    except (OSError, ValueError):
        pass

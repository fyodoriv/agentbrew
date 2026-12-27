"""G13: print the Claude failure percentage and volume, without call text."""

import re
import shlex
import sqlite3
from pathlib import Path


# Mask literal arguments before looking for shell operators. Decline unknown
# syntax, including substitutions, redirects, pipelines and unmatched quotes.
LITERAL = re.compile(r"'[^'\n]*'|" r'"(?:[^"\\$`\n]|\$[A-Za-z_]\w*(?!\w))*"')
UNSAFE = re.compile(r"""['"\\|<>#$()`]""")
SEPARATOR = re.compile(r"&&|[;\n]")
SETUP = re.compile(r"(?:cd|echo)(?:\s+.*)?|[A-Za-z_]\w*=\S*")
COUNT = re.compile(r"(?:grep|rg)\s+(?:--count|-[iEHFhnsvwx]*c[iEHFhnsvwx]*)\s+\S.*")
# A variable ends only at its real end. Another end lets the pattern split a name
# in many ways, and a failed match then takes exponential time.
# The three answers below count only for a call with one real step. Before it,
# accept `cd` to a literal folder, variable assignments and `timeout N`. Any other
# compound, pipe or substitution can hide a failure, so the call stays one.
WORD = r"""(?:'[^'\n]*'|"(?:[^"\\$`\n]|\$(?:\{\w+\}|\w+(?!\w)))*"|\$(?:\{\w+\}|\w+(?!\w))|[^\s'"\\|&;<>()`$#])+"""
FOLDER = r"""(?:'[^'\n]*'|"[^"\\$`\n]*"|[^\s'"\\|&;<>()`$#*?]+)"""
ASSIGN = rf"[A-Za-z_]\w*=(?:{WORD})?"
ONE_STEP = re.compile(
    rf"(?:(?:cd[ \t]+{FOLDER}|{ASSIGN})[ \t]*(?:&&|;|\n)\s*)*"
    rf"(?:{ASSIGN}[ \t]+)*(?:timeout[ \t]+\d+[ \t]+)?"
    rf"(?P<step>{WORD}(?:[ \t]+{WORD})*)(?:[ \t]+2>(?:&1|/dev/null))?"
)
OPERATORS = {"&&", "||", ";", ";;", "&", "|", "|&", "(", ")", "<", ">", ">>"}
PENDING = re.compile(r"(?m)^[^\t\n]+\tpending\t")
# The whole output of a conflict starts with the tree id.
CONFLICT = re.compile(r"(?s)\A[0-9a-f]{40,64}\n.*^CONFLICT \(", re.MULTILINE)
# Every line of a failed check is a finding, a warning or an exempt block.
REPORT = re.compile(r"[^\n]+?: (?:(?:Hypothesis|Measurement|Success|Pivot|Anchor|Exempt): .+|exempt \(.*\))")
FINDING = re.compile(r"[^\n]+?: (?:Hypothesis|Measurement|Success|Pivot|Anchor|Exempt): (?!warning:).+")


def one_step(command):
    """The words of the only real step of a call, or an empty list."""
    # The pattern sees operators and substitutions joined to a word; shlex does not.
    match = ONE_STEP.fullmatch(command.strip())
    if not match:
        return []
    try:
        words = shlex.split(match["step"])
    except ValueError:
        return []
    return [] if OPERATORS.intersection(words) else words


def finding(command, output):
    """A status-1 answer of the only step: a merge conflict or a check finding."""
    words = one_step(command)
    if words[:1] == ["node"] and words[1:2] and words[1].endswith("check-preregistration.mjs"):
        lines = output.split("\n")
        return all(map(REPORT.fullmatch, lines)) and any(map(FINDING.fullmatch, lines))
    if words[:1] != ["git"]:
        return False
    args = words[3:] if words[1:2] == ["-C"] else words[1:]
    return args[:2] == ["merge-tree", "--write-tree"] and len(args) > 2 and bool(CONFLICT.search(output))


def expected(command, result):
    if not isinstance(command, str) or not isinstance(result, str):
        return False
    status, _, output = result.partition("\n")
    if status == "Exit code 8":
        return one_step(command)[:3] == ["gh", "pr", "checks"] and bool(PENDING.search(output))
    if status != "Exit code 1":
        return False
    output = re.sub(r"\n?Shell cwd was reset to [^\n]*\s*$", "", output).strip()
    if finding(command, output):
        return True
    masked = LITERAL.sub("ARG", command.strip())
    if UNSAFE.search(masked):
        return False
    *setup, last = (part.strip() for part in SEPARATOR.split(masked))
    if "&" in last or any("&" in part or not SETUP.fullmatch(part) for part in setup):
        return False
    if COUNT.fullmatch(last):
        return output == "0"
    if setup:
        return False
    simple = re.fullmatch(r"(rg|grep|diff|test|\[)\s+.+", last)
    return bool(simple and (not output or simple[1] == "diff"))


def main():
    database = Path.home() / ".agentsview/sessions.db"
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=20) as db:
        db.create_function("expected", 2, expected, deterministic=True)
        db.execute("begin")
        fresh, = db.execute("select julianday('now') - julianday(max(started_at)) <= 1 from sessions").fetchone()
        if not fresh:
            return 1
        # Keep the original cohort. Missing evidence stays an error. A repeated
        # result cannot multiply a call or override a conflicting error.
        failed, calls = db.execute("""
            select sum(case
              when t.observed_outcome is not 'errored' then 0
              when t.tool_name = 'Bash' and (
                select min(expected(json_extract(case when json_valid(t.input_json)
                    then t.input_json end, '$.command'), e.content))
                from tool_result_events e
                where e.session_id = t.session_id and e.tool_use_id = t.tool_use_id
                  and e.status = 'errored'
              ) = 1 then 0
              else 1 end), count(*)
            from tool_calls t where t.session_id in (
              select id from sessions where agent = 'claude'
                and started_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-14 days'))
        """).fetchone()
    if not calls:
        return 1
    # Whole numbers round a half up everywhere. SQLite versions disagree about 3.05.
    tenths = (2000 * failed + calls) // (2 * calls)
    print(f"{tenths // 10}.{tenths % 10}", calls)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

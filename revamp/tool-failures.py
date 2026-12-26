"""G13: print the Claude failure percentage and volume, without call text."""

import re
import sqlite3
from pathlib import Path


# Mask literal arguments before looking for shell operators. Decline unknown
# syntax, including substitutions, redirects, pipelines and unmatched quotes.
LITERAL = re.compile(r"'[^'\n]*'|" r'"(?:[^"\\$`\n]|\$[A-Za-z_]\w*)*"')
UNSAFE = re.compile(r"""['"\\|<>#$()`]""")
SEPARATOR = re.compile(r"&&|[;\n]")
SETUP = re.compile(r"(?:cd|echo)(?:\s+.*)?|[A-Za-z_]\w*=\S*")
COUNT = re.compile(r"(?:grep|rg)\s+(?:--count|-[iEHFhnsvwx]*c[iEHFhnsvwx]*)\s+\S.*")
CHECKS = re.compile(r"(?:^|[;&|\n])\s*gh\s+pr\s+checks\b(?:[^;&|\n]|[0-9]>&[0-9])*$")


def expected(command, result):
    if not isinstance(command, str) or not isinstance(result, str):
        return False
    status, _, output = result.partition("\n")
    if status == "Exit code 8":
        return bool(CHECKS.search(command) and re.search(r"\bpending\b", output))
    if status != "Exit code 1":
        return False
    output = re.sub(r"\n?Shell cwd was reset to [^\n]*\s*$", "", output).strip()
    masked = LITERAL.sub("ARG", command.strip())
    if UNSAFE.search(masked):
        return False
    *setup, last = (part.strip() for part in SEPARATOR.split(masked))
    if "&" in last or any("&" in part or not SETUP.fullmatch(part) for part in setup):
        return False
    if COUNT.fullmatch(last) and output:
        # Only simple echoes can explain extra output. Keep diagnostics.
        lines = output.splitlines()
        echoes = sum(part.split()[0] == "echo" for part in setup)
        return len(lines) == echoes + 1 and lines[-1] == "0"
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
        percent, calls = db.execute("""
            select round(100.0 * sum(case
              when t.observed_outcome is not 'errored' then 0
              when t.tool_name = 'Bash' and (
                select min(expected(json_extract(case when json_valid(t.input_json)
                    then t.input_json end, '$.command'), e.content))
                from tool_result_events e
                where e.session_id = t.session_id and e.tool_use_id = t.tool_use_id
                  and e.status = 'errored'
              ) = 1 then 0
              else 1 end) / count(*), 1), count(*)
            from tool_calls t where t.session_id in (
              select id from sessions where agent = 'claude'
                and started_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-14 days'))
        """).fetchone()
    if not calls:
        return 1
    print(percent, calls)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

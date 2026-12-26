"""G13: print the Claude failure percentage and volume, without call text."""

import re
import sqlite3
from pathlib import Path


# Match a final count stage, never a zero printed by an arbitrary failed build.
COUNT = re.compile(r"(?:^|[|;\n])\s*(?:grep|rg)\s+-(?:[a-zA-Z]*c[a-zA-Z]*|-count)\s+[^\n;|&]*$")
CHECKS = re.compile(r"(?:^|[;&|\n])\s*gh\s+pr\s+checks\b(?:[^;&|\n]|[0-9]>&[0-9])*$")
SIMPLE = re.compile(r"(rg|grep|diff|test|\[)\s+[^;&|\n`$<>]+")


def expected(command, result):
    if not isinstance(command, str) or not isinstance(result, str):
        return False
    status, _, output = result.partition("\n")
    if status == "Exit code 8":
        return bool(CHECKS.search(command) and re.search(r"\bpending\b", output))
    if status != "Exit code 1":
        return False
    output = re.sub(r"\n?Shell cwd was reset to [^\n]*\s*$", "", output).strip()
    if output.splitlines()[-1:] == ["0"] and COUNT.search(command):
        return True
    simple = SIMPLE.fullmatch(command.strip())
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
        failures, calls = db.execute("""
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
    print(f"{100 * failures / calls:.1f} {calls}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/bin/bash
set -euo pipefail
here=$(dirname "$0")
# shellcheck source=./stdin-json.sh
source "$here/stdin-json.sh"
hook_python -S - "$here/session-cost.py" <<'PY'
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory

with TemporaryDirectory() as tmp:
    viewer = Path(tmp, ".agentsview", "sessions.db")
    viewer.parent.mkdir()
    db = sqlite3.connect(viewer)
    db.executescript("""
        create table sessions(id, project, agent, started_at, ended_at, relationship_type, parent_session_id);
        insert into sessions values
          ('a','demo','claude',date('now','-2 days'),datetime('now','start of day','-2 days','+1 hour'),null,null),
          ('b','scratch','codex',date('now','-1 day'),datetime('now','start of day','-1 day','+30 minutes'),'subagent','a'),
          ('c','demo','codex',date('now','-1 day'),null,null,null),
          ('old','excluded','claude',date('now','-20 days'),null,null,null),
          ('other','excluded','other',date('now'),null,null,null);
        create table messages(session_id, model, claude_message_id, claude_request_id, token_usage);
    """)
    usage = json.dumps(dict(input_tokens=10, cache_creation_input_tokens=2,
                            cache_read_input_tokens=40, output_tokens=8))
    db.executemany("insert into messages values (?, 'model', ?, ?, ?)",
                   [('a','m','r',usage), ('a','m','r',usage), ('b','','',usage)])
    db.commit()
    db.close()
    facts = Path(tmp, "agentbrew", "chat-facts.sqlite3")
    env = dict(os.environ, HOME=tmp, XDG_STATE_HOME=tmp)

    def report(n):
        return subprocess.check_output([sys.executable, "-I", sys.argv[1], "--merged-prs", str(n)],
                                       env=env, text=True).splitlines()

    assert 'tokens_per_merged_pr=NA' in report(0)[-1]
    assert not facts.exists()
    facts.parent.mkdir()
    db = sqlite3.connect(facts)
    db.executescript("""
        create table facts(session_id, failures, refusals);
        insert into facts values ('a',2,1), ('b',1,1), ('old',99,99);
    """)
    db.close()
    before = [path.read_bytes() for path in (viewer, facts)]
    lines = report(3)
    assert len(lines) == 5, lines
    assert lines[1].split()[0] == 'demo'
    assert lines[1].split()[2:] == '2 1.50 24 80 16 3 2 2 2'.split(), lines
    assert lines[2].split()[2:] == '1 0.00 0 0 0 NA NA 0 0'.split(), lines
    assert lines[3].split() == 'TOTAL - 3 1.50 24 80 16 3 2 2 2'.split(), lines
    assert lines[4] == 'merged_prs=3 tokens_per_merged_pr=40.00', lines
    assert before == [path.read_bytes() for path in (viewer, facts)]
    print("session-cost fixture passed")
PY

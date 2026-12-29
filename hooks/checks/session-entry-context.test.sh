#!/bin/bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/home/.config/agentbrew/scripts" "$fixture/repo/.git" "$fixture/repo/nested" "$fixture/plain"
printf '# Fixture\n' > "$fixture/repo/AGENTS.md"
printf 'hooks: []\n' > "$fixture/repo/Agentfile.yaml"
helper="$fixture/home/.config/agentbrew/scripts/load-project-context.sh"
cp "$here/../../templates/scripts/load-project-context.sh" "$helper"
script="$here/session-entry-context.sh"

# The hook deadline is 0.75 s. A busy Mac can pass it before a healthy hook
# prints, so output cases use a long deadline and never time the hook. The
# timeout cases run on their own.
generous=20
invoke() {
  printf '%s' "$1" | env -u BASH_ENV -u ENV HOME="$fixture/home" \
    SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS="${DEADLINE-$generous}" /bin/bash "$script"
}

# shellcheck disable=SC2016
grep -qxF 'my $deadline = 0.75;' "$here/../lib/session-entry-context.pl" \
  || { echo 'default hook deadline is no longer 0.75 s' >&2; exit 1; }

payload="$(jq -nc --arg cwd "$fixture/repo/nested" '{hook_event_name:"SessionStart",cwd:$cwd}')"
bypassed="$(HOOK_BYPASS_SESSION_ENTRY_CONTEXT=1 invoke "$payload")"
[[ -z "$bypassed" ]]
check_hook() {
  python3 - "$script" "$fixture/home" "$payload" "$1" <<'PY'
import json
import os
import subprocess
import sys
import time
environment = dict(os.environ, HOME=sys.argv[2], SESSION_ENTRY_CONTEXT_DEADLINE_SECONDS="2" if sys.argv[4] == "timed-out" else "20")
environment.pop("BASH_ENV", None)
environment.pop("ENV", None)
started = time.monotonic()
result = subprocess.run(
    ["/bin/bash", sys.argv[1]], input=sys.argv[3].encode(), env=environment, capture_output=True, timeout=60
)
elapsed = time.monotonic() - started
assert result.returncode == 0, result.stderr
out = result.stdout
if sys.argv[4] == "timed-out":
    assert out == b""
    sys.exit(0)
assert len(out) <= 2048
context = json.loads(out)["hookSpecificOutput"]
assert context["hookEventName"] == "SessionStart"
text = context["additionalContext"]
assert len(text) <= 384 and "load-project-context @" not in text
assert "AGENTS.md" in text and "Agentfile.yaml" in text
if sys.argv[4] in ("linked", "distinct"):
    assert ("CLAUDE.md" in text) == (sys.argv[4] == "distinct")
assert "memory_search" in text
assert "memory_bootstrap_profile" not in text and "get_bootstrap_profile" not in text
print(f"{sys.argv[4]} hook subprocess: {elapsed:.3f}s (not asserted: wall time depends on load)")
PY
}
check_hook successful
ln -s AGENTS.md "$fixture/repo/CLAUDE.md"
check_hook linked
unlink "$fixture/repo/CLAUDE.md"
printf '# Other guide\n' > "$fixture/repo/CLAUDE.md"
check_hook distinct
rm "$fixture/repo/CLAUDE.md"

plain="$(jq -nc --arg cwd "$fixture/plain" '{hook_event_name:"SessionStart",cwd:$cwd}')"
[ -z "$(invoke "$plain")" ]
[ -z "$(invoke '{invalid')" ]
[ -z "$(invoke '{"hook_event_name":"Stop"}')" ]

mkdir -p "$fixture/repo/tools"
cat > "$fixture/repo/tools/SessionContextFixture.pm" <<'PM'
package SessionContextFixture;
BEGIN {
    open my $marker, '>', "$ENV{HOME}/ambient-module-ran" or die $!;
    print {$marker} 'ran';
    close $marker;
}
1;
PM
result="$(PERL5OPT=-MSessionContextFixture PERL5LIB="$fixture/repo/tools" PERLLIB="$fixture/repo/tools" invoke "$payload")"
if [ -f "$fixture/home/ambient-module-ran" ]; then
  echo 'ambient Perl module ran before the adapter' >&2
  exit 1
fi
printf '%s' "$result" | python3 -c 'import json,sys; assert "AGENTS.md" in json.load(sys.stdin)["hookSpecificOutput"]["additionalContext"]'

cp "$helper" "$fixture/original-helper"
# Count decoded characters, including the fixed rules and line separators.
cat > "$helper" <<'SH'
#!/bin/bash
echo "load-project-context @ fixture"
echo "  測.md"
cat "$HOME/entry"
echo
echo "Read every listed file."
SH
prefix='Use memory_search before decisions. Reminder only.
At repo root run bash ~/.config/agentbrew/scripts/load-project-context.sh. Read all listed files. Over 500 lines: TOC, first/last 100 lines and needed sections. Directories: index or first 3 files. Follow Markdown links and @imports to depth 2.
  測.md'
for size in 383 384 385 3000; do
  python3 - "$fixture/home/entry" "$size" "$prefix" <<'PYTHON'
import pathlib, sys
prefix = sys.argv[3]
entry = "  " + "💡" * (int(sys.argv[2]) - len(prefix) - 6) + ".md"
pathlib.Path(sys.argv[1]).write_text(entry + "\n", encoding="utf-8")
PYTHON
  result="$(invoke "$payload")"
  printf '%s' "$result" | python3 -c '
import json, pathlib, sys
raw = sys.stdin.buffer.read()
assert len(raw) + 1 <= 2048
text = json.loads(raw)["hookSpecificOutput"]["additionalContext"]
prefix = sys.argv[3]
entry = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8").rstrip()
full = prefix + "\n" + entry
assert len(full) == int(sys.argv[2])
assert text == (full if len(full) <= 384 else prefix), repr(text)
' "$fixture/home/entry" "$size" "$prefix"
done

# Slow helper: finishes after 1.5 s. The 0.75 s default deadline must give
# empty output; a longer deadline must give the context. Load only delays the
# hook, so the empty result cannot flip to output.
cat > "$helper" <<'SH'
#!/bin/bash
sleep 1.5
printf 'slow helper listing\n'
SH
[ -z "$(DEADLINE="" invoke "$payload")" ]
[ -z "$(DEADLINE=999 invoke "$payload")" ]
[ -z "$(DEADLINE=abc invoke "$payload")" ]
[ -z "$(DEADLINE=0 invoke "$payload")" ]
printf '%s' "$(DEADLINE=20 invoke "$payload")" | python3 -c 'import json,sys; assert "slow helper listing" in json.load(sys.stdin)["hookSpecificOutput"]["additionalContext"]'

# Hung helper at the default deadline: empty output.
cat > "$helper" <<'SH'
#!/bin/bash
sleep 30
SH
[ -z "$(DEADLINE="" invoke "$payload")" ]

# Hung helper with a child: empty output and no running child. The 2 s
# deadline leaves time for the helper to record the child before the timeout.
cat > "$helper" <<'SH'
#!/bin/bash
sleep 30 &
printf '%s' "$!" > "$HOME/child.pid"
wait
SH
check_hook timed-out
child="$(cat "$fixture/home/child.pid")"
state="$(ps -o stat= -p "$child" 2>/dev/null || true)"
case "$state" in ''|*Z*) ;; *) echo 'timed-out helper left a running child' >&2; exit 1 ;; esac
rm "$helper"
[ -z "$(invoke "$payload")" ]

# A repo over the Codex rules limit gets one line with its size and the repair.
cp "$fixture/original-helper" "$helper"
context() {
  invoke "$payload" | python3 -c 'import json,sys; print(json.load(sys.stdin)["hookSpecificOutput"]["additionalContext"])'
}
warned() { context | grep -F 'Codex reads only' || true; }
size_file() { python3 -c 'import sys; open(sys.argv[1], "w").write("x" * int(sys.argv[2]))' "$1" "$2"; }
repair='Move details to docs and keep AGENTS.md under 10,000 bytes.'
size_file "$fixture/repo/AGENTS.md" 32768
[ -z "$(warned)" ]
size_file "$fixture/repo/AGENTS.md" 32769
[ "$(warned)" = "Codex reads only 32768 bytes of rules; this repo's are 32769. $repair" ]
context | grep -qF 'AGENTS.md'
mkdir -p "$fixture/home/.codex"
size_file "$fixture/home/.codex/AGENTS.md" 10000
size_file "$fixture/repo/AGENTS.md" 30000
[ "$(warned)" = "Codex reads only 32768 bytes of rules; global plus this repo's are 40023. $repair" ]
printf 'project_doc_max_bytes = 65_536 # raised\n[other]\nproject_doc_max_bytes = 1\n' > "$fixture/home/.codex/config.toml"
[ -z "$(warned)" ]
printf 'project_doc_max_bytes = 0\n' > "$fixture/home/.codex/config.toml"
[ -z "$(warned)" ]
rm "$fixture/home/.codex/config.toml" "$fixture/home/.codex/AGENTS.md"
# A nested folder's own rules count too.
size_file "$fixture/repo/AGENTS.md" 20000
size_file "$fixture/repo/nested/AGENTS.md" 20000
[ "$(warned)" = "Codex reads only 32768 bytes of rules; this repo's are 40000. $repair" ]
printf '%s\n' 'session-entry-context: registered cases passed'

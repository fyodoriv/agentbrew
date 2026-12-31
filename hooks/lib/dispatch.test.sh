#!/bin/bash
# Test fixture for hooks/dispatch.sh and its shims (lib/dispatch-shims.sh,
# lib/dispatch-merge.jq). Run: bash dispatch.test.sh
#
# Builds a deployed layout in a scratch folder (dispatch.sh, lib/, fake checks)
# and checks the contract in docs/hook-protocol.md "Hook dispatcher".
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOKS="$(cd "$HERE/.." && pwd)"
FAIL=0
fail() { echo "FAIL $1"; FAIL=1; }

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/dispatch-test.XXXXXX")"
SCRATCH="$(cd "$SCRATCH" && pwd -P)"
trap 'rm -rf "$SCRATCH"' EXIT
# Its own TMPDIR, so the test can see the dispatcher's staged files and no other run's.
mkdir -p "$SCRATCH/tmp"
export TMPDIR="$SCRATCH/tmp"
D="$SCRATCH/deploy"
mkdir -p "$D/lib"
cp "$HOOKS/dispatch.sh" "$D/dispatch.sh"
cp "$HOOKS"/lib/*.sh "$HOOKS"/lib/*.jq "$D/lib/" 2>/dev/null
export HOOK_DECISIONS_LOG="$SCRATCH/decisions.jsonl"
export HOOK_REPORT_ONLY_FILE=/dev/null
unset HOOK_SESSION_ID BASH_ENV ENV

EVENT='{"session_id":"sess-1","hook_event_name":"PreToolUse","tool_name":"Bash","cwd":"/work","tool_input":{"command":"git status"}}'

# A check: a header that loads the libs the way a real check does, then the body.
check() { # id body
  {
    printf '#!/bin/bash\nset -euo pipefail\n__D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\n'
    printf 'source "$__D/lib/stdin-json.sh"\nsource "$__D/lib/verdict.sh"\n'
    printf '%s\n' "$2"
  } >"$D/$1.sh"
}

check allow-a 'INPUT="$(read_hook_stdin)"; verdict_allow allow-a "fine"'
check allow-b 'INPUT="$(read_hook_stdin)"; verdict_allow allow-b "fine"'
check block-b 'INPUT="$(read_hook_stdin)"; verdict_block block-b "no way — use the other tool"'
check fail-1 'echo "check crashed" >&2; exit 1'
check early-exit 'echo started >>"$__D/ran.txt"; exit 0; echo never >>"$__D/ran.txt"'
check ctx-a 'cat >/dev/null; printf "%s\n" "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"additionalContext\":\"note A\"}}"'
check ctx-b 'cat >/dev/null; printf "%s\n" "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"additionalContext\":\"note B\",\"permissionDecision\":\"deny\"}}"'
check perm-allow 'cat >/dev/null; printf "%s\n" "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"allow\"}}"'
check mutate-1 'cat >/dev/null; printf "%s\n" "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"updatedInput\":{\"command\":\"git status --short\"}}}"'
check mutate-2 'IN="$(cat)"; printf "%s\n" "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"updatedInput\":{\"command\":\"$(printf "%s" "$IN" | jq -r .tool_input.command) -b\"}}}"'
check reader 'IN="$(cat)"; printf "%s\n" "$(printf "%s" "$IN" | jq -r .tool_input.command)" >"$__D/seen.txt"'
check leaky 'LEAK=1; cd /; export EXPORTED_LEAK=1; echo "$PWD" >"$__D/leak-pwd.txt"'
check no-leak 'echo "${LEAK:-unset}/${EXPORTED_LEAK:-unset}/$PWD" >"$__D/no-leak.txt"'
check args 'echo "args=$#" >"$__D/args.txt"'
check logs-place 'INPUT="$(read_hook_stdin)"; log_decision logs-place would-block check'
check logs-ascii 'INPUT="$(read_hook_stdin)"; HOOK_TOOL_NAME=Bash HOOK_EVENT_NAME=PreToolUse verdict_allow logs-ascii "a \"quoted\" reason \\ end"'
check logs-unicode 'INPUT="$(read_hook_stdin)"; verdict_allow logs-unicode "dash — and ü"'
check logs-multiline 'INPUT="$(read_hook_stdin)"; verdict_allow logs-multiline "line one
line two"'
check json-get-twice 'INPUT="$(read_hook_stdin)"; printf "%s|%s|%s\n" "$(json_get "$INPUT" .tool_name)" "$(json_get "$INPUT" .tool_input.command)" "$(json_get "$INPUT" .tool_input.missing)" >"$__D/json-get.txt"'
check json-get-other 'INPUT="$(read_hook_stdin)"; printf "%s\n" "$(json_get "{\"tool_name\":\"Other\"}" .tool_name)" >"$__D/json-get-other.txt"'
check fronted 'echo script-ran >>"$__D/fronted-ran.txt"; exit 0'
check not-fronted 'echo script-ran >>"$__D/not-fronted-ran.txt"; exit 0'

# Run the dispatcher: sets OUT, ERR and RC.
run() { # event args...
  local event="$1"
  shift
  OUT="$(printf '%s' "$event" | bash "$D/dispatch.sh" "$@" 2>"$SCRATCH/err")"
  RC=$?
  ERR="$(cat "$SCRATCH/err")"
}

expect() { # label got want
  [ "$2" = "$3" ] || { fail "$1: got [$2], want [$3]"; }
}

# 1. Allow: exit 0, nothing printed.
run "$EVENT" allow-a allow-b
expect "two allows exit" "$RC" 0
expect "two allows print nothing" "$OUT$ERR" ""

# 2. A block ends the run: exit 2, that check's message on stderr, later checks do not run.
rm -f "$D/ran.txt"
run "$EVENT" allow-a block-b early-exit
expect "block exits 2" "$RC" 2
expect "block message" "$ERR" "[hook block-b] no way — use the other tool"
[ ! -e "$D/ran.txt" ] || fail "a check after a block ran"

# 2b. Answers printed before a block reach the agent too: it reads no JSON on exit 2.
run "$EVENT" ctx-a ctx-b perm-allow block-b early-exit
expect "block after answers exits 2" "$RC" 2
expect "block message, then earlier answers" "$ERR" "$(printf '[hook block-b] no way — use the other tool\nnote A\nnote B')"
expect "nothing on stdout with a block" "$OUT" ""

# 3. A crash (exit 1) is not a block: the run goes on and the error shows. With nothing to print the code is kept.
rm -f "$D/ran.txt"
run "$EVENT" fail-1 early-exit
expect "crash keeps exit code" "$RC" 1
expect "crash stderr" "$ERR" "check crashed"
expect "check after a crash ran" "$(cat "$D/ran.txt" 2>/dev/null)" "started"

# 4. A check's `exit` ends only that check.
rm -f "$D/ran.txt"
run "$EVENT" early-exit early-exit
expect "exit in a check ends only the check" "$(cat "$D/ran.txt")" "$(printf 'started\nstarted')"

# 5. One printed object passes through unchanged; several merge.
run "$EVENT" ctx-a
expect "single object unchanged" "$OUT" '{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"note A"}}'
run "$EVENT" ctx-a ctx-b perm-allow
expect "merge exit" "$RC" 0
expect "merged additionalContext" "$(printf '%s' "$OUT" | jq -r .hookSpecificOutput.additionalContext)" "$(printf 'note A\n\nnote B')"
expect "strictest permission wins" "$(printf '%s' "$OUT" | jq -r .hookSpecificOutput.permissionDecision)" "deny"
expect "merged output is one object" "$(printf '%s' "$OUT" | jq -s length)" "1"
run "$EVENT" perm-allow ctx-a
expect "allow stays allow" "$(printf '%s' "$OUT" | jq -r .hookSpecificOutput.permissionDecision)" "allow"
# Output with JSON and a crash: exit 0 so the agent reads the JSON.
run "$EVENT" fail-1 ctx-a
expect "json beats crash code" "$RC" 0

# 6. updatedInput changes the input of the checks after it, in order.
run "$EVENT" mutate-1 reader mutate-2
expect "later check sees the rewrite" "$(cat "$D/seen.txt")" "git status --short"
expect "rewrites chain in order" "$(printf '%s' "$OUT" | jq -r .hookSpecificOutput.updatedInput.command)" "git status --short -b"

# 7. Each check starts clean: no variable, directory, export or argument leaks between checks.
run "$EVENT" leaky no-leak
expect "state does not leak" "$(cat "$D/no-leak.txt")" "unset/unset/$PWD"
run "$EVENT" args
expect "a check gets no arguments" "$(cat "$D/args.txt")" "args=0"
[ "$(cd "$D" && pwd)" = "$D" ] || fail "scratch folder moved"

# 8. A bad id and a missing script are reported and skipped.
run "$EVENT" "../evil" no-such-check allow-a
expect "bad ids exit" "$RC" 0
case "$ERR" in *"not a check id: ../evil"*"no script for check no-such-check"*) ;; *) fail "bad ids not named: $ERR" ;; esac

# 9. The decision log: same rows with and without the fast path; rows carry the session id.
for mode in 1 0; do
  : >"$HOOK_DECISIONS_LOG"
  HOOK_DISPATCH_FAST_LOG=$mode run "$EVENT" logs-ascii logs-unicode logs-multiline
  eval "rows_$mode=\"\$(jq -c 'del(.timestamp)' \"\$HOOK_DECISIONS_LOG\")\""
done
# shellcheck disable=SC2154 # rows_0 and rows_1 are set by the eval above
expect "fast and lib log rows agree" "$rows_1" "$rows_0"
expect "three rows" "$(printf '%s\n' "$rows_1" | wc -l | tr -d ' ')" 3
expect "row has session id" "$(printf '%s\n' "$rows_1" | head -1 | jq -r .sessionId)" "sess-1"
expect "row keeps quotes and backslash" "$(printf '%s\n' "$rows_1" | head -1 | jq -r .reason)" 'a "quoted" reason \ end'
expect "row has tool name and event" "$(printf '%s\n' "$rows_1" | head -1 | jq -r '.toolName + "/" + .event')" "Bash/PreToolUse"
expect "row keeps non-ASCII" "$(printf '%s\n' "$rows_1" | sed -n 2p | jq -r .reason)" "dash — and ü"
expect "row keeps newline" "$(printf '%s\n' "$rows_1" | sed -n 3p | jq -r .reason)" "$(printf 'line one\nline two')"

for mode in 1 0; do
  : >"$HOOK_DECISIONS_LOG"
  HOOK_DISPATCH_FAST_LOG=$mode run "$(jq -c '.tool_use_id = "call_1"' <<<"$EVENT")" logs-place
  expect "dispatcher call ID (fast=$mode)" "$(jq -r .placeId "$HOOK_DECISIONS_LOG")" call_1
done

# 10. json_get answers from the cache for this event and asks jq for anything else.
run "$EVENT" json-get-twice json-get-other
expect "cached json_get" "$(cat "$D/json-get.txt")" "Bash|git status|"
expect "other input not cached" "$(cat "$D/json-get-other.txt")" "Other"

# 11. Input with a trailing newline, and a tool_input that is not an object, still run.
run "$EVENT
" allow-a
expect "trailing newline" "$RC$OUT" 0
run '{"tool_name":"Bash","tool_input":"text"}' allow-a
expect "odd tool_input" "$RC$OUT" 0

# 12. --front: a binary that answers (exit 0) ends that check without its script; exit 75 runs the script.
cat >"$SCRATCH/front" <<'FRONT'
#!/bin/bash
# Fake agentbrew-hook: `run <id>` with AGENTBREW_HOOK_NATIVE=only.
[ "${AGENTBREW_HOOK_NATIVE:-}" = only ] || exit 99
[ -n "${AGENTBREW_HOOK_SCRIPTS_DIR:-}" ] || exit 98
cat >/dev/null
echo "$2" >>"$FRONT_LOG"
case "$2" in fronted) exit 0 ;; *) exit 75 ;; esac
FRONT
chmod +x "$SCRATCH/front"
export FRONT_LOG="$SCRATCH/front.log"
: >"$FRONT_LOG"
rm -f "$D/fronted-ran.txt" "$D/not-fronted-ran.txt"
run "$EVENT" --front "$SCRATCH/front" fronted not-fronted
expect "front exit" "$RC" 0
expect "front was asked in order" "$(tr '\n' ' ' <"$FRONT_LOG")" "fronted not-fronted "
[ ! -e "$D/fronted-ran.txt" ] || fail "script ran for a fronted check"
expect "no front answer runs the script" "$(cat "$D/not-fronted-ran.txt")" "script-ran"
# A front that is missing or not executable is skipped.
run "$EVENT" --front "$SCRATCH/no-front" not-fronted
expect "missing front exit" "$RC" 0

# 13. Libs that cannot load: each check runs as `bash <check>`, with the same verdicts.
rm -rf "$SCRATCH/broken"
mkdir -p "$SCRATCH/broken"
cp "$D/dispatch.sh" "$D"/*.sh "$SCRATCH/broken/" 2>/dev/null
mkdir -p "$SCRATCH/broken/lib"
cp "$D"/lib/* "$SCRATCH/broken/lib/"
printf 'return 1\n' >"$SCRATCH/broken/lib/dispatch-shims.sh"
OUT="$(printf '%s' "$EVENT" | bash "$SCRATCH/broken/dispatch.sh" allow-a block-b 2>"$SCRATCH/err")"
RC=$?
expect "shims that fail: still a block" "$RC" 2
expect "shims that fail: same message" "$(cat "$SCRATCH/err")" "[hook block-b] no way — use the other tool"
rm -f "$SCRATCH/broken/lib/stdin-json.sh"
OUT="$(printf '%s' "$EVENT" | bash "$SCRATCH/broken/dispatch.sh" allow-a 2>"$SCRATCH/err")"
RC=$?
expect "no libs: exit" "$RC" 1
case "$(cat "$SCRATCH/err")" in *stdin-json.sh*) ;; *) fail "no libs: the check's own error is lost: $(cat "$SCRATCH/err")" ;; esac

# 14. Staged input files are removed.
leftover=0
for f in "$TMPDIR"/agentbrew-dispatch.*; do [ -e "$f" ] && leftover=$((leftover + 1)); done
expect "no staged files left" "$leftover" 0

# 16. A check that saves its caller's PATH before it sources the libs gets the PATH the
# dispatcher was given, not the one the libs set up for the dispatcher.
printf '#!/bin/bash\nCALLER_PATH="$PATH"\n__D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nsource "$__D/lib/stdin-json.sh"\nprintf "%%s\\n" "$CALLER_PATH" >"$__D/caller-path.txt"\n' >"$D/path-saver.sh"
printf '%s' "$EVENT" | PATH="$HOOKS/lib:/usr/bin:/bin:/opt/homebrew/bin" bash "$D/dispatch.sh" path-saver 2>/dev/null
expect "a check sees its caller's PATH" "$(cat "$D/caller-path.txt")" "$HOOKS/lib:/usr/bin:/bin:/opt/homebrew/bin"

# 15. A TMPDIR that does not exist or is not a folder falls back to /tmp; the check still runs.
for bad in "$SCRATCH/no-such-folder" "$SCRATCH/decisions.jsonl.notdir"; do
  : >"$SCRATCH/decisions.jsonl.notdir"
  OUT="$(printf '%s' "$EVENT" | TMPDIR="$bad" bash "$D/dispatch.sh" allow-a block-b 2>"$SCRATCH/err")"
  RC=$?
  expect "bad TMPDIR (${bad##*/}): still a block" "$RC" 2
  expect "bad TMPDIR (${bad##*/}): same message" "$(cat "$SCRATCH/err")" "[hook block-b] no way — use the other tool"
done

if [ "$FAIL" = 0 ]; then
  echo "dispatch: all ok"
else
  exit 1
fi

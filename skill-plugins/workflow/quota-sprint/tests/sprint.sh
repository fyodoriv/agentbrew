#!/usr/bin/env bash
set -euo pipefail
unset BASH_ENV ENV
here=$(cd "$(dirname "$0")/../scripts" && pwd)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export SPRINT_DIR="$temp/run" CODEX_SESSIONS="$temp/logs" MODEL=fixture MAX_WORKERS=1 PATH="$temp/bin:$PATH"
export CLOCK=1800000000 STATUS=waiting MESSAGE="Which test?" CALLS="$temp/calls"
mkdir -p "$temp/bin" "$CODEX_SESSIONS/2027/01/15"
cat > "$CODEX_SESSIONS/2027/01/15/session.jsonl" <<'JSON'
{"timestamp":"2027-01-15T08:00:00Z","payload":{"rate_limits":{"primary":{"window_minutes":300,"resets_at":1800000500,"used_percent":90},"secondary":{"window_minutes":10080,"resets_at":1800001200,"used_percent":23}}}}
JSON
cat > "$temp/bin/date" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
echo "$CLOCK"
STUB
cat > "$temp/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'issue list') echo '[{"number":1,"assignees":[]},{"number":2,"assignees":[]}]' ;;
  'api repos/example/project/issues/'*)
    [[ $3 == --hostname && $4 == github.com ]]
    case "${2##*/}" in
      1) echo '{"number":1,"state":"closed","repository_url":"https://api.github.com/repos/example/project"}' ;;
      2|8) printf '{"number":%s,"state":"open","repository_url":"https://api.github.com/repos/example/project"}\n' "${2##*/}" ;;
      3) exit 1 ;;
      4) echo null ;;
      5) echo '{"number":5,"state":"open","repository_url":"https://api.github.com/repos/example/project","pull_request":{}}' ;;
      6) echo '{"number":6,"state":"open","repository_url":"https://api.github.com/repos/example/other"}' ;;
      7) echo '{"number":8,"state":"open","repository_url":"https://api.github.com/repos/example/project"}' ;;
      *) exit 1 ;;
    esac ;;
  'api rate_limit') [[ ${GH_OFFLINE:-0} == 0 ]] && echo '4800' ;;
  *) exit 1 ;;
esac
STUB
cat > "$temp/bin/orca" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$CALLS"
case "$1 $2" in
  'repo list') echo '{"result":{"repos":[{"gitRemoteIdentity":{"canonicalKey":"github.com/example/project"},"id":"repo-id"}]}}' ;;
  'worktree create') echo '{"ok":true,"result":{"worktree":{"path":"/fixture/worktree","instanceId":"fixture-id"}}}' ;;
  'agent list') if [[ -n ${MANY:-} ]]; then
    jq -n '{result:{agents:[range(1;11)|{kind:"chat",agent:"codex",orcaSessionId:"s\(.)",worktreeId:"repo-id::/fixture/w\(.)",state:"working",lastAssistantMessage:""}]}}'
  else jq -n --arg s "$STATUS" --arg m "$MESSAGE" '{result:{agents:[{kind:"chat",agent:"codex",orcaSessionId:"owned",worktreeId:"repo-id::/fixture/worktree",state:$s,lastAssistantMessage:$m},{kind:"chat",agent:"codex",orcaSessionId:"other",worktreeId:"other::/other",state:"waiting"}]}}'; fi ;;
  'agent wait') exit 2 ;;
  'agent send'|'agent launch') [[ -z ${REFUSE:-} || $3 != "$REFUSE" ]] || exit 1
    if [[ ${CUT:-} == 1 ]]; then echo '{"ok":true,'; exit 0; fi
    echo '{"ok":true,"result":{"requestId":"receipt"}}' ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$temp"/bin/*
run() { bash "$here/sprint.sh" "$@"; }
check_commands() {
  count 'run_in_background: true instead of nohup or &' "$1"
  count 'timeout: 2700000 ms' "$1"
  count 'ci-watch-fail-fast.sh RUN_ID --repo OWNER/REPO' "$1"
  count 'vitest run --bail=1' "$1"
  count 'rustfmt --edition EDITION --config skip_children=true FILE.rs' "$1"
  count 'hosted-only tests and Clippy in CI' "$1"
  count 'Run heavy-run cargo test FILTER only in the foreground where the repo permits local tests. Otherwise use hosted CI.' "$1"
}
count() { [[ $(grep -cF -- "$1" "$CALLS" || true) == "$2" ]]; }
check_wait() {
  count 'Set one completion wait for at least 5 minutes.' "$1"
  count 'If less time is available, use all of it.' "$1"
  count 'Never exceed the tool limit, next checkpoint or deadline.' "$1"
  count 'Never restart a job solely because a wait expired.' "$1"
}
check_compactions() {
  count 'coordinator-compactions shell block in' "$1"
  count 'at 3 compactions, finish the step in hand, push, write what is left under ## Pending and end with STOPPED.' "$1"
}
run plan example/project
[[ $(cat "$SPRINT_DIR/reset") == 1800001200 ]]
# The issue list saw both as open. Issue 1 closed while it was queued.
grep -q $'example/project\trepo-id\t1$' "$SPRINT_DIR/queue"
run launch
run launch
check_commands 1
check_compactions 1
closed_creates=$(grep -cF -- '--issue 1 ' "$CALLS" || true)
printf 'Closed issue worktree creates: %s\n' "$closed_creates"
[[ $closed_creates == 0 ]]
count '--issue 2 ' 1
[[ ! -e "$SPRINT_DIR/workers/example@project-1" ]]
count 'worktree create' 1
count 'merge check the repo rules declare' 1
count 'push and wait for the hosted checks' 1
count 'Reuse the live job handle' 1
check_wait 1
count 'Keep first-failure alerts' 1
count 'Verify target and status on wake' 1
count 'Run the full local gate' 0
run tick
run tick
count 'agent send owned' 1
MESSAGE="Another question?"
GH_OFFLINE=1 run tick | grep -F "GitHub API budget unknown"
count 'agent send owned' 2
CLOCK=1800000900
run tick
count 'agent send owned Checkpoint now.' 1
run pause
count 'agent send owned' 3
count 'agent send other' 0
count --now 3
if run resume; then exit 1; fi
CLOCK=1800001200 STATUS=working MESSAGE=STOPPED
run resume
count 'agent wait receipt' 1
count 'agent launch' 0
STATUS=idle MESSAGE=WRAPPED
run resume
count 'agent launch' 0
MESSAGE=STOPPED
run resume
run resume
count 'agent launch' 1
count 'CONTINUATION for example/project#2.' 1
count 'Reuse the live job handle' 2
check_wait 2
check_compactions 2
count 'Avoid repeated sleeps and short polls' 2
count 'Timeout does not mean completion' 2
count 'effort low' 1
run broadcast 'checkpoint status'
check_commands 2
count 'agent send other' 0
# A failed or unreadable lookup leaves the slot free for an open issue.
checks="$temp/checks"
mkdir -p "$checks/workers"
echo codex > "$checks/host"
echo 1800002400 > "$checks/reset"
printf 'example/project\trepo-id\t%s\n' 3 4 2 8 > "$checks/queue"
launch_out=$(SPRINT_DIR="$checks" run launch 2>&1)
[[ $launch_out == *'Skipping example/project#3: could not verify issue is open'* ]]
[[ $launch_out == *'Skipping example/project#4: could not verify issue is open'* ]]
[[ ! -e "$checks/workers/example@project-3" && ! -e "$checks/workers/example@project-4" ]]
count '--issue 2 ' 2
# Both 2 and 8 are open, but only one slot is available.
count '--issue 8 ' 0
# A pull request or an issue with a different repo or number cannot take the slot.
identity="$temp/identity"
mkdir -p "$identity/workers"
echo codex > "$identity/host"
echo 1800002400 > "$identity/reset"
printf 'example/project\trepo-id\t%s\n' 5 6 7 2 > "$identity/queue"
SPRINT_DIR="$identity" run launch
for invalid in 5 6 7; do
  count "--issue $invalid " 0
  [[ ! -e "$identity/workers/example@project-$invalid" ]]
done
count '--issue 2 ' 3
# A malformed row must not block the valid row after it.
spaces="$temp/spaces"
mkdir -p "$spaces/workers"
echo codex > "$spaces/host"
echo 1800002400 > "$spaces/reset"
printf 'example/project\trepo-id\t2 \nexample/project\trepo-id\t2\n' > "$spaces/queue"
space_out=$(SPRINT_DIR="$spaces" run launch 2>&1)
[[ $space_out == *'Skipping example/project#2 : invalid issue number'* ]]
count '--issue 2 ' 4
echo 'PASS issue identity and malformed-row continuation'
# File-backed tasks do not have a GitHub issue to look up.
files="$temp/files"
mkdir -p "$files/workers"
echo codex > "$files/host"
echo 1800002400 > "$files/reset"
printf 'example/project\trepo-id\ttask-fix-example\n' > "$files/queue"
SPRINT_DIR="$files" run launch
[[ -s "$files/workers/example@project-task-fix-example/path" ]]
SPRINT_DIR="$files" CLOCK=1800002400 STATUS=idle MESSAGE=STOPPED run resume
count 'CONTINUATION for TASKS.md entry fix-example in example/project.' 1
# One refused send must not skip the workers after its batch of 8.
many="$temp/many"
mkdir -p "$many/workers"
echo 1800001200 > "$many/reset"
for n in 1 2 3 4 5 6 7 8 9 10; do
  w="$many/workers/example@project-$n"
  mkdir "$w"
  echo "/fixture/w$n" > "$w/path"
  echo example/project > "$w/repo"
done
many_out=$(SPRINT_DIR="$many" MANY=1 REFUSE=s1 run pause 2>&1) && exit 1
[[ $(find "$many/workers" -name paused | wc -l) -eq 9 ]]
[[ ! -e "$many/workers/example@project-1/paused" ]]
[[ -s "$many/workers/example@project-10/paused" ]]
[[ $many_out == *'Send failed for 1 worker(s): workers/example@project-1'* ]]
[[ ! -e "$many/lock" ]]
SPRINT_DIR="$many" MANY=1 run pause
[[ -s "$many/workers/example@project-1/paused" ]]
echo 'PASS weekly reset, cap, retries, question hashes, urgent pause, one refused send and cheap continuation'

# A cut success may already have delivered the checkpoint.
export SPRINT_DIR="$temp/doubt" STATUS=working MESSAGE=""
worker="$SPRINT_DIR/workers/example@project-2"
mkdir -p "$worker"
echo 1800001200 > "$SPRINT_DIR/reset"
echo /fixture/worktree > "$worker/path"
echo example/project > "$worker/repo"
: > "$CALLS"
check_doubt() {
  local out rc=0
  out=$(run "$1" 2>&1) || rc=$?
  echo "$out"
  [[ $rc == 1 && $out == *"Pause not confirmed for workers/example@project-2"* ]]
  count 'agent send owned' 1
  count 'agent wait' 0
  count 'agent launch' 0
  [[ ! -e $worker/resume-attempt ]]
}
CUT=1 check_doubt pause
[[ ! -e $worker/paused ]]
check_doubt pause
MESSAGE=STOPPED check_doubt resume
# Old runs could leave an empty or corrupt final file.
rm "$worker/paused.tmp"
for bad in "" "bad receipt"; do
  printf '%s' "$bad" > "$worker/paused"
  check_doubt pause
  MESSAGE=STOPPED check_doubt resume
  STATUS=idle check_doubt resume
done
echo 'PASS cut and invalid pause receipts block duplicate sends and unsafe resumes'

check_clear() {
  local out rc=0
  out=$(run "$1" 2>&1) || rc=$?
  echo "$1 $STATUS $MESSAGE exit=$rc $out"
  [[ $rc == 0 && $out != *"Pause not confirmed"* ]]
  count 'agent send owned' 1
  count 'agent wait' 0
  count 'agent launch' "$2"
}
MESSAGE=STOPPED check_clear pause 0
MESSAGE=WRAPPED check_clear pause 0
MESSAGE=WRAPPED check_clear resume 0
launches=0
for state in idle waiting done; do
  launches=$((launches+1))
  case "$state" in
    idle) : > "$worker/paused" ;;
    waiting) echo 'bad receipt' > "$worker/paused" ;;
    done) rm "$worker/paused"; : > "$worker/paused.tmp" ;;
  esac
  STATUS=$state MESSAGE=STOPPED check_clear resume "$launches"
  [[ -e $worker/resume-attempt ]]
  # A new turn has no stop marker. The old receipt must stay retired.
  check_clear pause "$launches"
  check_clear resume "$launches"
  rm "$worker/resume-attempt"
done
echo 'PASS confirmed stops resolve pause doubt and resume once'

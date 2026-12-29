#!/usr/bin/env bash
set -euo pipefail
case ${1:-all} in all|selection|continuation) phase=${1:-all} ;; *) exit 64 ;; esac
unset BASH_ENV ENV
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
here=$(cd "$(dirname "$0")/../scripts" && pwd)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export SPRINT_DIR="$temp/run" WT="$temp/worker" LATER="$temp/later" CALLS="$temp/removals" ORCA_WORKSPACES_ROOT="$temp/workspaces" ORCA_CLI_COMMAND="" PATH="$temp/bin:$PATH"
record="$SPRINT_DIR/workers/example@project-1"
mkdir -p "$temp/bin" "$record"
git init -q -b master "$temp/repo"
echo baseline > "$temp/repo/package-lock.json"
printf 'node_modules/\n.env.local\n' > "$temp/repo/.gitignore"
git -C "$temp/repo" add -f package-lock.json .gitignore
git -C "$temp/repo" -c user.name=Fixture -c user.email=fixture@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm baseline
git -C "$temp/repo" worktree add -qb worker "$WT"
BASE=$(git -C "$WT" rev-parse HEAD)
export BASE PR=none AGENT='done' HEAVY=idle
echo 1 > "$SPRINT_DIR/reset"
printf 'example/project\trepo-id\t1\n' > "$SPRINT_DIR/queue"
echo example/project > "$record/repo"
echo "$WT" > "$record/path"
touch "$CALLS"
cat > "$temp/bin/orca" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'worktree show')
    if [[ $4 == "path:$LATER" ]]; then
      jq -n --arg path "$LATER" '{ok:true,result:{worktree:{path:$path,repoId:"repo-id",linkedIssue:2,hostId:"local",isMainWorktree:false}}}'
      exit
    fi
    [[ ${FAILURE:-} != identity ]]
    jq -n --arg path "$WT" '{ok:true,result:{worktree:{path:$path,repoId:"repo-id",linkedIssue:(if env.FILE_TASK=="1" then null else 1 end),instanceId:"instance-one",hostId:"local",isMainWorktree:false}}}' ;;
  'agent list') jq -n --arg state "$AGENT" '{ok:true,result:{truncated:false,agents:[{state:$state}]}}' ;;
  'worktree rm')
    [[ $# == 6 && $3 == --worktree && $5 == --delete-branch && $6 == --json ]]
    if [[ $4 == "path:$LATER" ]]; then
      echo rm-later >> "$CALLS"
      echo '{"ok":true,"result":{"branchDeleteOutcome":"preserved"}}'
      exit
    fi
    [[ $4 == "path:$WT" && ${FAILURE:-} != removal ]]
    [[ -z $(git -C "$WT" status --porcelain) ]]
    echo rm >> "$CALLS"
    echo '{"ok":true,"result":{"branchDeleteOutcome":"preserved"}}' ;;
  *) exit 1 ;;
esac
STUB
cat > "$temp/bin/heavy-run" <<'STUB'
#!/usr/bin/env bash
[[ $1 == --status ]]
if [[ $HEAVY == busy ]]; then echo "slot 1: 12:00:00 pid=1 cwd=$WT/sub cmd=npm test (running: 5s)"; fi
STUB
cat > "$temp/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ $1 == api ]]; then
  case "$2" in
    repos/example/project) [[ ${FAILURE:-} != default ]]; echo master ;;
    repos/example/project/commits/master) [[ ${FAILURE:-} != commit ]]; echo "$BASE" ;;
    repos/example/project/commits/main)
      if [[ ${FAILURE:-} == commit || ${REQUIRE_MASTER:-} == 1 ]]; then
        echo 'gh: No commit found for SHA: main (HTTP 422)' >&2
        exit 1
      fi
      echo "$BASE" ;;
    *) exit 1 ;;
  esac
  exit
fi
[[ $1 == pr && $2 == list ]]
if [[ $* == *'--head later '* ]]; then
  if [[ $* == *'--state open '* ]]; then echo '[]'; exit; fi
  jq -n --arg head "$(git -C "$LATER" rev-parse HEAD)" '[{state:"MERGED",headRefOid:$head,isCrossRepository:false}]'
  exit
fi
if [[ $* == *'--state all '* ]]; then
  case ${FAILURE:-} in
    history) exit 1 ;;
    malformed-history) echo '{}'; exit ;;
  esac
fi
if [[ $PR == error ]]; then exit 1; fi
if [[ $PR == none || ( $* == *'--state open '* && $PR != OPEN ) ]]; then echo '[]'; exit; fi
jq -n --arg state "$PR" --arg head "$BASE" '[{state:$state,headRefOid:$head,isCrossRepository:false}]'
STUB
chmod +x "$temp"/bin/*
run() { bash "$here/sprint.sh" reap; }
kept() { run; [[ ! -s $CALLS && ! -e $record/reaped ]]; }
reaped() {
  run
  [[ $(cat "$CALLS") == rm && $(cat "$record/reaped") == preserved ]]
  run
  [[ $(wc -l < "$CALLS") -eq 1 ]]
  : > "$CALLS"
  rm "$record/reaped"
}
build() { mkdir -p "$WT/node_modules/pkg" "$WT/sub/target"; echo x > "$WT/node_modules/pkg/index.js"; }
if [[ $phase != continuation ]]; then
build
PR=MERGED AGENT=working; kept
[[ -f $WT/node_modules/pkg/index.js ]]
AGENT='done'
PR=OPEN HEAVY=busy; kept
[[ -f $WT/node_modules/pkg/index.js ]]
HEAVY=idle; kept
[[ ! -e $WT/node_modules && -d $WT/sub/target ]]
rmdir "$WT/sub/target" "$WT/sub"
build
PR=error; kept
[[ ! -e $WT/node_modules ]]
echo dirt > "$WT/package-lock.json"
echo new > "$WT/untracked"
kept
[[ $(cat "$WT/package-lock.json") == dirt && -f $WT/untracked ]]
PR=MERGED; kept
[[ $(cat "$WT/package-lock.json") == dirt && -f $WT/untracked ]]
rm "$WT/untracked"
PR=OPEN; kept
PR=none; kept
[[ $(cat "$WT/package-lock.json") == dirt ]]
PR=MERGED; reaped
[[ $(cat "$WT/package-lock.json") == baseline ]]
echo staged > "$WT/package-lock.json"
git -C "$WT" add package-lock.json
PR=CLOSED; reaped
PR=none; reaped
# An ignored file exists only in this workspace, so it stays. A rebuildable one goes.
build
echo TOKEN=placeholder > "$WT/.env.local"
PR=MERGED
output=$(run)
[[ $output == *'ignored files present'* && ! -s $CALLS && ! -e $record/reaped && -f $WT/.env.local ]]
rm "$WT/.env.local"
build
reaped
# Each skill installs on its own: without wrap-up the shared rule still loads.
real=$here
mkdir -p "$temp/skills/quota-sprint" "$temp/skills/run-goal"
cp -R "$real" "$temp/skills/quota-sprint/scripts"
cp -R "$real/../../run-goal/scripts" "$temp/skills/run-goal/scripts"
here=$temp/skills/quota-sprint/scripts
build
reaped
# Without run-goal there is no rule, so any ignored file keeps the workspace.
rm -rf "$temp/skills/run-goal"
build
output=$(run)
[[ $output == *'ignored files present'* && ! -s $CALLS && ! -e $record/reaped ]]
here=$real
export FILE_TASK=1
echo task-fix-example > "$record/task"
printf 'example/project\trepo-id\ttask-fix-example\n' > "$SPRINT_DIR/queue"
echo different-instance > "$record/instance"
kept
echo instance-one > "$record/instance"
reaped
unset FILE_TASK
echo 'PASS safe removal, build output trim of ended kept workers, active and open guards, dirty files, lockfile exception and repeat cleanup'
fi
if [[ $phase != selection ]]; then
echo 1 > "$record/task"
printf 'example/project\trepo-id\t1\nexample/project\trepo-id\t2\n' > "$SPRINT_DIR/queue"
later_record="$SPRINT_DIR/workers/example@project-2"
mkdir -p "$later_record"
echo example/project > "$later_record/repo"
echo "$LATER" > "$later_record/path"
git -C "$temp/repo" worktree add -qb later "$LATER"
PR=none
check_isolation() {
  local failure=$1 reason=$2 output status=0
  output=$(FAILURE=$failure run 2>&1) || status=$?
  printf '%s\n' "$output"
  if [[ $status != 0 ]]; then
    printf 'FAIL %s: expected reap exit 0, received %s\n' "$failure" "$status" >&2
    return 1
  fi
  [[ $output == *"Keep workers/${record##*/}: $reason"* ]]
  [[ ! -e $record/reaped && $(cat "$later_record/reaped") == preserved ]]
  [[ $(cat "$CALLS") == rm-later ]]
  : > "$CALLS"
  rm "$later_record/reaped"
}
check_isolation commit "unknown default branch commit"
check_isolation default "unknown default branch"
check_isolation identity "worktree state unknown"
check_isolation history "PR history unknown"
check_isolation malformed-history "PR history unknown"
check_isolation removal "reap failed"
rm "$later_record/path" "$later_record/repo"
rmdir "$later_record"
REQUIRE_MASTER=1 reaped
echo 'PASS master default and continuation after unknown state or failed removal'
git -C "$WT" -c user.name=Fixture -c user.email=fixture@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm ahead --allow-empty
kept
# The merged PR covers the original commit, not the new one.
PR=MERGED; kept
echo 'PASS keeping ahead commits'
fi

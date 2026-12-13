#!/usr/bin/env bash
set -euo pipefail
unset BASH_ENV ENV
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
here=$(cd "$(dirname "$0")/../scripts" && pwd)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
export SPRINT_DIR="$temp/run" WT="$temp/worker" CALLS="$temp/removals" PATH="$temp/bin:$PATH"
record="$SPRINT_DIR/workers/example@project-1"
mkdir -p "$temp/bin" "$record"
git init -q -b main "$temp/repo"
echo baseline > "$temp/repo/package-lock.json"
echo node_modules/ > "$temp/repo/.gitignore"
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
  'worktree show') jq -n --arg path "$WT" '{ok:true,result:{worktree:{path:$path,repoId:"repo-id",linkedIssue:(if env.FILE_TASK=="1" then null else 1 end),instanceId:"instance-one",hostId:"local",isMainWorktree:false}}}' ;;
  'agent list') jq -n --arg state "$AGENT" '{ok:true,result:{truncated:false,agents:[{state:$state}]}}' ;;
  'worktree rm')
    [[ $# == 6 && $3 == --worktree && $4 == "path:$WT" && $5 == --delete-branch && $6 == --json ]]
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
if [[ $1 == api ]]; then echo "$BASE"; exit; fi
[[ $1 == pr && $2 == list ]]
if [[ $PR == error ]]; then exit 1; fi
if [[ $PR == none || ( $* == *'--state open '* && $PR != OPEN ) ]]; then echo '[]'; exit; fi
jq -n --arg state "$PR" --arg head "$(git -C "$WT" rev-parse HEAD)" '[{state:$state,headRefOid:$head,isCrossRepository:false}]'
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
export FILE_TASK=1
echo task-fix-example > "$record/task"
printf 'example/project\trepo-id\ttask-fix-example\n' > "$SPRINT_DIR/queue"
echo different-instance > "$record/instance"
kept
echo instance-one > "$record/instance"
reaped
git -C "$WT" -c user.name=Fixture -c user.email=fixture@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm ahead --allow-empty
kept
echo 'PASS safe removal, build output trim of ended kept workers, active and open guards, ahead commits, dirty files, lockfile exception and repeat cleanup'
